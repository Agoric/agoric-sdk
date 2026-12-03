package keeper_test

import (
	"errors"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	baseapptestutil "github.com/cosmos/cosmos-sdk/baseapp/testutil"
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
	k.SetParams(env.app.NewContext(true), hosttypes.NewParams(true, []string{"*"}))
	k.SetInterchainAccountAddress(env.app.NewContext(true), "connection-0", "icacontroller-test", submitAddr.String())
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

func TestAccountLoopsKeepAdmissionAndMessageEffectsAtomic(t *testing.T) {
	for _, loop := range []string{"ICA", "LCA"} {
		for _, stage := range []string{"success", "ante-error", "message-error"} {
			t.Run(loop+"/"+stage, func(t *testing.T) {
				failure := errors.New("batch failed")
				anteCalls := 0
				env, execute := setupAccountLoop(t, loop, func(env *testMsgServerEnv) sdk.AnteHandler {
					checks := sdk.ChainAnteDecorators(env.admission.sharedChecks...)
					return func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
						anteCalls++
						v2, err := tx.GetMsgsV2()
						require.NoError(t, err)
						require.Len(t, v2, 2)
						params := env.keeper.GetParams(ctx)
						params.BundleUncompressedSizeLimitBytes--
						env.keeper.SetParams(ctx, params)
						ctx.EventManager().EmitEvent(sdk.NewEvent("account-admission"))
						if stage == "ante-error" {
							return ctx, failure
						}
						return checks(ctx, tx, simulate)
					}
				})
				env.admission.priority = true
				env.storage.EXPECT().HasEntry(gomock.Any(), gomock.Any()).Return(true).AnyTimes()
				dispatched := 0
				var marker uint64
				if stage != "ante-error" {
					env.storage.EXPECT().PushQueueItem(gomock.Any(), "highPriorityQueue", gomock.Any()).DoAndReturn(func(ctx sdk.Context, _ string, _ string) error {
						dispatched++
						if dispatched == 1 {
							var err error
							marker, err = env.keeper.AddPendingBundleInstall(ctx, &types.MsgInstallBundle{Submitter: submitAddr})
							require.NoError(t, err)
						}
						ctx.EventManager().EmitEvent(sdk.NewEvent("account-message"))
						if stage == "message-error" && dispatched == 2 {
							return failure
						}
						return nil
					}).Times(2)
				}
				before := len(env.ctx.EventManager().Events())
				err := execute(env.ctx, []sdk.Msg{types.NewMsgWalletSpendAction(submitAddr, "{}"), types.NewMsgWalletSpendAction(submitAddr, "{}")})
				if stage == "success" {
					require.NoError(t, err)
					require.Equal(t, types.DefaultBundleUncompressedSizeLimitBytes-1, env.keeper.GetParams(env.ctx).BundleUncompressedSizeLimitBytes)
					require.NotNil(t, env.keeper.GetPendingBundleInstall(env.ctx, marker))
					require.Greater(t, len(env.ctx.EventManager().Events()), before)
				} else {
					require.ErrorIs(t, err, failure)
					require.Equal(t, types.DefaultBundleUncompressedSizeLimitBytes, env.keeper.GetParams(env.ctx).BundleUncompressedSizeLimitBytes)
					if marker != 0 {
						require.Nil(t, env.keeper.GetPendingBundleInstall(env.ctx, marker))
					}
					require.Len(t, env.ctx.EventManager().Events(), before)
				}
				require.Equal(t, 1, anteCalls)
			})
		}
	}
}

func TestAccountLoopsAuthenticateBeforeAdmissionAndRequireBothTypes(t *testing.T) {
	for _, loop := range []string{"ICA", "LCA"} {
		for _, missing := range []string{"authentication", "inbound", "controller"} {
			t.Run(loop+"/"+missing, func(t *testing.T) {
				calls := 0
				env, execute := setupAccountLoop(t, loop, func(env *testMsgServerEnv) sdk.AnteHandler {
					var checks []sdk.AnteDecorator
					if missing != "inbound" {
						checks = append(checks, env.admission.sharedChecks[0])
					}
					if missing != "controller" {
						checks = append(checks, env.admission.sharedChecks[1])
					}
					return func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
						calls++
						return sdk.ChainAnteDecorators(checks...)(ctx, tx, simulate)
					}
				})
				signer := submitAddr
				if missing == "authentication" {
					signer = sdk.AccAddress([]byte("not-the-owner"))
				}
				err := execute(env.ctx, []sdk.Msg{types.NewMsgInstallBundle("{}", signer)})
				if missing == "authentication" {
					require.ErrorContains(t, err, "signer")
					require.Zero(t, calls)
					require.Zero(t, env.admission.charges)
				} else {
					require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
					require.Equal(t, 1, calls)
				}
			})
		}
	}
}

func TestAccountLoopsShareOuterInboundLimit(t *testing.T) {
	for _, loop := range []string{"ICA", "LCA"} {
		for _, variant := range []string{"sibling-batches", "parent-first", "parent-last"} {
			t.Run(loop+"/"+variant, func(t *testing.T) {
				env, execute := setupAccountLoop(t, loop, nil)
				pending := &types.MsgInstallBundle{Submitter: submitAddr, ChunkedArtifact: makeChunkedArtifact(t, 1)}
				calls := 0
				baseapptestutil.RegisterCounterServer(env.app.MsgServiceRouter(), admissionCounter{dispatch: func(ctx sdk.Context) error {
					calls++
					if variant == "sibling-batches" {
						require.NoError(t, execute(ctx, []sdk.Msg{pending}))
					}
					require.ErrorIs(t, execute(ctx, []sdk.Msg{types.NewMsgInstallBundle("{}", submitAddr)}), ante.ErrInboundQueueFull)
					return nil
				}})
				msgs := []sdk.Msg{&baseapptestutil.MsgCounter{Signer: submitAddr.String()}}
				if variant != "sibling-batches" {
					msgs = append(msgs, pending)
					if variant == "parent-first" {
						msgs[0], msgs[1] = msgs[1], msgs[0]
					}
				}
				_, err := env.execute(t, msgs...)
				require.NoError(t, err)
				require.Equal(t, 1, calls)
				require.Equal(t, 1, env.admission.charges)
				require.NotNil(t, env.keeper.GetPendingBundleInstall(env.ctx, 1), "the admitted parent or first child batch must commit")
			})
		}
	}
}

func TestAccountLoopsPreserveSimulationAdmissionTolerance(t *testing.T) {
	for _, loop := range []string{"ICA", "LCA"} {
		t.Run(loop, func(t *testing.T) {
			env, execute := setupAccountLoop(t, loop, nil)
			env.admission.err = errors.New("admission refused")
			env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).Return(nil)
			baseapptestutil.RegisterCounterServer(env.app.MsgServiceRouter(), admissionCounter{dispatch: func(ctx sdk.Context) error {
				return execute(ctx, []sdk.Msg{types.NewMsgInstallBundle("{}", submitAddr)})
			}})
			builder := env.txConfig.NewTxBuilder()
			require.NoError(t, builder.SetMsgs(&baseapptestutil.MsgCounter{Signer: submitAddr.String()}))
			bz, err := env.txConfig.TxEncoder()(builder.GetTx())
			require.NoError(t, err)
			_, _, err = env.app.Simulate(bz)
			require.NoError(t, err)
			require.Equal(t, 1, env.admission.charges)
		})
	}
}
