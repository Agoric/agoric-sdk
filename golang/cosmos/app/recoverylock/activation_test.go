package recoverylock

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"fmt"
	"io/fs"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	coreaddress "cosmossdk.io/core/address"
	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"
)

const (
	accountPrefix       = "agoric"
	testAccountPrefix   = accountPrefix + testAddressSuffix
	policyAddressPrefix = accountPrefix + policyAddressSuffix
)

func testPolicyAddressCodec() coreaddress.Codec {
	return PolicyAddressCodec(address.NewBech32Codec(accountPrefix), accountPrefix)
}

const activationTestPlan = "activation-test"

//go:embed params/web3auth.txt
var listedFile []byte

func activationTestFiles() fstest.MapFS {
	return fstest.MapFS{
		activationTestPlan + ".json": {Data: []byte(`{
			"recovery_address":"agoric1atuap9kfnt6y8ykvn3437e7j3z8qffh3jk3y72",
			"fee_payers":["agoric1mhwea2pnk7td6pt44fwl2r8vx4nhm2dcnv98td","agoric1m0rl5rjq8djmzm9heqzhwlxd8l7aj4v37a58ah"],
			"list_sha256":"342257b8f89b5eac239ce45c5127a238b067452824b2a48a5c713983feed429a",
			"list_count":476,"list":"web3auth.txt",
			"expiry_margin":604800,"unbonding_factor":"2.0"
		}`)},
		"web3auth.txt": {Data: listedFile},
	}
}

func TestRecoveryLockReleasePolicyEligibility(t *testing.T) {
	files := activationTestFiles()
	fixturePolicy, err := assets.ReadFile("params/test.json")
	require.NoError(t, err)
	fixtureWallets, err := assets.ReadFile("params/test-web3auth.txt")
	require.NoError(t, err)
	files["test-plan.json"] = &fstest.MapFile{Data: []byte(`{"policy":"test.json"}`)}
	files["test.json"] = &fstest.MapFile{Data: fixturePolicy}
	files["test-web3auth.txt"] = &fstest.MapFile{Data: fixtureWallets}
	plans := []string{activationTestPlan, "test-plan"}
	require.NoError(t, validatePlanFiles(files, plans, accountPrefix, nil))
	_, err = configForPlan(files, "test-plan", address.NewBech32Codec(accountPrefix), nil)
	require.ErrorContains(t, err, `expected 'agoric'`)
	productionPolicy, err := readPlanFile(files, activationTestPlan)
	require.NoError(t, err)
	production, err := productionPolicy.buildPolicy(files, address.NewBech32Codec(accountPrefix), nil)
	require.NoError(t, err)
	require.ErrorContains(t, validatePlanFiles(files, plans, accountPrefix, map[string]bool{string(production.recovery): true}),
		"duplicate or module address")
}

func TestRecoveryLockPlanFileContracts(t *testing.T) {
	files := fstest.MapFS{
		"opt-out.json": {Data: []byte(`{}`)},
		"null.json":    {Data: []byte(`null`)},
	}
	policy, err := configForPlan(files, "opt-out", testPolicyAddressCodec(), nil)
	require.NoError(t, err)
	require.Nil(t, policy)
	_, err = configForPlan(files, "missing", testPolicyAddressCodec(), nil)
	require.ErrorIs(t, err, fs.ErrNotExist)
	_, err = configForPlan(files, "null", testPolicyAddressCodec(), nil)
	require.ErrorContains(t, err, "must be a JSON object")
	_, err = configForPlan(files, "../opt-out", testPolicyAddressCodec(), nil)
	require.ErrorIs(t, err, fs.ErrNotExist)
	_, err = configForPlan(files, "/opt-out", testPolicyAddressCodec(), nil)
	require.ErrorIs(t, err, fs.ErrNotExist)
}

func TestRecoveryLockSharedTestPolicy(t *testing.T) {
	const fixtureFile = "network-fixture.json"
	files := fstest.MapFS{
		"plan.json": {Data: []byte(`{"policy":"network-fixture.json"}`)},
	}
	_, err := readPlanFile(files, "plan")
	require.ErrorIs(t, err, fs.ErrNotExist)
	files[fixtureFile] = &fstest.MapFile{Data: []byte(`{"recovery_address":"fixture","expiry_margin":0,"unbonding_factor":"1.0"}`)}
	p, err := readPlanFile(files, "plan")
	require.NoError(t, err)
	require.Equal(t, "fixture", p.RecoveryAddress)
	files[fixtureFile] = &fstest.MapFile{Data: []byte(`{}`)}
	_, err = readPlanFile(files, "plan")
	require.ErrorContains(t, err, "referenced recovery lock policy must be a nonempty JSON object")
	files[fixtureFile] = &fstest.MapFile{Data: []byte(`{"policy":"network-fixture.json"}`)}
	_, err = readPlanFile(files, "plan")
	require.ErrorContains(t, err, "unknown field")
}

func TestRecoveryLockSharedProductionPolicy(t *testing.T) {
	files := activationTestFiles()
	files["plan.json"] = &fstest.MapFile{Data: []byte(`{"policy":"policies/mainnet-wallets.json"}`)}
	files["policies/mainnet-wallets.json"] = files[activationTestPlan+".json"]
	p, err := readPlanFile(files, "plan")
	require.NoError(t, err)
	policy, err := p.buildPolicy(files, address.NewBech32Codec(accountPrefix), nil)
	require.NoError(t, err)
	require.Len(t, policy.listed, 476)
}

func TestRecoveryLockUsesPolicyExpiryParameters(t *testing.T) {
	files := activationTestFiles()
	entry := files[activationTestPlan+".json"]
	entry.Data = bytes.Replace(entry.Data, []byte(`"expiry_margin":604800`), []byte(`"expiry_margin":3`), 1)
	entry.Data = bytes.Replace(entry.Data, []byte(`"unbonding_factor":"2.0"`), []byte(`"unbonding_factor":"1.5"`), 1)
	l, ctx := recoveryActivationContext(t)
	l.policyAddr = address.NewBech32Codec(accountPrefix)
	require.NoError(t, l.activate(ctx, files, activationTestPlan, func(context.Context) (time.Duration, error) {
		return 5 * time.Nanosecond, nil
	}))
	record, err := readActivation(l.activationStore(ctx))
	require.NoError(t, err)
	require.Equal(t, ctx.BlockTime().Add(3*time.Second+8*time.Nanosecond), record.Expiry)
	p, err := readPlanFile(files, activationTestPlan)
	require.NoError(t, err)
	_, err = p.expiryDelay(time.Duration(1<<63 - 1))
	require.ErrorContains(t, err, "exceeds maximum duration")
}

func TestRecoveryLockFeePayersUseApplicationAddressFormat(t *testing.T) {
	files := activationTestFiles()
	p, err := readPlanFile(files, activationTestPlan)
	require.NoError(t, err)
	codec := address.NewBech32Codec(accountPrefix)
	wallets := strings.SplitN(string(listedFile), "\n", 18)
	list := []byte(wallets[17])
	files["web3auth.txt"] = &fstest.MapFile{Data: list}
	p.ListCount -= 17
	p.ListSHA256 = fmt.Sprintf("%x", sha256.Sum256(list))

	// The codec accepts a 32-byte account and the policy accepts more than 16 payers.
	longAddress := bytes.Repeat([]byte{42}, 32)
	wallets[0], err = codec.BytesToString(longAddress)
	require.NoError(t, err)
	p.FeePayers = wallets[:17]
	cfg, err := p.buildPolicy(files, codec, nil)
	require.NoError(t, err)
	require.Len(t, cfg.payers, 17)
	require.True(t, cfg.isFeePayer(longAddress))
	lock, ctx := recoveryActivationContext(t)
	require.NoError(t, lock.persistActivation(ctx, activationRecord{
		Plan: activationTestPlan, Height: ctx.BlockHeight(), BlockTime: ctx.BlockTime(),
		Expiry: ctx.BlockTime().Add(time.Hour),
	}, cfg))
	genesis, err := lock.ExportGenesis(ctx)
	require.NoError(t, err)
	imported, importCtx := recoveryActivationContext(t)
	restore, err := imported.PrepareGenesis(importCtx, genesis)
	require.NoError(t, err)
	require.NoError(t, restore())
	require.Equal(t, cfg, imported.activeConfig(importCtx))

	p.FeePayers = nil
	_, err = p.buildPolicy(files, codec, nil)
	require.ErrorContains(t, err, "needs at least one fee payer")
}

func TestRecoveryLockInvalidPlanConfiguration(t *testing.T) {
	for _, tc := range []struct{ name, entry, want string }{
		{"invalid path", `{"fee_payers":["a","b"],"list":"../web3auth.txt","expiry_margin":0,"unbonding_factor":"1.0"}`, "file does not exist"},
		{"missing list", `{"fee_payers":["a","b"],"list":"absent.txt","expiry_margin":0,"unbonding_factor":"1.0"}`, "file does not exist"},
		{"obsolete test flag", `{"test_values":false}`, "unknown field"},
		{"duplicate fields", `{"list":"a.txt","list":"b.txt"}`, "duplicate JSON key"},
		{"missing policy file", `{"policy":"other.json"}`, "file does not exist"},
		{"absolute policy path", `{"policy":"/other.json"}`, "file does not exist"},
		{"policy path traversal", `{"policy":"../other.json"}`, "file does not exist"},
		{"policy path with leading dot", `{"policy":"./other.json"}`, "file does not exist"},
		{"missing expiry margin", `{"unbonding_factor":"2.0"}`, "expiry_margin"},
		{"negative expiry margin", `{"expiry_margin":-1,"unbonding_factor":"2.0"}`, "expiry_margin"},
		{"overflowing expiry margin", `{"expiry_margin":9223372037,"unbonding_factor":"2.0"}`, "expiry_margin"},
		{"missing unbonding factor", `{"expiry_margin":0}`, "unbonding_factor"},
		{"zero unbonding factor", `{"expiry_margin":0,"unbonding_factor":"0.0"}`, "unbonding_factor"},
		{"numeric unbonding factor", `{"expiry_margin":0,"unbonding_factor":2}`, "cannot unmarshal number"},
		{"non-string policy reference", `{"policy":null}`, "embedded recovery lock policy path must be a string"},
		{"policy reference with override", `{"policy":"test.json","list":"other.txt"}`, "unknown field"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := fstest.MapFS{"plan.json": {Data: []byte(tc.entry)}}
			_, err := configForPlan(files, "plan", testPolicyAddressCodec(), nil)
			require.ErrorContains(t, err, tc.want)
		})
	}
}

func recoveryActivationContext(t *testing.T) (*Lock, sdk.Context) {
	t.Helper()
	key := storetypes.NewKVStoreKey("test")
	store := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("transient"))
	t.Cleanup(func() { require.NoError(t, store.DB.Close()) })
	return &Lock{store: runtime.NewKVStoreService(key), policyAddr: testPolicyAddressCodec()}, store.Ctx.
		WithBlockHeight(10).WithBlockTime(time.Unix(500, 987).UTC())
}

func TestRecoveryLockProductionPlans(t *testing.T) {
	files, err := fs.Sub(assets, "params")
	require.NoError(t, err)
	production, err := readPlanFile(files, "production")
	require.NoError(t, err)
	want, err := production.buildPolicy(files, address.NewBech32Codec(accountPrefix), nil)
	require.NoError(t, err)
	for _, plan := range []string{"UNRELEASED_A3P_INTEGRATION", "UNRELEASED_devnet", "UNRELEASED_emerynet"} {
		t.Run(plan, func(t *testing.T) {
			l, ctx := recoveryActivationContext(t)
			ctx = ctx.WithChainID("agoric-3")
			err := l.Activate(ctx, plan, func(context.Context) (time.Duration, error) {
				return 21 * 24 * time.Hour, nil
			})
			if testBuild {
				require.ErrorContains(t, err, `expected 'agorictest'`)
				require.Nil(t, l.activeConfig(ctx))
				return
			}
			require.NoError(t, err)
			require.Equal(t, want, l.activeConfig(ctx))
		})
	}
}

func TestRecoveryLockUnreleasedPlansOptOut(t *testing.T) {
	l, ctx := recoveryActivationContext(t)
	for _, plan := range []string{"UNRELEASED_BASIC", "UNRELEASED_REAPPLY"} {
		require.NoError(t, l.Activate(ctx, plan, func(context.Context) (time.Duration, error) {
			t.Fatalf("%s opted out and should not read the unbonding time", plan)
			return 0, nil
		}))
		require.Nil(t, l.activeConfig(ctx))
	}
}

func TestRecoveryLockTestPlanOnSyntheticMainnetRequiresTestBuild(t *testing.T) {
	l, ctx := recoveryActivationContext(t)
	ctx = ctx.WithChainID("agoric-3")
	err := l.Activate(ctx, "RECOVERY_LOCK_TEST", func(context.Context) (time.Duration, error) {
		return 21 * 24 * time.Hour, nil
	})
	if !testBuild {
		require.ErrorContains(t, err, `expected 'agoric'`)
		require.Nil(t, l.activeConfig(ctx))
		return
	}
	require.NoError(t, err)
	require.Len(t, l.activeConfig(ctx).listed, 1)
}

func TestRecoveryLockActivationIsPersisted(t *testing.T) {
	l, ctx := recoveryActivationContext(t)
	plan, nextPlan, walletCount := "UNRELEASED_A3P_INTEGRATION", "production", 476
	if testBuild {
		plan, nextPlan, walletCount = "RECOVERY_LOCK_TEST", "test", 1
	}
	upgrade, commit := ctx.CacheContext()
	require.Nil(t, l.activeConfig(ctx))
	duration := 21 * 24 * time.Hour
	reads := 0
	unbonding := func(context.Context) (time.Duration, error) {
		reads++
		return duration, nil
	}
	require.NoError(t, l.Activate(upgrade, plan, unbonding))
	require.NotNil(t, l.activeConfig(upgrade))
	require.Nil(t, l.activeConfig(ctx.WithIsCheckTx(true)), "uncommitted activation must not affect CheckTx")
	commit()

	record, err := readActivation(l.activationStore(ctx))
	require.NoError(t, err)
	require.Equal(t, int64(10), record.Height)
	require.Equal(t, ctx.BlockTime(), record.BlockTime)
	require.Equal(t, ctx.BlockTime().Add(49*24*time.Hour), record.Expiry)
	reopened := &Lock{store: l.store, policyAddr: l.policyAddr}
	require.Len(t, reopened.activeConfig(ctx.WithIsCheckTx(true)).listed, walletCount)
	require.NotNil(t, reopened.activeConfig(ctx.WithIsReCheckTx(true)))
	require.NotNil(t, reopened.activeConfig(ctx.WithBlockTime(record.Expiry.Add(-time.Nanosecond))))
	require.Nil(t, reopened.activeConfig(ctx.WithBlockTime(record.Expiry)))
	// BaseApp starts CheckTx with an empty header after restart.
	admissionTime := record.BlockTime
	reopened.lastHeight = func() int64 { return record.Height }
	reopened.lastTime = func() time.Time { return admissionTime }
	emptyHeader := ctx.WithBlockHeight(0).WithBlockTime(time.Time{}).WithIsCheckTx(true)
	require.NotNil(t, reopened.activeConfig(emptyHeader))
	admissionTime = record.Expiry
	require.Nil(t, reopened.activeConfig(emptyHeader))
	duration *= 2
	require.NoError(t, reopened.Activate(ctx.WithBlockHeight(11), nextPlan, unbonding))
	again, err := readActivation(l.activationStore(ctx))
	require.NoError(t, err)
	require.Equal(t, record, again)
	require.Equal(t, 1, reads)
}
