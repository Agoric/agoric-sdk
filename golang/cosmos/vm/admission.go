package vm

import (
	sdkerrors "cosmossdk.io/errors"
	"github.com/cosmos/cosmos-sdk/baseapp"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// ErrControllerAdmissionRequired distinguishes missing protocol participation
// from transient controller refusal or a full inbound queue.
var ErrControllerAdmissionRequired = sdkerrors.Register("vm", 2, "controller admission required")

type controllerAdmissionKey struct{}

// WithControllerAdmission installs a verifier for ante's transaction-local
// receipts. The ante handler owns the receipt state; message servers receive
// only the ability to consume a receipt, not to approve another message.
// Installing a verifier alone does not confer BaseApp execution authority.
func WithControllerAdmission(ctx sdk.Context, consume func(ControllerAdmissionMsg, int) bool) sdk.Context {
	return ctx.WithValue(controllerAdmissionKey{}, consume)
}

// RequireControllerAdmission must be the first operation of a public message
// server method for a ControllerAdmissionMsg. Both ante protocols and the active
// top-level BaseApp dispatch must identify this exact message occurrence. The
// execution scope and receipt can each be consumed only once.
func RequireControllerAdmission(ctx sdk.Context, msg ControllerAdmissionMsg) error {
	consume, ok := ctx.Value(controllerAdmissionKey{}).(func(ControllerAdmissionMsg, int) bool)
	if !ok || consume == nil {
		return ErrControllerAdmissionRequired
	}
	index, ok := baseapp.ConsumeTxMsgExecution(ctx, msg)
	if !ok || !consume(msg, index) {
		return ErrControllerAdmissionRequired
	}
	return nil
}
