package ante

import (
	"sync"

	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

type admissionCheck uint8

const (
	inboundChecked admissionCheck = 1 << iota
	controllerChecked
	allAdmissionChecks = inboundChecked | controllerChecked
)

type admissionReceiptsKey struct{}

type admissionReceipts struct {
	mu     sync.Mutex
	msgs   []sdk.Msg
	checks []admissionCheck
	used   []bool
	sealed bool
}

// BindControllerAdmission gives each ante invocation fresh receipts. Decorators
// record their own checks, but no receipt is usable until the entire wrapped
// ante chain succeeds. Failure contexts and prior CheckTx/simulation runs cannot
// authorize execution. The wrapper does not perform or waive either check.
func BindControllerAdmission(next sdk.AnteHandler) sdk.AnteHandler {
	return func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
		if _, ok := ctx.Value(inboundBudgetKey{}).(*inboundBudget); !ok {
			ctx = ctx.WithValue(inboundBudgetKey{}, &inboundBudget{})
		}
		msgs := append([]sdk.Msg(nil), tx.GetMsgs()...)
		receipts := &admissionReceipts{
			msgs: msgs, checks: make([]admissionCheck, len(msgs)), used: make([]bool, len(msgs)),
		}
		ctx = ctx.WithValue(admissionReceiptsKey{}, receipts)
		ctx = vm.WithControllerAdmission(ctx, receipts.consume)
		newCtx, err := next(ctx, tx, simulate)
		if err == nil {
			receipts.mu.Lock()
			receipts.sealed = true
			receipts.mu.Unlock()
		}
		return newCtx, err
	}
}

func recordAdmissionCheck(ctx sdk.Context, msgs []sdk.Msg, check admissionCheck) {
	receipts, ok := ctx.Value(admissionReceiptsKey{}).(*admissionReceipts)
	if !ok {
		return
	}
	receipts.mu.Lock()
	defer receipts.mu.Unlock()
	if receipts.sealed {
		return
	}
	for i, msg := range msgs {
		if _, ok := msg.(vm.ControllerAdmissionMsg); ok && i < len(receipts.msgs) && receipts.msgs[i] == msg {
			receipts.checks[i] |= check
		}
	}
}

func (r *admissionReceipts) consume(msg vm.ControllerAdmissionMsg, index int) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.sealed || index < 0 || index >= len(r.msgs) || r.msgs[index] != msg ||
		r.checks[index] != allAdmissionChecks || r.used[index] {
		return false
	}
	r.used[index] = true
	return true
}
