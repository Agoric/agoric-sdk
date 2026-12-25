//go:build recoverylock_test

package gaia

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"cosmossdk.io/core/header"
	"cosmossdk.io/log"
	upgradetypes "cosmossdk.io/x/upgrade/types"
	abci "github.com/cometbft/cometbft/abci/types"
	cmted25519 "github.com/cometbft/cometbft/crypto/ed25519"
	tmproto "github.com/cometbft/cometbft/proto/tendermint/types"
	cmttypes "github.com/cometbft/cometbft/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	txtypes "github.com/cosmos/cosmos-sdk/types/tx"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/spf13/viper"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/agoric"
	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	swingsetkeeper "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/keeper"
	swingsettypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
	vbanktypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/vbank/types"
	vstoragetesting "github.com/Agoric/agoric-sdk/golang/cosmos/x/vstorage/testing"
)

func init() { agoric.SetAgoricConfig(sdk.GetConfig()) }

func newRecoveryBlockApp(t *testing.T) (*GaiaApp, dbm.DB) {
	t.Helper()
	db := dbm.NewMemDB()
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	controller := func(_ context.Context, _ bool, _ string) (string, error) {
		return "true", nil
	}
	opts := viper.New()
	opts.Set(flags.FlagHome, t.TempDir())
	opts.Set(FlagSwingStoreExportMode, "skip")
	opts.Set(FlagSwingStoreExportDir, t.TempDir())
	app := NewAgoricApp(controller, vm.NewAgdServer(), log.NewNopLogger(), db, nil, true,
		opts, baseapp.SetChainID(recoveryTestChain))
	return app, db
}

func newRecoveryBlockFixture(t *testing.T) (recoveryFixture, sdk.AccAddress, abci.RequestFinalizeBlock, dbm.DB) {
	t.Helper()
	app, db := newRecoveryBlockApp(t)
	signer := func(role string) recoverySigner {
		key := secp256k1.GenPrivKeyFromSecret([]byte("recovery fee isolation test: " + role))
		return recoverySigner{key: key, addr: sdk.AccAddress(key.PubKey().Address())}
	}
	f := recoveryFixture{app: app, listed: signer("listed"), other: signer("unlisted"), recovery: signer("recovery"), payer: signer("payer")}
	recipient := signer("recipient").addr
	var accounts []authtypes.GenesisAccount
	var balances []banktypes.Balance
	for _, addr := range []sdk.AccAddress{f.listed.addr, f.other.addr, f.recovery.addr, f.payer.addr, recipient} {
		accounts = append(accounts, authtypes.NewBaseAccountWithAddress(addr))
		balances = append(balances, banktypes.Balance{Address: addr.String(), Coins: recoveryCoins(10000)})
	}
	validator := cmttypes.NewValidator(cmted25519.GenPrivKeyFromSecret([]byte("recovery fee isolation validator")).PubKey(), 1)
	valSet := cmttypes.NewValidatorSet([]*cmttypes.Validator{validator})
	genesis, err := simtestutil.GenesisStateWithValSet(app.AppCodec(), app.DefaultGenesis(), valSet, accounts, balances...)
	require.NoError(t, err)
	state, err := json.Marshal(genesis)
	require.NoError(t, err)
	blockTime := time.Unix(100, 0).UTC()
	consensusParams := cmttypes.DefaultConsensusParams().ToProto()
	_, err = app.InitChain(&abci.RequestInitChain{
		ChainId: recoveryTestChain, InitialHeight: 10, Time: blockTime, AppStateBytes: state,
		ConsensusParams: &consensusParams,
	})
	require.NoError(t, err)
	f.ctx = app.GetContextForFinalizeBlock(nil)
	return f, recipient, abci.RequestFinalizeBlock{
		Height: 10, Time: blockTime, ProposerAddress: validator.Address,
	}, db
}

func TestRecoveryLockEnforcementAfterGenesisImport(t *testing.T) {
	f, recipient, block, _ := newRecoveryBlockFixture(t)
	app := f.app
	ctx := f.ctx.WithBlockHeight(block.Height).WithBlockTime(block.Time)
	unbonding, err := app.StakingKeeper.UnbondingTime(ctx)
	require.NoError(t, err)
	require.NoError(t, app.recoveryLock.Activate(ctx, "RECOVERY_LOCK_TEST", app.StakingKeeper.UnbondingTime))
	coins := recoveryCoins(1)
	require.ErrorIs(t, app.BankKeeper.SendCoins(ctx, f.listed.addr, recipient, coins), recoverylock.ErrLocked)
	_, err = app.FinalizeBlock(&block)
	require.NoError(t, err)
	_, err = app.Commit()
	require.NoError(t, err)

	exported, err := app.ExportAppStateAndValidators(false, nil, nil)
	require.NoError(t, err)
	imported, _ := newRecoveryBlockApp(t)
	// This Go fixture has no SwingStore artifacts to restore.
	var state GenesisState
	require.NoError(t, json.Unmarshal(exported.AppState, &state))
	state[swingsettypes.ModuleName] = imported.DefaultGenesis()[swingsettypes.ModuleName]
	appState, err := json.Marshal(state)
	require.NoError(t, err)
	_, err = imported.InitChain(&abci.RequestInitChain{
		ChainId: recoveryTestChain, InitialHeight: exported.Height, Time: block.Time.Add(time.Second),
		AppStateBytes: appState, ConsensusParams: &exported.ConsensusParams,
	})
	require.NoError(t, err)

	expiry := block.Time.Add(2*unbonding + 7*24*time.Hour)
	importCtx := imported.GetContextForFinalizeBlock(nil).WithBlockHeight(exported.Height)
	require.ErrorIs(t, imported.BankKeeper.SendCoins(importCtx.WithBlockTime(expiry.Add(-time.Nanosecond)), f.listed.addr, recipient, coins), recoverylock.ErrLocked)
	require.NoError(t, imported.BankKeeper.SendCoins(importCtx.WithBlockTime(expiry), f.listed.addr, recipient, coins))
}

func TestRecoveryLockRejectsInvalidGenesisBeforeSwingStoreRestore(t *testing.T) {
	app, _ := newRecoveryBlockApp(t)
	state := app.DefaultGenesis()
	state[recoverylock.GenesisKey] = json.RawMessage(`{}`)
	var swingState map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(state[swingsettypes.ModuleName], &swingState))
	swingState["swing_store_export_data_hash"] = json.RawMessage(`"sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"`)
	// The fixture has no SwingStore export directory, so reaching restore would panic.
	var err error
	state[swingsettypes.ModuleName], err = json.Marshal(swingState)
	require.NoError(t, err)
	appState, err := json.Marshal(state)
	require.NoError(t, err)
	_, err = app.InitChain(&abci.RequestInitChain{
		ChainId: recoveryTestChain, InitialHeight: 10, Time: time.Unix(100, 0), AppStateBytes: appState,
	})
	require.ErrorContains(t, err, "invalid recovery lock genesis window")
}

func TestRecoveryLockFinalizeBlockRecoveryFeeIsolation(t *testing.T) {
	f, recipient, block, _ := newRecoveryBlockFixture(t)
	app := f.app
	app.recoveryLock.SetTestConfig(10, 200, f.recovery.addr, []sdk.AccAddress{f.listed.addr}, []sdk.AccAddress{f.payer.addr})

	encodeSend := func(from recoverySigner) []byte {
		msg := banktypes.NewMsgSend(from.addr, recipient, recoveryCoins(10))
		tx := f.signed(t, []sdk.Msg{msg}, nil, nil, recoveryCoins(1), from)
		encoded, err := app.GetTxConfig().TxEncoder()(tx)
		require.NoError(t, err)
		return encoded
	}
	unlistedTx := encodeSend(f.other)
	listedTx := encodeSend(f.listed)
	block.Txs = [][]byte{listedTx, unlistedTx}
	res, err := app.FinalizeBlock(&block)
	require.NoError(t, err)
	require.Len(t, res.TxResults, 2)
	f.ctx = app.GetContextForFinalizeBlock(nil)
	require.EqualValues(t, 10000, f.balance(f.listed.addr), "refused listed transaction must leave the balance unchanged")
	require.Equal(t, recoverylock.ErrLocked.Codespace(), res.TxResults[0].Codespace, res.TxResults[0].Log)
	require.Equal(t, recoverylock.ErrLocked.ABCICode(), res.TxResults[0].Code, res.TxResults[0].Log)

	control := res.TxResults[1]
	require.Zero(t, control.Code, control.Log)
	require.EqualValues(t, 9989, f.balance(f.other.addr))
	require.EqualValues(t, 10010, f.balance(recipient))
	require.EqualValues(t, 1, f.balance(authtypes.NewModuleAddress(vbanktypes.ReservePoolName)))
	require.EqualValues(t, 1, app.AccountKeeper.GetAccount(f.ctx, f.other.addr).GetSequence())
	controlJSON, err := json.Marshal(control)
	require.NoError(t, err)
	t.Logf("unlisted transaction result %s", controlJSON)
}

func TestRecoveryLockMalformedFeeGranterModes(t *testing.T) {
	type outcome struct {
		codespace string
		code      uint32
	}
	run := func(t *testing.T, active, listed bool) [3]outcome {
		t.Helper()
		f, recipient, block, _ := newRecoveryBlockFixture(t)
		_, err := f.app.FinalizeBlock(&block)
		require.NoError(t, err)
		_, err = f.app.Commit()
		require.NoError(t, err)
		block.Height++
		f.ctx = f.app.GetContextForCheckTx(nil)
		if active {
			f.app.recoveryLock.SetTestConfig(block.Height, 200, f.recovery.addr, []sdk.AccAddress{f.listed.addr}, []sdk.AccAddress{f.payer.addr})
		}
		from := f.other
		to := recipient
		if listed {
			from = f.listed
			to = f.recovery.addr
		}
		msg := banktypes.NewMsgSend(from.addr, to, recoveryCoins(10))
		config := f.app.GetTxConfig()
		builder := config.NewTxBuilder()
		require.NoError(t, builder.SetMsgs(msg))
		builder.SetGasLimit(600000)
		builder.SetFeeAmount(recoveryCoins(1))
		builder.SetFeePayer(f.payer.addr)
		// Set the wire field directly because the builder takes a typed address.
		protoTx := builder.GetTx().(interface{ GetProtoTx() *txtypes.Tx })
		protoTx.GetProtoTx().GetAuthInfo().GetFee().Granter = "invalid"
		tx := f.sign(t, builder, from, f.payer)
		encoded, err := config.TxEncoder()(tx)
		require.NoError(t, err)
		_, err = config.TxDecoder()(encoded)
		require.NoError(t, err)

		var results [3]outcome
		for i, mode := range []abci.CheckTxType{abci.CheckTxType_New, abci.CheckTxType_Recheck} {
			res, err := f.app.CheckTx(&abci.RequestCheckTx{Tx: encoded, Type: mode})
			require.NoError(t, err)
			require.NotZero(t, res.Code, mode.String())
			if listed {
				require.Contains(t, res.Log, "recovery fees require a configured payer and no fee grant", mode.String())
			}
			results[i] = outcome{res.Codespace, res.Code}
		}

		block.Txs = [][]byte{encoded}
		res, err := f.app.FinalizeBlock(&block)
		require.NoError(t, err)
		require.Len(t, res.TxResults, 1)
		result := res.TxResults[0]
		require.NotZero(t, result.Code)
		if listed {
			require.Contains(t, result.Log, "recovery fees require a configured payer and no fee grant")
		}
		results[2] = outcome{result.Codespace, result.Code}
		f.ctx = f.app.GetContextForFinalizeBlock(nil)
		require.EqualValues(t, 10000, f.balance(from.addr))
		require.EqualValues(t, 10000, f.balance(f.payer.addr))
		require.EqualValues(t, 10000, f.balance(to))
		return results
	}
	t.Run("listed", func(t *testing.T) {
		want := outcome{recoverylock.ErrLocked.Codespace(), recoverylock.ErrLocked.ABCICode()}
		require.Equal(t, [3]outcome{want, want, want}, run(t, true, true))
	})
	t.Run("unlisted", func(t *testing.T) {
		upstream := run(t, false, false)
		require.Equal(t, [3]outcome{upstream[0], upstream[0], upstream[0]}, upstream)
		require.Equal(t, upstream, run(t, true, false))
	})
}

// The upgrade runs in the pre-block phase, before any of its transactions.
func TestRecoveryLockActivatesInUpgradeBlock(t *testing.T) {
	const name = "RECOVERY_LOCK_TEST"
	f, recipient, block, db := newRecoveryBlockFixture(t)
	app := f.app
	plan := upgradetypes.Plan{Name: name, Height: block.Height + 1}
	app.UpgradeKeeper.SetUpgradeHandler(name, makeUnreleasedUpgradeHandler(app, name))

	// The fixture applies a follow-up upgrade, after the release's primary upgrade.
	priorPlan := upgradetypes.Plan{Name: upgradeNamesOfThisVersion[0], Height: block.Height - 1}
	app.UpgradeKeeper.SetUpgradeHandler(priorPlan.Name, func(_ context.Context, _ upgradetypes.Plan, versions module.VersionMap) (module.VersionMap, error) {
		return versions, nil
	})
	priorCtx := f.ctx.WithHeaderInfo(header.Info{Height: priorPlan.Height})
	require.NoError(t, app.UpgradeKeeper.ApplyUpgrade(priorCtx, priorPlan))

	queues := []string{swingsetkeeper.StoragePathHighPriorityQueue, swingsetkeeper.StoragePathActionQueue}
	restricted := fmt.Sprintf(`{"action":{"type":"WALLET_ACTION","owner":%q}}`, f.listed.addr.String())
	unrestricted := `{"action":{"type":"VBANK_BALANCE_UPDATE"}}`
	for _, queue := range queues {
		require.NoError(t, app.VstorageKeeper.PushQueueItem(f.ctx, queue, restricted))
		require.NoError(t, app.VstorageKeeper.PushQueueItem(f.ctx, queue, unrestricted))
	}
	_, err := app.FinalizeBlock(&block)
	require.NoError(t, err)
	_, err = app.Commit()
	require.NoError(t, err)

	// Model a plan scheduled by the previous binary. This process has the
	// new handler registered, so a pre-block before H would reject that plan.
	previous := app.NewUncachedContext(false, tmproto.Header{ChainID: recoveryTestChain, Height: block.Height, Time: block.Time})
	require.NoError(t, app.UpgradeKeeper.ScheduleUpgrade(previous, plan))

	block.Height++
	block.Time = block.Time.Add(time.Second)
	f.ctx = app.GetContextForCheckTx(nil)
	for _, queue := range queues {
		items, err := vstoragetesting.GetQueueItems(f.ctx, app.VstorageKeeper, queue)
		require.NoError(t, err)
		require.Equal(t, []string{restricted, unrestricted}, items)
	}
	encode := func(to, payer sdk.AccAddress, signers ...recoverySigner) []byte {
		msg := banktypes.NewMsgSend(f.listed.addr, to, recoveryCoins(10))
		tx := f.signed(t, []sdk.Msg{msg}, payer, nil, recoveryCoins(1), signers...)
		encoded, err := app.GetTxConfig().TxEncoder()(tx)
		require.NoError(t, err)
		return encoded
	}
	refused := encode(recipient, nil, f.listed)
	allowed := encode(f.recovery.addr, f.payer.addr, f.listed, f.payer)
	admit, err := app.CheckTx(&abci.RequestCheckTx{Tx: refused, Type: abci.CheckTxType_New})
	require.NoError(t, err)
	require.Zero(t, admit.Code, admit.Log)

	proposal, err := app.ProcessProposal(&abci.RequestProcessProposal{
		Txs: [][]byte{refused}, Height: block.Height, Time: block.Time, ProposerAddress: block.ProposerAddress,
	})
	require.NoError(t, err)
	require.Equal(t, abci.ResponseProcessProposal_ACCEPT, proposal.Status)

	// The upgraded process starts with the SwingSet controller stopped.
	app.controllerInited = false
	block.Txs = [][]byte{refused, allowed}
	result, err := app.FinalizeBlock(&block)
	require.NoError(t, err)
	require.Len(t, result.TxResults, 2)
	require.Equal(t, recoverylock.ErrLocked.Codespace(), result.TxResults[0].Codespace, result.TxResults[0].Log)
	require.Equal(t, recoverylock.ErrLocked.ABCICode(), result.TxResults[0].Code, result.TxResults[0].Log)
	require.Zero(t, result.TxResults[1].Code, result.TxResults[1].Log)
	f.ctx = app.GetContextForFinalizeBlock(nil)
	for _, queue := range queues {
		items, err := vstoragetesting.GetQueueItems(f.ctx, app.VstorageKeeper, queue)
		require.NoError(t, err)
		require.Equal(t, []string{unrestricted}, items)
	}

	_, err = app.Commit()
	require.NoError(t, err)
	for _, mode := range []abci.CheckTxType{abci.CheckTxType_New, abci.CheckTxType_Recheck} {
		result, err := app.CheckTx(&abci.RequestCheckTx{Tx: refused, Type: mode})
		require.NoError(t, err)
		require.Equal(t, recoverylock.ErrLocked.Codespace(), result.Codespace, result.Log)
		require.Equal(t, recoverylock.ErrLocked.ABCICode(), result.Code, result.Log)
	}
	block.Height++
	block.Time = block.Time.Add(time.Second)
	block.Txs = [][]byte{refused}
	next, err := app.FinalizeBlock(&block)
	require.NoError(t, err)
	require.Equal(t, recoverylock.ErrLocked.ABCICode(), next.TxResults[0].Code)
	_, err = app.Commit()
	require.NoError(t, err)

	reopened := openRecoveryApp(t, db, recoveryTestChain)
	checked, err := reopened.CheckTx(&abci.RequestCheckTx{Tx: refused, Type: abci.CheckTxType_New})
	require.NoError(t, err)
	require.Equal(t, recoverylock.ErrLocked.Codespace(), checked.Codespace, checked.Log)
	require.Equal(t, recoverylock.ErrLocked.ABCICode(), checked.Code, checked.Log)
}
