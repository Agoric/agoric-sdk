package ante

import (
	"context"
	"errors"
	"testing"

	"github.com/cosmos/cosmos-sdk/baseapp/approval"
	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

func TestNestedInboundAllowanceIsShared(t *testing.T) {
	for name, bind := range map[string]func(sdk.AnteHandler) sdk.AnteHandler{
		"controller": BindControllerAdmission, "generic": approval.DecorateAnteHandler,
	} {
		t.Run(name, func(t *testing.T) {
			for _, parentInbound := range []bool{false, true} {
				t.Run(map[bool]string{false: "sibling-scopes", true: "parent-and-child"}[parentInbound], func(t *testing.T) {
					k := mockSwingsetKeeper{inboundLimit: 100}
					chain := sdk.ChainAnteDecorators(NewInboundDecorator(k), NewAdmissionDecorator(k))
					child := bind(chain)
					parent := bind(func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
						ctx, err := chain(ctx, tx, simulate)
						require.NoError(t, err)
						if !parentInbound {
							// Propagate the parent context to two independent child scopes.
							_, err = child(ctx, makeTestTx(&types.MsgProvision{}), simulate)
							require.NoError(t, err)
						}
						_, err = child(ctx, makeTestTx(&types.MsgProvision{}), simulate)
						require.ErrorIs(t, err, ErrInboundQueueFull, "nested ante must not reset maxInboundPerTx")
						return ctx, nil
					})
					var tx sdk.Tx = makeTestTx(&banktypes.MsgSend{})
					if parentInbound {
						tx = makeTestTx(&types.MsgProvision{})
					}
					_, err := parent(sdk.Context{}.WithContext(context.Background()), tx, false)
					require.NoError(t, err)
				})
			}
		})
	}
}

func TestFailedChildDoesNotReplenishInboundAllowance(t *testing.T) {
	k := mockSwingsetKeeper{inboundLimit: 100}
	chain := sdk.ChainAnteDecorators(NewInboundDecorator(k), NewAdmissionDecorator(k))
	lateErr := errors.New("later child ante failure")
	failedChild := BindControllerAdmission(func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
		ctx, err := chain(ctx, tx, simulate)
		require.NoError(t, err)
		return ctx, lateErr
	})
	parent := BindControllerAdmission(func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
		ctx, err := chain(ctx, tx, simulate)
		require.NoError(t, err)
		_, err = failedChild(ctx, makeTestTx(&types.MsgProvision{}), simulate)
		require.ErrorIs(t, err, lateErr)
		_, err = BindControllerAdmission(chain)(ctx, makeTestTx(&types.MsgProvision{}), simulate)
		require.ErrorIs(t, err, ErrInboundQueueFull)
		return ctx, nil
	})
	_, err := parent(sdk.Context{}.WithContext(context.Background()), makeTestTx(&banktypes.MsgSend{}), false)
	require.NoError(t, err)
}
