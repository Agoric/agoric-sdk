package keeper_test

import (
	"context"
	"testing"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/keeper"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

// A zero keeper makes any attempted keeper access observable as a panic. The
// protocol guard must reject before validation, charging, or other side effects.
func TestControllerMessagesRequireAdmission(t *testing.T) {
	server := keeper.NewMsgServerImpl(keeper.Keeper{})
	ctx := sdk.Context{}.WithContext(context.Background())
	for name, call := range map[string]func() error{
		"DeliverInbound":    func() error { _, err := server.DeliverInbound(ctx, &types.MsgDeliverInbound{}); return err },
		"WalletAction":      func() error { _, err := server.WalletAction(ctx, &types.MsgWalletAction{}); return err },
		"WalletSpendAction": func() error { _, err := server.WalletSpendAction(ctx, &types.MsgWalletSpendAction{}); return err },
		"Provision":         func() error { _, err := server.Provision(ctx, &types.MsgProvision{}); return err },
		"InstallBundle":     func() error { _, err := server.InstallBundle(ctx, &types.MsgInstallBundle{}); return err },
		"SendChunk":         func() error { _, err := server.SendChunk(ctx, &types.MsgSendChunk{}); return err },
	} {
		t.Run(name, func(t *testing.T) {
			require.NotPanics(t, func() {
				err := call()
				require.ErrorContains(t, err, "controller admission required")
			})
		})
	}
}
