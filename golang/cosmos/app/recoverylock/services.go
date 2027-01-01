package recoverylock

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
	gogogrpc "github.com/cosmos/gogoproto/grpc"
	"google.golang.org/grpc"

	swingsettypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

// MsgServices installs execution checks on recovery message servers.
type MsgServices struct {
	Inner gogogrpc.Server
	L     *Lock
}

func (r MsgServices) RegisterService(desc *grpc.ServiceDesc, server any) {
	switch desc.ServiceName {
	case "agoric.swingset.Msg":
		server = swingsetServer{MsgServer: server.(swingsettypes.MsgServer), lock: r.L}
	case "cosmos.bank.v1beta1.Msg":
		server = bankServer{MsgServer: server.(banktypes.MsgServer), lock: r.L}
	case "cosmos.distribution.v1beta1.Msg":
		server = distributionServer{MsgServer: server.(distrtypes.MsgServer), lock: r.L}
	case "cosmos.staking.v1beta1.Msg":
		server = stakingServer{MsgServer: server.(stakingtypes.MsgServer), lock: r.L}
	}
	r.Inner.RegisterService(desc, server)
}

func (l *Lock) checkExecution(ctx context.Context, msg sdk.Msg) (bool, error) {
	sctx := sdk.UnwrapSDKContext(ctx)
	policy := l.activeConfig(sctx)
	if policy == nil {
		return false, nil
	}
	listed, err := l.checkMsg(sctx, policy, msg, false)
	if err != nil || !listed {
		return false, err
	}
	if paid, _ := ctx.Value(paidRecoveryKey{}).(bool); !paid {
		return false, locked("listed account requires a signed recovery transaction")
	}
	return true, nil
}

type bankServer struct {
	banktypes.MsgServer
	lock *Lock
}

func (s bankServer) Send(ctx context.Context, msg *banktypes.MsgSend) (*banktypes.MsgSendResponse, error) {
	listed, err := s.lock.checkExecution(ctx, msg)
	if err != nil {
		return nil, err
	}
	if listed {
		ctx = sdk.UnwrapSDKContext(ctx).WithValue(bankRecoveryKey{}, true)
	}
	return s.MsgServer.Send(ctx, msg)
}

func (s bankServer) MultiSend(ctx context.Context, msg *banktypes.MsgMultiSend) (*banktypes.MsgMultiSendResponse, error) {
	listed, err := s.lock.checkExecution(ctx, msg)
	if err != nil {
		return nil, err
	}
	if listed {
		ctx = sdk.UnwrapSDKContext(ctx).WithValue(bankRecoveryKey{}, true)
	}
	return s.MsgServer.MultiSend(ctx, msg)
}

type distributionServer struct {
	distrtypes.MsgServer
	lock *Lock
}

func (s distributionServer) WithdrawDelegatorReward(ctx context.Context, msg *distrtypes.MsgWithdrawDelegatorReward) (*distrtypes.MsgWithdrawDelegatorRewardResponse, error) {
	if _, err := s.lock.checkExecution(ctx, msg); err != nil {
		return nil, err
	}
	return s.MsgServer.WithdrawDelegatorReward(ctx, msg)
}

func (s distributionServer) SetWithdrawAddress(ctx context.Context, msg *distrtypes.MsgSetWithdrawAddress) (*distrtypes.MsgSetWithdrawAddressResponse, error) {
	if _, err := s.lock.checkExecution(ctx, msg); err != nil {
		return nil, err
	}
	return s.MsgServer.SetWithdrawAddress(ctx, msg)
}

type stakingServer struct {
	stakingtypes.MsgServer
	lock *Lock
}

func (s stakingServer) Undelegate(ctx context.Context, msg *stakingtypes.MsgUndelegate) (*stakingtypes.MsgUndelegateResponse, error) {
	if _, err := s.lock.checkExecution(ctx, msg); err != nil {
		return nil, err
	}
	return s.MsgServer.Undelegate(ctx, msg)
}

type swingsetServer struct {
	swingsettypes.MsgServer
	lock *Lock
}

func (s swingsetServer) SendChunk(ctx context.Context, msg *swingsettypes.MsgSendChunk) (*swingsettypes.MsgSendChunkResponse, error) {
	if _, err := s.lock.checkExecution(ctx, msg); err != nil {
		return nil, err
	}
	return s.MsgServer.SendChunk(ctx, msg)
}
