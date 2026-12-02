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
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/spf13/viper"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	vbanktypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/vbank/types"
)

func TestFinalizeBlockRecoveryFeeIsolation(t *testing.T) {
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
	res, err := app.FinalizeBlock(&abci.RequestFinalizeBlock{
		Height: 10, Time: blockTime, ProposerAddress: validator.Address, Txs: [][]byte{listedTx, unlistedTx},
	})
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
