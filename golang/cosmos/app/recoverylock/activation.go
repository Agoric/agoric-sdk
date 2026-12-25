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
	"math/big"
	"slices"
	"strings"
	"time"

	coreaddress "cosmossdk.io/core/address"
	corestore "cosmossdk.io/core/store"
	sdkmath "cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/codec/address"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

type planConfig struct {
	List            string             `json:"list"`
	ListSHA256      string             `json:"list_sha256"`
	ListCount       int                `json:"list_count"`
	RecoveryAddress string             `json:"recovery_address"`
	FeePayers       []string           `json:"fee_payers"`
	ExpiryMargin    *int64             `json:"expiry_margin"`
	UnbondingFactor *sdkmath.LegacyDec `json:"unbonding_factor"`
}

// ValidatePlanFiles checks the embedded policies using their respective address prefixes.
func ValidatePlanFiles(plans []string, accountHRP string, modules map[string]bool) error {
	files, err := fs.Sub(assets, "params")
	if err != nil {
		return err
	}
	return validatePlanFiles(files, plans, accountHRP, modules)
}

// ValidatePlanFile checks a single embedded policy against the supplied codec.
func ValidatePlanFile(plan string, codec coreaddress.Codec, modules map[string]bool) error {
	files, err := fs.Sub(assets, "params")
	if err != nil {
		return err
	}
	_, err = configForPlan(files, plan, codec, modules)
	return err
}

func validatePlanFiles(files fs.FS, plans []string, accountHRP string, modules map[string]bool) error {
	fixtureHRP := accountHRP + testAddressSuffix
	for _, plan := range plans {
		p, err := readPlanFile(files, plan)
		if err == nil && p != nil {
			prefix := accountHRP
			// Release validation checks both policy kinds independently of the build tag.
			if strings.HasPrefix(strings.ToLower(p.RecoveryAddress), fixtureHRP+"1") {
				prefix = fixtureHRP
			}
			_, err = p.buildPolicy(files, address.NewBech32Codec(prefix), modules)
		}
		if err != nil {
			return fmt.Errorf("recovery lock plan %q: %s", plan, err)
		}
	}
	return nil
}

func readPlanFile(files fs.FS, plan string) (*planConfig, error) {
	entry, err := fs.ReadFile(files, plan+".json")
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
		policyFile, ok := reference.(string)
		if !ok {
			return nil, fmt.Errorf("embedded recovery lock policy path must be a string")
		}
		entry, err = fs.ReadFile(files, policyFile)
		if err != nil {
			return nil, err
		}
		value, err := strictJSON(entry)
		if err != nil {
			return nil, fmt.Errorf("%s: %s", policyFile, err)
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
	if p.ExpiryMargin == nil || *p.ExpiryMargin < 0 || *p.ExpiryMargin > math.MaxInt64/int64(time.Second) {
		return nil, fmt.Errorf("expiry_margin must be a nonnegative number of seconds that fits in a duration")
	}
	if p.UnbondingFactor == nil || !p.UnbondingFactor.IsPositive() {
		return nil, fmt.Errorf("unbonding_factor must be a positive decimal string")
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
	list, err := fs.ReadFile(files, p.List)
	if err != nil {
		return nil, err
	}
	return buildPolicy(p.RecoveryAddress, p.FeePayers, p.ListSHA256, p.ListCount, codec, list, modules)
}

// These application-private keys are in the upgrade store. Their namespace is
// distinct from x/upgrade's plan, version-map and upgraded IBC state keys.
const activationKey = "recoverylock/activation/v1"
const policyPrefix = "recoverylock/policy/v1/"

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
	p, err := readPlanFile(files, plan)
	if err != nil {
		return fmt.Errorf("configure recovery lock for %q: %s", plan, err)
	}
	if p == nil {
		return nil
	}
	policy, err := p.buildPolicy(files, l.policyAddr, l.modules)
	if err != nil {
		return fmt.Errorf("configure recovery lock for %q: %s", plan, err)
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
	if record.BlockTime.IsZero() || unbonding <= 0 {
		return fmt.Errorf("invalid recovery lock activation time or unbonding duration")
	}
	delay, err := p.expiryDelay(unbonding)
	if err != nil {
		return err
	}
	record.Expiry = record.BlockTime.Add(delay)
	if err := l.persistActivation(ctx, record, policy); err != nil {
		return err
	}
	ctx.Logger().Info("recovery lock activated", "plan", plan, "height", record.Height,
		"expiry", record.Expiry, "list_count", len(policy.listed))
	return nil
}

// expiryDelay multiplies in integer nanoseconds using the decimal's fixed
// precision. Round up before adding the margin so the deadline is never early.
func (p *planConfig) expiryDelay(unbonding time.Duration) (time.Duration, error) {
	scaled := new(big.Int).Mul(p.UnbondingFactor.BigInt(), big.NewInt(int64(unbonding)))
	nanos, remainder := new(big.Int), new(big.Int)
	nanos.QuoRem(scaled, sdkmath.LegacyOneDec().BigInt(), remainder)
	if remainder.Sign() > 0 {
		nanos.Add(nanos, big.NewInt(1))
	}
	nanos.Add(nanos, big.NewInt(*p.ExpiryMargin*int64(time.Second)))
	if !nanos.IsInt64() {
		return 0, fmt.Errorf("recovery lock expiry delay exceeds maximum duration")
	}
	return time.Duration(nanos.Int64()), nil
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
		panic(fmt.Errorf("read recovery lock policy: %s", err))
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
			panic(fmt.Errorf("read recovery lock activation: %s", err))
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
