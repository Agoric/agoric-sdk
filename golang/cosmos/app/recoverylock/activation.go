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

	coreaddress "cosmossdk.io/core/address"
	corestore "cosmossdk.io/core/store"
	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/codec/address"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

type planConfig struct {
	List            string   `json:"list"`
	ListSHA256      string   `json:"list_sha256"`
	ListCount       int      `json:"list_count"`
	RecoveryAddress string   `json:"recovery_address"`
	FeePayers       []string `json:"fee_payers"`
}

// ValidatePlanFiles checks the embedded policies and the designated production plan for release.
func ValidatePlanFiles(plans []string, productionPlan, accountHRP string, modules map[string]bool) error {
	files, err := fs.Sub(assets, "params")
	if err != nil {
		return err
	}
	return validatePlanFiles(files, plans, productionPlan, accountHRP, modules)
}

func validatePlanFiles(files fs.FS, plans []string, productionPlan, accountHRP string, modules map[string]bool) error {
	if productionPlan != "" && !slices.Contains(plans, productionPlan) {
		return fmt.Errorf("production upgrade plan %q is not registered", productionPlan)
	}
	fixtureHRP := accountHRP + testAddressSuffix
	for _, plan := range plans {
		p, err := readPlanFile(files, plan)
		if err == nil && p != nil {
			prefix := accountHRP
			// Release validation checks both policy kinds independently of the build tag.
			if plan != productionPlan && strings.HasPrefix(strings.ToLower(p.RecoveryAddress), fixtureHRP+"1") {
				prefix = fixtureHRP
			}
			_, err = p.buildPolicy(files, address.NewBech32Codec(prefix), modules)
		}
		if err != nil {
			return fmt.Errorf("recovery lock plan %q: %w", plan, err)
		}
	}
	return nil
}

func readPlanFile(files fs.FS, plan string) (*planConfig, error) {
	filename := plan + ".json"
	if !fs.ValidPath(plan) || plan == "." || strings.ContainsAny(plan, `/\`) {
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
		value, err := strictJSON(entry)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", policyFile, err)
		}
		if fields, ok := value.(map[string]any); !ok || len(fields) == 0 {
			return nil, fmt.Errorf("%s: referenced recovery lock policy must be a nonempty JSON object", policyFile)
		}
	}

	var p planConfig
	decoder := json.NewDecoder(bytes.NewReader(entry))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&p); err != nil {
		return nil, err
	}
	return &p, nil
}

func configForPlan(files fs.FS, plan string, codec coreaddress.Codec, modules map[string]bool) (*config, error) {
	p, err := readPlanFile(files, plan)
	if err != nil || p == nil {
		return nil, err
	}
	return p.buildPolicy(files, codec, modules)
}

func (p *planConfig) buildPolicy(files fs.FS, codec coreaddress.Codec, modules map[string]bool) (*config, error) {
	if len(p.FeePayers) == 0 {
		return nil, fmt.Errorf("recovery lock needs at least one fee payer")
	}
	path := strings.TrimPrefix(p.List, "./")
	if path == "." || !fs.ValidPath(path) {
		return nil, fmt.Errorf("invalid embedded recovery lock list path %q", p.List)
	}
	list, err := fs.ReadFile(files, path)
	if err != nil {
		return nil, err
	}
	return buildPolicy(p.RecoveryAddress, p.FeePayers, p.ListSHA256, p.ListCount, codec, list, modules)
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
	return l.writeActivation(ctx, record, body)
}

func (l *Lock) writeActivation(ctx sdk.Context, record activationRecord, body []byte) error {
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
	policy, err := configForPlan(files, plan, l.policyAddr, l.modules)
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
	unbonding, err := unbondingTime(ctx)
	if err != nil {
		return err
	}
	const margin = 7 * 24 * time.Hour
	if record.BlockTime.IsZero() || unbonding <= 0 || unbonding > (math.MaxInt64-margin)/2 {
		return fmt.Errorf("invalid recovery lock activation time or unbonding duration")
	}
	record.Expiry = record.BlockTime.Add(2*unbonding + margin)
	if err := l.persistActivation(ctx, record, policy); err != nil {
		return err
	}
	ctx.Logger().Info("recovery lock activated", "plan", plan, "height", record.Height,
		"expiry", record.Expiry, "list_count", len(policy.listed))
	return nil
}

func readStoredPolicy(store corestore.KVStore, digest [32]byte) (storedPolicy, error) {
	var saved storedPolicy
	body, err := store.Get(append([]byte(policyPrefix), digest[:]...))
	if err != nil {
		return saved, err
	}
	if sha256.Sum256(body) != digest {
		return saved, fmt.Errorf("missing or corrupt recovery lock policy")
	}
	err = json.Unmarshal(body, &saved)
	return saved, err
}

func (l *Lock) storedConfig(store corestore.KVStore, digest [32]byte) *config {
	if policy, ok := l.policies.Load(digest); ok {
		return policy.(*config)
	}
	saved, err := readStoredPolicy(store, digest)
	if err != nil {
		panic(fmt.Errorf("read recovery lock policy: %w", err))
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

func (r activationRecord) activeAt(height int64, blockTime time.Time) bool {
	return height >= r.Height && (blockTime.IsZero() || blockTime.Before(r.Expiry))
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
			if record.activeAt(height, blockTime) {
				return l.storedConfig(store, record.Policy)
			}
			return nil
		}
	}
	return l.testPolicy(ctx)
}
