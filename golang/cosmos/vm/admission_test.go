package vm_test

import (
	"context"
	"testing"

	"github.com/cosmos/cosmos-sdk/baseapp/approval"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/tx"
	authtx "github.com/cosmos/cosmos-sdk/x/auth/tx"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

func TestControllerAdmissionRejectsUnrelatedReceiptType(t *testing.T) {
	issuer, _ := approval.NewReceiptType()
	msg := &types.MsgProvision{}
	anyMsg, err := codectypes.NewAnyWithValue(msg)
	require.NoError(t, err)
	tx := authtx.WrapTx(&tx.Tx{Body: &tx.TxBody{Messages: []*codectypes.Any{anyMsg}}}).GetTx()
	ante := approval.DecorateAnteHandler(func(ctx sdk.Context, _ sdk.Tx, _ bool) (sdk.Context, error) {
		require.True(t, issuer.Issue(ctx, msg, 0))
		// The old callback-based verifier must not substitute for the two
		// specific receipt types required by the controller admission policy.
		return vm.WithControllerAdmission(ctx, func(vm.ControllerAdmissionMsg, int) bool { return true }), nil
	})
	ctx, err := ante(sdk.Context{}.WithContext(context.Background()), tx, false)
	require.NoError(t, err)
	_, err = approval.RunMsg(ctx, msg, 0, func(ctx sdk.Context, _ sdk.Msg) (*sdk.Result, error) {
		return nil, vm.RequireControllerAdmission(ctx, msg)
	})
	require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
}
