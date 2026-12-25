package recoverylock

import (
	"context"
	"io/fs"
	"testing"
	"testing/fstest"
	"time"

	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"
)

const activationTestPlan = "activation-test"

func activationTestFiles() fstest.MapFS {
	return fstest.MapFS{
		activationTestPlan + ".json": {Data: []byte(`{
			"recovery_address":"agoric1atuap9kfnt6y8ykvn3437e7j3z8qffh3jk3y72",
			"fee_payers":["agoric1mhwea2pnk7td6pt44fwl2r8vx4nhm2dcnv98td","agoric1m0rl5rjq8djmzm9heqzhwlxd8l7aj4v37a58ah"],
			"list_sha256":"342257b8f89b5eac239ce45c5127a238b067452824b2a48a5c713983feed429a",
			"list_count":476,"test_values":false,"list":"web3auth.txt"
		}`)},
		"web3auth.txt": {Data: listedFile},
	}
}

func TestRecoveryLockPlanEligibility(t *testing.T) {
	files, err := fs.Sub(assets, "params")
	require.NoError(t, err)
	productionFiles := activationTestFiles()
	for _, tc := range []struct {
		files       fs.FS
		plan, chain string
		active      bool
		wantError   string
	}{
		{files: productionFiles, plan: activationTestPlan, chain: mainnetChainID, active: true},
		{files: productionFiles, plan: activationTestPlan, chain: "agoric-local", wantError: "production recovery lock values require mainnet"},
		{files: files, plan: "UNRELEASED_A3P_INTEGRATION", chain: mainnetChainID, wantError: "mainnet requires production recovery lock values"},
		{files: files, plan: "unrelated", chain: mainnetChainID, wantError: "file does not exist"},
	} {
		cfg, err := configForPlan(tc.files, tc.plan, tc.chain, nil)
		if tc.wantError == "" {
			require.NoError(t, err)
		} else {
			require.ErrorContains(t, err, tc.wantError)
		}
		require.Equal(t, tc.active, cfg != nil, tc.plan)
	}
	for _, plan := range []string{"UNRELEASED_BASIC", "UNRELEASED_A3P_INTEGRATION", "UNRELEASED_devnet", "UNRELEASED_emerynet", "UNRELEASED_REAPPLY"} {
		cfg, err := configForPlan(files, plan, "recoverylock-tests", nil)
		if testBuild {
			require.NoError(t, err, plan)
			require.NotNil(t, cfg, plan)
		} else {
			require.ErrorContains(t, err, "require the recoverylock_test tag", plan)
		}
	}
}

func TestRecoveryLockPlanSelectionUsesExactName(t *testing.T) {
	if !testBuild {
		t.Skip("requires test recovery values")
	}
	files, err := fs.Sub(assets, "params")
	require.NoError(t, err)
	for _, chain := range []string{"recoverylock-tests", "testnet-with-a-different-id"} {
		cfg, err := configForPlan(files, "UNRELEASED_A3P_INTEGRATION", chain, nil)
		require.NoError(t, err)
		require.NotNil(t, cfg, "the ID of a non-mainnet chain must not select the policy")
	}
}

func TestRecoveryLockPlanFileContracts(t *testing.T) {
	files := fstest.MapFS{
		"opt-out.json": {Data: []byte(`{}`)},
		"null.json":    {Data: []byte(`null`)},
	}
	policy, err := configForPlan(files, "opt-out", mainnetChainID, nil)
	require.NoError(t, err)
	require.Nil(t, policy)
	_, err = configForPlan(files, "missing", mainnetChainID, nil)
	require.ErrorIs(t, err, fs.ErrNotExist)
	_, err = configForPlan(files, "null", mainnetChainID, nil)
	require.ErrorContains(t, err, "must be a JSON object")
	_, err = configForPlan(files, "../opt-out", mainnetChainID, nil)
	require.ErrorContains(t, err, "invalid recovery lock plan name")
}

func TestRecoveryLockSharedTestPolicy(t *testing.T) {
	const fixtureFile = "network-fixture.json"
	files := fstest.MapFS{
		"plan.json": {Data: []byte(`{"policy":"network-fixture.json"}`)},
	}
	_, err := readPlanFile(files, "plan")
	require.ErrorIs(t, err, fs.ErrNotExist)
	files[fixtureFile] = &fstest.MapFile{Data: []byte(`{"test_values":true}`)}
	p, err := readPlanFile(files, "plan")
	require.NoError(t, err)
	require.True(t, *p.TestValues)
	_, err = configForPlan(files, "plan", mainnetChainID, nil)
	require.ErrorContains(t, err, "mainnet requires production recovery lock values")
	files[fixtureFile] = &fstest.MapFile{Data: []byte(`{}`)}
	_, err = readPlanFile(files, "plan")
	require.ErrorContains(t, err, "missing recovery lock test_values")
	files[fixtureFile] = &fstest.MapFile{Data: []byte(`{"policy":"network-fixture.json"}`)}
	_, err = readPlanFile(files, "plan")
	require.ErrorContains(t, err, "unknown field")
}

func TestRecoveryLockSharedProductionPolicy(t *testing.T) {
	files := activationTestFiles()
	files["plan.json"] = &fstest.MapFile{Data: []byte(`{"policy":"./policies/mainnet-wallets.json"}`)}
	files["policies/mainnet-wallets.json"] = files[activationTestPlan+".json"]
	policy, err := configForPlan(files, "plan", mainnetChainID, nil)
	require.NoError(t, err)
	require.Len(t, policy.listed, 476)
	_, err = configForPlan(files, "plan", "agoric-local", nil)
	require.ErrorContains(t, err, "production recovery lock values require mainnet")
}

func TestRecoveryLockInvalidPlanConfiguration(t *testing.T) {
	for _, tc := range []struct{ name, entry, want string }{
		{"invalid path", `{"test_values":false,"fee_payers":["a","b"],"list":"../web3auth.txt"}`, "invalid embedded recovery lock list path"},
		{"missing list", `{"test_values":false,"fee_payers":["a","b"],"list":"absent.txt"}`, "file does not exist"},
		{"missing test flag", `{"list":"web3auth.txt"}`, "missing recovery lock test_values"},
		{"test values on mainnet", `{"test_values":true}`, "mainnet requires production recovery lock values"},
		{"duplicate fields", `{"test_values":false,"test_values":true}`, "duplicate JSON key"},
		{"missing policy file", `{"policy":"other.json"}`, "file does not exist"},
		{"absolute policy path", `{"policy":"/other.json"}`, "invalid embedded recovery lock policy path"},
		{"policy path traversal", `{"policy":"../other.json"}`, "invalid embedded recovery lock policy path"},
		{"non-JSON policy filename", `{"policy":"other.txt"}`, "invalid embedded recovery lock policy path"},
		{"non-string policy reference", `{"policy":null}`, "embedded recovery lock policy path must be a string"},
		{"policy reference with override", `{"policy":"test.json","test_values":false}`, "unknown field"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := fstest.MapFS{"plan.json": {Data: []byte(tc.entry)}}
			_, err := configForPlan(files, "plan", mainnetChainID, nil)
			require.ErrorContains(t, err, tc.want)
		})
	}
}

func recoveryActivationContext(t *testing.T) (*Lock, sdk.Context) {
	t.Helper()
	key := storetypes.NewKVStoreKey("test")
	store := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("transient"))
	t.Cleanup(func() { require.NoError(t, store.DB.Close()) })
	return &Lock{store: runtime.NewKVStoreService(key)}, store.Ctx.
		WithChainID(mainnetChainID).WithBlockHeight(10).WithBlockTime(time.Unix(500, 987).UTC())
}

func TestRecoveryLockActivationIsPersisted(t *testing.T) {
	l, ctx := recoveryActivationContext(t)
	files := activationTestFiles()
	upgrade, commit := ctx.CacheContext()
	require.Nil(t, l.activeConfig(ctx))
	duration := 21 * 24 * time.Hour
	reads := 0
	unbonding := func(context.Context) (time.Duration, error) {
		reads++
		return duration, nil
	}
	require.NoError(t, l.activate(upgrade, files, activationTestPlan, unbonding))
	require.NotNil(t, l.activeConfig(upgrade))
	require.Nil(t, l.activeConfig(ctx.WithIsCheckTx(true)), "uncommitted activation must not affect CheckTx")
	commit()

	record, err := readActivation(l.activationStore(ctx))
	require.NoError(t, err)
	require.Equal(t, int64(10), record.Height)
	require.Equal(t, ctx.BlockTime(), record.BlockTime)
	require.Equal(t, ctx.BlockTime().Add(49*24*time.Hour), record.Expiry)
	reopened := &Lock{store: l.store}
	require.Len(t, reopened.activeConfig(ctx.WithIsCheckTx(true)).listed, 476)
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
	require.NoError(t, reopened.activate(ctx.WithBlockHeight(11), files, activationTestPlan, unbonding))
	again, err := readActivation(l.activationStore(ctx))
	require.NoError(t, err)
	require.Equal(t, record, again)
	require.Equal(t, 1, reads)
}

func TestRecoveryLockPreservesLegacyExpiry(t *testing.T) {
	l, ctx := recoveryActivationContext(t)
	var err error
	l.cfg, err = configForChain(mainnetChainID, configuredManifest(t), listedFile, nil)
	require.NoError(t, err)
	ctx = ctx.WithBlockHeight(l.cfg.height + 1)
	require.NoError(t, l.activate(ctx, activationTestFiles(), activationTestPlan, func(context.Context) (time.Duration, error) {
		t.Fatal("migration must not read unbonding time again")
		return 0, nil
	}))
	record, err := readActivation(l.activationStore(ctx))
	require.NoError(t, err)
	require.Equal(t, l.cfg.expiry, record.Expiry.Unix())
	require.Equal(t, l.cfg.listed, (&Lock{store: l.store}).activeConfig(ctx).listed)
}
