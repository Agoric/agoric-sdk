package vm

import (
	sdkerrors "cosmossdk.io/errors"
	"github.com/cosmos/cosmos-sdk/baseapp/approval"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// ErrControllerAdmissionRequired distinguishes missing protocol participation
// from transient controller refusal or a full inbound queue.
var ErrControllerAdmissionRequired = sdkerrors.Register("vm", 2, "controller admission required")

// Only the decorator factories hold issuers. The global message-server guard
// closes over verifiers for these two distinct, process-local receipt types.
var (
	inboundIssuer, inboundVerifier       = approval.NewReceiptType()
	controllerIssuer, controllerVerifier = approval.NewReceiptType()
)

func isControllerAdmissionMsg(msg sdk.Msg) bool {
	_, ok := msg.(ControllerAdmissionMsg)
	return ok
}

// WithInboundAdmissionReceipt wraps the inbound check with its private issuer.
// Reuse this decorated check across loops to issue compatible receipt types in
// each loop's fresh approval scope. The supplied check owns its policy semantics.
func WithInboundAdmissionReceipt(check sdk.AnteDecorator) sdk.AnteDecorator {
	return inboundIssuer.Decorate(check, isControllerAdmissionMsg)
}

// WithVMAdmissionReceipt wraps the VM admission check with its private issuer.
// It does not grant issuance authority to message-server verifiers.
func WithVMAdmissionReceipt(check sdk.AnteDecorator) sdk.AnteDecorator {
	return controllerIssuer.Decorate(check, isControllerAdmissionMsg)
}

// RequireControllerAdmission must be the first operation of a public message
// server method for a ControllerAdmissionMsg. Both receipt types must belong to
// this exact occurrence in the current sealed approval and active dispatch.
// A failed requirement consumes neither receipt; success consumes them together.
func RequireControllerAdmission(ctx sdk.Context, msg ControllerAdmissionMsg) error {
	if !approval.Require(ctx, msg, inboundVerifier, controllerVerifier) {
		return ErrControllerAdmissionRequired
	}
	return nil
}
