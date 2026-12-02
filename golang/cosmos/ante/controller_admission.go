package ante

import (
	"github.com/cosmos/cosmos-sdk/baseapp/approval"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// BindControllerAdmission establishes a fresh approval for this loop's ante
// chain. Parent and child approvals are independent, while their inbound
// decorators reserve against the same outer transaction budget. A standalone
// loop should propagate its outer context when invoking nested loops.
func BindControllerAdmission(next sdk.AnteHandler) sdk.AnteHandler {
	bound := approval.DecorateAnteHandler(next)
	return func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
		if _, ok := ctx.Value(inboundBudgetKey{}).(*inboundBudget); !ok {
			ctx = ctx.WithValue(inboundBudgetKey{}, &inboundBudget{})
		}
		return bound(ctx, tx, simulate)
	}
}
