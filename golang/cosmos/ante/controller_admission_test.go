package ante

import (
	"context"
	"errors"
	"testing"

	"github.com/cosmos/cosmos-sdk/baseapp/approval"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

func TestControllerAdmissionReceiptSealing(t *testing.T) {
	for _, variant := range []string{"complete", "missing-inbound", "missing-controller", "later-failure"} {
		t.Run(variant, func(t *testing.T) {
			tx := makeTestTx(&types.MsgProvision{})
			msg := tx.GetMsgs()[0].(vm.ControllerAdmissionMsg)
			k := mockSwingsetKeeper{inboundLimit: 10}
			var decorators []sdk.AnteDecorator
			if variant != "missing-inbound" {
				decorators = append(decorators, NewInboundDecorator(k))
			}
			if variant != "missing-controller" {
				decorators = append(decorators, NewAdmissionDecorator(k))
			}
			lateErr := errors.New("later ante failure")
			handler := BindControllerAdmission(func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
				ctx, err := sdk.ChainAnteDecorators(decorators...)(ctx, tx, simulate)
				require.NoError(t, err)
				require.ErrorIs(t, vm.RequireControllerAdmission(ctx, msg), vm.ErrControllerAdmissionRequired, "ante cannot execute its approval")
				if variant == "later-failure" {
					return ctx, lateErr
				}
				return ctx, nil
			})
			ctx, err := handler(sdk.Context{}.WithContext(context.Background()), tx, false)
			if variant == "later-failure" {
				require.ErrorIs(t, err, lateErr)
			} else {
				require.NoError(t, err)
			}
			// Running a missing decorator after sealing must not add its receipt.
			if variant == "missing-inbound" {
				_, err = NewInboundDecorator(k).AnteHandle(ctx, tx, false, nilAnteHandler)
				require.NoError(t, err)
			}
			if variant == "missing-controller" {
				_, err = NewAdmissionDecorator(k).AnteHandle(ctx, tx, false, nilAnteHandler)
				require.NoError(t, err)
			}
			_, err = approval.RunMsg(ctx, msg, 0, func(ctx sdk.Context, _ sdk.Msg) (*sdk.Result, error) {
				if variant != "complete" {
					require.ErrorIs(t, vm.RequireControllerAdmission(ctx, msg), vm.ErrControllerAdmissionRequired)
				} else {
					copy := *msg.(*types.MsgProvision)
					require.ErrorIs(t, vm.RequireControllerAdmission(ctx, &copy), vm.ErrControllerAdmissionRequired)
					require.NoError(t, vm.RequireControllerAdmission(ctx, msg))
					require.ErrorIs(t, vm.RequireControllerAdmission(ctx, msg), vm.ErrControllerAdmissionRequired, "approval is single use")
				}
				return &sdk.Result{}, nil
			})
			require.NoError(t, err)
		})
	}
}
