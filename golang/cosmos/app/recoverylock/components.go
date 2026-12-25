package recoverylock

import (
	"context"

	"cosmossdk.io/math"
	"github.com/cosmos/cosmos-sdk/baseapp"
	sdk "github.com/cosmos/cosmos-sdk/types"
	txtypes "github.com/cosmos/cosmos-sdk/types/tx"
	"github.com/cosmos/cosmos-sdk/x/auth/ante"
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
)

type paidRecoveryKey struct{}
type bankRecoveryKey struct{}

// SendRestriction guards bank debits, including vbank grabs and module funding.
func (l *Lock) SendRestriction(ctx context.Context, from, to sdk.AccAddress, _ sdk.Coins) (sdk.AccAddress, error) {
	policy := l.activeConfig(sdk.UnwrapSDKContext(ctx))
	if policy == nil || !policy.isListed(from) {
		return to, nil
	}
	if allowed, _ := ctx.Value(bankRecoveryKey{}).(bool); allowed && policy.isRecovery(to) {
		return to, nil
	}
	return nil, locked("listed bank debit requires a signed recovery send")
}

// StakingBank guards debits through the bank's staking API.
type StakingBank struct {
	stakingtypes.BankKeeper
	L *Lock
}

func (b StakingBank) DelegateCoinsFromAccountToModule(ctx context.Context, from sdk.AccAddress, module string, coins sdk.Coins) error {
	if policy := b.L.activeConfig(sdk.UnwrapSDKContext(ctx)); policy != nil && policy.isListed(from) {
		return locked("delegation from a listed account is restricted")
	}
	return b.BankKeeper.DelegateCoinsFromAccountToModule(ctx, from, module, coins)
}

// VestingStaking guards transfers of delegation and unbonding positions.
type VestingStaking struct {
	vestingtypes.StakingKeeper
	L *Lock
}

func (s VestingStaking) TransferDelegation(ctx context.Context, from, to sdk.AccAddress, validator sdk.ValAddress, shares math.LegacyDec) (math.LegacyDec, error) {
	if policy := s.L.activeConfig(sdk.UnwrapSDKContext(ctx)); policy != nil && policy.isListed(from) {
		return math.LegacyZeroDec(), locked("delegation transfer from a listed account is restricted")
	}
	return s.StakingKeeper.TransferDelegation(ctx, from, to, validator, shares)
}

func (s VestingStaking) TransferUnbonding(ctx context.Context, from, to sdk.AccAddress, validator sdk.ValAddress, amount math.Int) (math.Int, error) {
	if policy := s.L.activeConfig(sdk.UnwrapSDKContext(ctx)); policy != nil && policy.isListed(from) {
		return math.ZeroInt(), locked("unbonding transfer from a listed account is restricted")
	}
	return s.StakingKeeper.TransferUnbonding(ctx, from, to, validator, amount)
}

// Router guards messages dispatched outside the top-level transaction router.
type Router struct {
	Inner baseapp.MessageRouter
	L     *Lock
}

func (r Router) Handler(msg sdk.Msg) baseapp.MsgServiceHandler {
	return r.wrap(r.Inner.Handler(msg))
}

func (r Router) HandlerByTypeURL(url string) baseapp.MsgServiceHandler {
	return r.wrap(r.Inner.HandlerByTypeURL(url))
}

func (r Router) wrap(handler baseapp.MsgServiceHandler) baseapp.MsgServiceHandler {
	if handler == nil {
		return nil
	}
	return func(ctx sdk.Context, msg sdk.Msg) (*sdk.Result, error) {
		if policy := r.L.activeConfig(ctx); policy != nil {
			if err := r.L.checkNested(ctx, policy, msg); err != nil {
				return nil, err
			}
		}
		return handler(ctx, msg)
	}
}

// Decorator validates the lock before SwingSet admission or fee deduction.
type Decorator struct{ L *Lock }

func (d Decorator) AnteHandle(ctx sdk.Context, tx sdk.Tx, simulate bool, next sdk.AnteHandler) (sdk.Context, error) {
	l := d.L
	policy := l.activeConfig(ctx)
	if policy == nil {
		return next(ctx, tx, simulate)
	}
	msgs := tx.GetMsgs()
	if len(msgs) == 0 {
		return next(ctx, tx, simulate)
	}
	involved := false
	for _, msg := range msgs {
		listed, err := l.checkMsg(ctx, policy, msg, false)
		if err != nil {
			return ctx, err
		}
		if _, ok := msg.(*distrtypes.MsgSetWithdrawAddress); ok && listed && len(msgs) != 1 {
			return ctx, locked("setting the withdraw address requires a standalone transaction")
		}
		if exec, ok := msg.(*authz.MsgExec); ok {
			if err := l.checkNested(ctx, policy, exec); err != nil {
				return ctx, err
			}
		}
		involved = involved || listed
	}
	feeTx, ok := tx.(sdk.FeeTx)
	if !ok {
		if involved {
			return ctx, locked("recovery transaction requires a fee payer")
		}
		return next(ctx, tx, simulate)
	}
	if policy.isListed(feeTx.FeePayer()) {
		return ctx, locked("a listed account cannot pay transaction fees")
	}
	if !involved {
		return next(ctx, tx, simulate)
	}
	protoTx, ok := tx.(interface{ GetProtoTx() *txtypes.Tx })
	if !ok {
		return ctx, locked("recovery transaction requires a signed explicit fee payer")
	}
	fee := protoTx.GetProtoTx().GetAuthInfo().GetFee()
	if fee.GetPayer() == "" || !policy.isFeePayer(feeTx.FeePayer()) || fee.GetGranter() != "" {
		return ctx, locked("recovery fees require a configured payer and no fee grant")
	}
	if amount := feeTx.GetFee(); len(amount) == 0 || !amount.IsValid() {
		return ctx, locked("recovery fees require positive, valid coins")
	}
	// The SDK requires and verifies the explicit fee payer's signature.
	checked, err := next(ctx, tx, simulate)
	if err != nil {
		return checked, err
	}
	return checked.WithValue(paidRecoveryKey{}, true), nil
}

// FeeGrants restricts spending fee allowances belonging to listed accounts.
type FeeGrants struct {
	ante.FeegrantKeeper
	L *Lock
}

func (g FeeGrants) UseGrantedFees(ctx context.Context, granter, grantee sdk.AccAddress, fee sdk.Coins, msgs []sdk.Msg) error {
	if policy := g.L.activeConfig(sdk.UnwrapSDKContext(ctx)); policy != nil && policy.isListed(granter) {
		return locked("fee grants from listed accounts are restricted")
	}
	return g.FeegrantKeeper.UseGrantedFees(ctx, granter, grantee, fee, msgs)
}

var _ stakingtypes.BankKeeper = StakingBank{}
var _ vestingtypes.StakingKeeper = VestingStaking{}
