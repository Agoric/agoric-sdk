//go:build recoverylock_test

package cmd

import (
	"bytes"
	"os"
	"testing"
	"time"

	"cosmossdk.io/log"
	gaia "github.com/Agoric/agoric-sdk/golang/cosmos/app"
	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	tmproto "github.com/cometbft/cometbft/proto/tendermint/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/server"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	"github.com/stretchr/testify/require"
)

// The embedded fixture lists the address whose 20 bytes all equal 1
// and activates at height 3.
func TestRecoveryLockStartAppWithEmbeddedRecoveryLock(t *testing.T) {
	if os.Getenv("AGORIC_RUN_EMBEDDED_RECOVERY_LOCK_TEST") != "1" {
		t.Skip("requires the embedded recovery lock fixture")
	}
	const chainID = "agoric-local"
	db := dbm.NewMemDB()
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	creator := appCreator{agdServer: vm.NewAgdServer()}
	app := creator.newApp(log.NewNopLogger(), db, nil, simtestutil.AppOptionsMap{
		flags.FlagHome: t.TempDir(), flags.FlagChainID: chainID, server.FlagPruning: "default",
	}).(*gaia.GaiaApp)
	ctx := app.NewUncachedContext(false, tmproto.Header{ChainID: chainID, Height: 2, Time: time.Unix(100, 0)})
	from := sdk.AccAddress(bytes.Repeat([]byte{1}, 20))
	to := sdk.AccAddress(bytes.Repeat([]byte{2}, 20))
	coins := sdk.NewCoins(sdk.NewInt64Coin("ubld", 5))
	require.NoError(t, app.BankKeeper.MintCoins(ctx, minttypes.ModuleName, coins.Add(coins...)))
	require.NoError(t, app.BankKeeper.SendCoinsFromModuleToAccount(ctx, minttypes.ModuleName, from, coins.Add(coins...)))
	require.NoError(t, app.BankKeeper.SendCoins(ctx, from, to, coins))
	require.ErrorIs(t, app.BankKeeper.SendCoins(ctx.WithBlockHeight(3), from, to, coins), recoverylock.ErrLocked)
}
