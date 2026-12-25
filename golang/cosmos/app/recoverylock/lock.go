// Package recoverylock enforces the recovery policy from the activation height
// until the expiry block time.
package recoverylock

import (
	"bytes"
	"fmt"
	"sync"
	"time"

	"cosmossdk.io/core/address"
	corestore "cosmossdk.io/core/store"
	errorsmod "cosmossdk.io/errors"
	"cosmossdk.io/log"
	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"

	swingsettypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

var ErrLocked = errorsmod.Register("recoverylock", 1, "recovery lock")

type Lock struct {
	store      corestore.KVStoreService
	modules    map[string]bool
	policies   sync.Map
	cfg        *config
	chainID    string
	cdc        codec.Codec
	addr       address.Codec
	distr      WithdrawAddrKeeper
	bundles    BundleReader
	lastHeight func() int64
	lastTime   func() time.Time
}

func New(chainID string, modules map[string]bool, logger log.Logger, cdc codec.Codec, addr address.Codec, distr WithdrawAddrKeeper, bundles BundleReader, lastHeight func() int64, lastTime func() time.Time, store corestore.KVStoreService) *Lock {
	return &Lock{
		store: store, modules: modules,
		cfg: mustConfig(chainID, modules, logger), chainID: chainID,
		cdc: cdc, addr: addr, distr: distr, bundles: bundles, lastHeight: lastHeight, lastTime: lastTime,
	}
}

func (l *Lock) legacyActive(ctx sdk.Context) bool {
	if l == nil || l.cfg == nil {
		return false
	}
	height := ctx.BlockHeight()
	if ctx.IsCheckTx() || ctx.IsReCheckTx() {
		if height == 0 && l.lastHeight != nil {
			height = l.lastHeight()
		}
		height++
	}
	return height >= l.cfg.height &&
		(ctx.BlockTime().IsZero() || ctx.BlockTime().Unix() < l.cfg.expiry)
}

func (l *Lock) checkRule(ctx sdk.Context, policy *config, msg sdk.Msg, signer []byte) error {
	switch m := msg.(type) {
	case *authz.MsgRevoke:
		// The SDK requires the granter's signature and uses the granter in the grant key.
		return nil
	case *banktypes.MsgSend:
		return l.checkDestination(policy, m.ToAddress)
	case *banktypes.MsgMultiSend:
		for _, output := range m.Outputs {
			if err := l.checkDestination(policy, output.Address); err != nil {
				return err
			}
		}
		return nil
	case *stakingtypes.MsgUndelegate, *distrtypes.MsgWithdrawDelegatorReward:
		withdraw, err := l.distr.GetDelegatorWithdrawAddr(ctx, signer)
		if err != nil {
			return err
		}
		if !bytes.Equal(withdraw, signer) && !policy.isRecovery(withdraw) {
			return locked("set a recovery withdraw address before undelegating or withdrawing rewards")
		}
		return nil
	case *distrtypes.MsgSetWithdrawAddress:
		withdraw, err := l.addr.StringToBytes(m.WithdrawAddress)
		if err != nil {
			return err
		}
		if !bytes.Equal(withdraw, signer) && !policy.isRecovery(withdraw) {
			return locked("withdraw address must be the wallet or the recovery address")
		}
		return nil
	default:
		return locked("message %s is restricted", sdk.MsgTypeURL(msg))
	}
}

func (l *Lock) checkDestination(policy *config, s string) error {
	to, err := l.addr.StringToBytes(s)
	if err != nil {
		return err
	}
	if !policy.isRecovery(to) {
		return locked("bank sends must use the recovery address")
	}
	return nil
}

func (l *Lock) checkMsg(ctx sdk.Context, policy *config, msg sdk.Msg, internal bool) (bool, error) {
	if clawback, ok := msg.(*vestingtypes.MsgClawback); ok {
		target, err := l.addr.StringToBytes(clawback.Address)
		if err == nil && policy.isListed(target) {
			return false, locked("clawback of a listed account is restricted")
		}
	}
	signers, _, err := l.cdc.GetMsgV1Signers(msg)
	if err != nil {
		return false, errorsmod.Wrap(sdkerrors.ErrInvalidRequest, err.Error())
	}
	for _, signer := range signers {
		if policy.isListed(signer) {
			if internal {
				return true, locked("listed accounts require a signed recovery transaction")
			}
			return true, l.checkRule(ctx, policy, msg, signer)
		}
	}
	if chunk, ok := msg.(*swingsettypes.MsgSendChunk); ok {
		return false, l.checkBundle(ctx, policy, chunk)
	}
	return false, nil
}

func (l *Lock) checkNested(ctx sdk.Context, policy *config, msg sdk.Msg) error {
	pending := []sdk.Msg{msg}
	for len(pending) > 0 {
		last := len(pending) - 1
		m := pending[last]
		pending = pending[:last]
		if _, err := l.checkMsg(ctx, policy, m, true); err != nil {
			return err
		}
		if exec, ok := m.(*authz.MsgExec); ok {
			inner, err := exec.GetMessages()
			if err != nil {
				return err
			}
			for i := len(inner) - 1; i >= 0; i-- {
				pending = append(pending, inner[i])
			}
		}
	}
	return nil
}

func locked(format string, args ...any) error {
	return errorsmod.Wrap(ErrLocked, fmt.Sprintf(format, args...))
}
