//go:build recoverylock_test

package gaia

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"cosmossdk.io/log"
	abci "github.com/cometbft/cometbft/abci/types"
	cmted25519 "github.com/cometbft/cometbft/crypto/ed25519"
	cmttypes "github.com/cometbft/cometbft/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	txtypes "github.com/cosmos/cosmos-sdk/types/tx"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/spf13/viper"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	vbanktypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/vbank/types"
)

func newRecoveryBlockFixture(t *testing.T) (recoveryFixture, sdk.AccAddress, abci.RequestFinalizeBlock) {
	t.Helper()
	db := dbm.NewMemDB()
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	controller := func(_ context.Context, _ bool, _ string) (string, error) {
		return "true", nil
	}
	opts := viper.New()
	opts.Set(flags.FlagHome, t.TempDir())
	app := NewAgoricApp(controller, vm.NewAgdServer(), log.NewNopLogger(), db, nil, true,
		opts, baseapp.SetChainID(recoveryTestChain))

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
	}
}

func TestRecoveryLockFinalizeBlockRecoveryFeeIsolation(t *testing.T) {
	f, recipient, block := newRecoveryBlockFixture(t)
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
		f, recipient, block := newRecoveryBlockFixture(t)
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
