package keeper_test

import (
	"testing"

	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/gogoproto/proto"
	hostkeeper "github.com/cosmos/ibc-go/v10/modules/apps/27-interchain-accounts/host/keeper"
	hosttypes "github.com/cosmos/ibc-go/v10/modules/apps/27-interchain-accounts/host/types"
	icatypes "github.com/cosmos/ibc-go/v10/modules/apps/27-interchain-accounts/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"

	"github.com/Agoric/agoric-sdk/golang/cosmos/ante"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
	lcakeeper "github.com/Agoric/agoric-sdk/golang/cosmos/x/vlocalchain/keeper"
)

type accountLoop func(sdk.Context, []sdk.Msg) error

func setupAccountLoop(t *testing.T, loop string, configure func(*testMsgServerEnv) sdk.AnteHandler) (*testMsgServerEnv, accountLoop) {
	t.Helper()
	key := storetypes.NewKVStoreKey("ica-admission-loop")
	env := setupMsgServerTest(t, false, key)
	inbound := ante.NewInboundDecorator(env.admission)
	admission := ante.NewAdmissionDecorator(env.admission)
	env.admission.sharedChecks = []sdk.AnteDecorator{inbound, admission}
	handler := sdk.ChainAnteDecorators(inbound, admission)
	if configure != nil {
		handler = configure(env)
	}
	accounts := admissionAccounts{}
	if loop == "LCA" {
		k := lcakeeper.NewKeeper(env.encCfg.Codec, nil, env.app.MsgServiceRouter(), nil, accounts).WithAnteHandler(handler)
		return env, func(ctx sdk.Context, msgs []sdk.Msg) error {
			_, err := k.ExecuteTx(ctx, submitAddr.String(), msgs)
			return err
		}
	}
	k := hostkeeper.NewKeeper(env.encCfg.Codec, runtime.NewKVStoreService(key), nil,
		admissionICS4{}, admissionICAChannel{}, accounts, env.app.MsgServiceRouter(), nil, submitAddr.String()).WithAnteHandler(handler)
	k.SetParams(env.ctx, hosttypes.NewParams(true, []string{"*"}))
	k.SetInterchainAccountAddress(env.ctx, "connection-0", "icacontroller-test", submitAddr.String())
	return env, func(ctx sdk.Context, msgs []sdk.Msg) error {
		bz, err := icatypes.SerializeCosmosTx(env.encCfg.Codec, msgs, icatypes.EncodingProtobuf)
		if err != nil {
			return err
		}
		data := icatypes.InterchainAccountPacketData{Type: icatypes.EXECUTE_TX, Data: bz}
		_, err = k.OnRecvPacket(ctx, channeltypes.Packet{
			SourcePort: "icacontroller-test", DestinationPort: icatypes.HostPortID,
			DestinationChannel: "channel-0", Data: data.GetBytes(),
		})
		return err
	}
}

func TestAccountLoopsObtainBothAdmissionReceipts(t *testing.T) {
	for _, loop := range []string{"ICA", "LCA"} {
		t.Run(loop, func(t *testing.T) {
			env, execute := setupAccountLoop(t, loop, nil)
			env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).Return(nil)
			msg := types.NewMsgInstallBundle("{}", submitAddr)
			require.NoError(t, execute(env.ctx, []proto.Message{msg}))
			require.Equal(t, 1, env.admission.charges)
		})
	}
}
