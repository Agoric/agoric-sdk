package recoverylock

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"math"
	"slices"
	"strings"
	"time"

	corestore "cosmossdk.io/core/store"
	storetypes "cosmossdk.io/store/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

type planConfig struct {
	TestValues      *bool    `json:"test_values"`
	List            string   `json:"list"`
	ListSHA256      string   `json:"list_sha256"`
	ListCount       int      `json:"list_count"`
	RecoveryAddress string   `json:"recovery_address"`
	FeePayers       []string `json:"fee_payers"`
}

// ValidatePlanFiles checks the embedded policies for all registered plans.
func ValidatePlanFiles(plans []string) error {
	files, err := fs.Sub(assets, "params")
	if err != nil {
		return err
	}
	for _, plan := range plans {
		p, err := readPlanFile(files, plan)
		if err == nil && p != nil {
			_, err = p.buildPolicy(files, nil)
		}
		if err != nil {
			return fmt.Errorf("recovery lock plan %q: %w", plan, err)
		}
	}
	return nil
}

func readPlanFile(files fs.FS, plan string) (*planConfig, error) {
	filename := plan + ".json"
	if !fs.ValidPath(plan) || plan == "." || strings.ContainsAny(plan, `/\`) || filename == "legacy.json" {
		return nil, fmt.Errorf("invalid recovery lock plan name %q", plan)
	}
	entry, err := fs.ReadFile(files, filename)
	if err != nil {
		return nil, err
	}
	// Reject duplicate fields and distinguish the explicit opt-out from null.
	value, err := strictJSON(entry)
	if err != nil {
		return nil, err
	}
	fields, ok := value.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("recovery lock policy must be a JSON object")
	}
	if len(fields) == 0 {
		return nil, nil
	}

	if reference, exists := fields["policy"]; exists && len(fields) == 1 {
		name, ok := reference.(string)
		if !ok {
			return nil, fmt.Errorf("embedded recovery lock policy path must be a string")
		}
		policyFile := strings.TrimPrefix(name, "./")
		if !fs.ValidPath(policyFile) || strings.Contains(policyFile, `\`) || !strings.HasSuffix(policyFile, ".json") {
			return nil, fmt.Errorf("invalid embedded recovery lock policy path %q", name)
		}
		entry, err = fs.ReadFile(files, policyFile)
		if err != nil {
			return nil, err
		}
		if _, err := strictJSON(entry); err != nil {
			return nil, fmt.Errorf("%s: %w", policyFile, err)
		}
	}

	var p planConfig
	decoder := json.NewDecoder(bytes.NewReader(entry))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&p); err != nil {
		return nil, err
	}
	if p.TestValues == nil {
		return nil, fmt.Errorf("missing recovery lock test_values")
	}
	return &p, nil
}

func configForPlan(files fs.FS, plan, chainID string, modules map[string]bool) (*config, error) {
	p, err := readPlanFile(files, plan)
	if err != nil || p == nil {
		return nil, err
	}
	switch {
	case *p.TestValues && chainID == mainnetChainID:
		return nil, fmt.Errorf("mainnet requires production recovery lock values")
	case *p.TestValues && !testBuild:
		return nil, fmt.Errorf("test values require the recoverylock_test tag")
	case !*p.TestValues && chainID != mainnetChainID:
		return nil, fmt.Errorf("production recovery lock values require mainnet")
	}
	return p.buildPolicy(files, modules)
}

func (p *planConfig) buildPolicy(files fs.FS, modules map[string]bool) (*config, error) {
	switch {
	case *p.TestValues && (len(p.FeePayers) < 1 || len(p.FeePayers) > 16):
		return nil, fmt.Errorf("recovery lock needs 1 to 16 test fee payers")
	case !*p.TestValues && len(p.FeePayers) != 2:
		return nil, fmt.Errorf("recovery lock needs two fee payers")
	}
	path := strings.TrimPrefix(p.List, "./")
	if path == "." || !fs.ValidPath(path) {
		return nil, fmt.Errorf("invalid embedded recovery lock list path %q", p.List)
	}
	list, err := fs.ReadFile(files, path)
	if err != nil {
		return nil, err
	}
	return buildPolicy(p.RecoveryAddress, p.FeePayers, p.ListSHA256, p.ListCount, *p.TestValues, list, modules)
}

// These application-private keys are in the upgrade store. Their namespace is
// distinct from x/upgrade's plan, version-map and upgraded IBC state keys.
const activationKey = "agoric/recoverylock/activation/v1"
const policyPrefix = "agoric/recoverylock/policy/v1/"

type activationRecord struct {
	Plan      string    `json:"plan"`
	Height    int64     `json:"height"`
	BlockTime time.Time `json:"block_time"`
	Expiry    time.Time `json:"expiry"`
	Policy    [32]byte  `json:"policy"`
}

type storedPolicy struct {
	Listed   [][]byte `json:"listed"`
	Recovery []byte   `json:"recovery"`
	Payers   [][]byte `json:"payers"`
}

func (l *Lock) activationStore(ctx sdk.Context) corestore.KVStore {
	// Policy-only lookups must not depend on transaction fee metering.
	return l.store.OpenKVStore(ctx.WithGasMeter(storetypes.NewInfiniteGasMeter()))
}

func readActivation(store corestore.KVStore) (*activationRecord, error) {
	data, err := store.Get([]byte(activationKey))
	if err != nil || data == nil {
		return nil, err
	}
	var record activationRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return nil, err
	}
	return &record, nil
}

func (l *Lock) persistActivation(ctx sdk.Context, record activationRecord, policy *config) error {
	addresses := func(entries map[string]struct{}) [][]byte {
		out := make([][]byte, 0, len(entries))
		for _, addr := range slices.Sorted(maps.Keys(entries)) {
			out = append(out, []byte(addr))
		}
		return out
	}
	body, err := json.Marshal(storedPolicy{addresses(policy.listed), policy.recovery, addresses(policy.payers)})
	if err != nil {
		return err
	}
	record.Policy = sha256.Sum256(body)
	window, err := json.Marshal(record)
	if err != nil {
		return err
	}
	// Keep the policy with its activation so later binaries need not embed old lists.
	cache, write := ctx.CacheContext()
	store := l.activationStore(cache)
	if err := store.Set(append([]byte(policyPrefix), record.Policy[:]...), body); err != nil {
		return err
	}
	if err := store.Set([]byte(activationKey), window); err != nil {
		return err
	}
	write()
	return nil
}

// Activate installs the selected policy during the software-upgrade pre-block.
func (l *Lock) Activate(ctx sdk.Context, plan string, unbondingTime func(context.Context) (time.Duration, error)) error {
	files, err := fs.Sub(assets, "params")
	if err != nil {
		return err
	}
	return l.activate(ctx, files, plan, unbondingTime)
}

func (l *Lock) activate(ctx sdk.Context, files fs.FS, plan string, unbondingTime func(context.Context) (time.Duration, error)) error {
	policy, err := configForPlan(files, plan, ctx.ChainID(), l.modules)
	if err != nil {
		return fmt.Errorf("configure recovery lock for %q: %w", plan, err)
	}
	if policy == nil {
		return nil
	}
	existing, err := readActivation(l.activationStore(ctx))
	if err != nil {
		return err
	}
	if existing != nil && (existing.Plan == plan || ctx.BlockTime().Before(existing.Expiry)) {
		return nil
	}
	record := activationRecord{Plan: plan, Height: ctx.BlockHeight(), BlockTime: ctx.BlockTime().UTC()}
	if existing == nil && l.legacyActive(ctx) {
		// The legacy window lived in the old binary. Carry forward its policy
		// and deadline when an operator supplies that deployed manifest.
		policy = l.cfg
		record.Expiry = time.Unix(l.cfg.expiry, 0).UTC()
	} else {
		unbonding, err := unbondingTime(ctx)
		if err != nil {
			return err
		}
		margin := time.Duration(expiryMargin) * time.Second
		if record.BlockTime.IsZero() || unbonding <= 0 || unbonding > (math.MaxInt64-margin)/2 {
			return fmt.Errorf("invalid recovery lock activation time or unbonding duration")
		}
		record.Expiry = record.BlockTime.Add(2*unbonding + margin)
	}
	if err := l.persistActivation(ctx, record, policy); err != nil {
		return err
	}
	ctx.Logger().Info("recovery lock activated", "plan", plan, "height", record.Height,
		"expiry", record.Expiry, "list_count", len(policy.listed))
	return nil
}

func (l *Lock) storedConfig(store corestore.KVStore, digest [32]byte) *config {
	if policy, ok := l.policies.Load(digest); ok {
		return policy.(*config)
	}
	body, err := store.Get(append([]byte(policyPrefix), digest[:]...))
	if err != nil {
		panic(fmt.Errorf("read recovery lock policy: %w", err))
	}
	if sha256.Sum256(body) != digest {
		panic("missing or corrupt recovery lock policy")
	}
	var saved storedPolicy
	if err := json.Unmarshal(body, &saved); err != nil {
		panic(fmt.Errorf("decode recovery lock policy: %w", err))
	}
	policy := &config{recovery: saved.Recovery, listed: make(map[string]struct{}, len(saved.Listed)), payers: make(map[string]struct{}, len(saved.Payers))}
	for _, addr := range saved.Listed {
		policy.listed[string(addr)] = struct{}{}
	}
	for _, addr := range saved.Payers {
		policy.payers[string(addr)] = struct{}{}
	}
	l.policies.Store(digest, policy)
	return policy
}

func (l *Lock) activeConfig(ctx sdk.Context) *config {
	if l == nil {
		return nil
	}
	if l.store != nil {
		store := l.activationStore(ctx)
		record, err := readActivation(store)
		if err != nil {
			panic(fmt.Errorf("read recovery lock activation: %w", err))
		}
		if record != nil {
			height, blockTime := ctx.BlockHeight(), ctx.BlockTime()
			if (ctx.IsCheckTx() || ctx.IsReCheckTx()) && height == 0 && l.lastHeight != nil {
				height = l.lastHeight()
				if blockTime.IsZero() && l.lastTime != nil {
					blockTime = l.lastTime()
				}
			}
			if height >= record.Height && (blockTime.IsZero() || blockTime.Before(record.Expiry)) {
				return l.storedConfig(store, record.Policy)
			}
			return nil
		}
	}
	if l.legacyActive(ctx) {
		return l.cfg
	}
	return nil
}
