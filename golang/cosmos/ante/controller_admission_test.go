package ante

import (
	"context"
	"errors"
	"testing"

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
			var receipts *admissionReceipts
			lateErr := errors.New("later ante failure")
			handler := BindControllerAdmission(func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
				ctx, err := sdk.ChainAnteDecorators(decorators...)(ctx, tx, simulate)
				require.NoError(t, err)
				receipts = ctx.Value(admissionReceiptsKey{}).(*admissionReceipts)
				require.False(t, receipts.consume(msg, 0), "receipts must not be usable within ante")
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
			// Finished receipts must not gain additional approvals after sealing.
			if variant == "missing-inbound" {
				recordAdmissionCheck(ctx, tx.GetMsgs(), inboundChecked)
			}
			if variant == "missing-controller" {
				recordAdmissionCheck(ctx, tx.GetMsgs(), controllerChecked)
			}
			if variant != "complete" {
				require.False(t, receipts.consume(msg, 0))
				return
			}
			copy := *msg.(*types.MsgProvision)
			require.False(t, receipts.consume(&copy, 0), "equal contents are insufficient")
			require.False(t, receipts.consume(msg, -1))
			require.False(t, receipts.consume(msg, 1))
			require.True(t, receipts.consume(msg, 0))
			require.False(t, receipts.consume(msg, 0), "a receipt is single use")
		})
	}
}
