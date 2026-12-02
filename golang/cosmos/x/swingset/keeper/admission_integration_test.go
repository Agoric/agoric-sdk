package keeper_test

import (
	"context"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"testing"
	"time"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	sdkmath "cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	abci "github.com/cometbft/cometbft/abci/types"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/baseapp/approval"
	baseapptestutil "github.com/cosmos/cosmos-sdk/baseapp/testutil"
	codecaddress "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	authzkeeper "github.com/cosmos/cosmos-sdk/x/authz/keeper"
	gov "github.com/cosmos/cosmos-sdk/x/gov"
	govkeeper "github.com/cosmos/cosmos-sdk/x/gov/keeper"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
	"github.com/cosmos/gogoproto/proto"
	hostkeeper "github.com/cosmos/ibc-go/v10/modules/apps/27-interchain-accounts/host/keeper"
	hosttypes "github.com/cosmos/ibc-go/v10/modules/apps/27-interchain-accounts/host/types"
	icatypes "github.com/cosmos/ibc-go/v10/modules/apps/27-interchain-accounts/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	porttypes "github.com/cosmos/ibc-go/v10/modules/core/05-port/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"

	"github.com/Agoric/agoric-sdk/golang/cosmos/ante"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
	lcakeeper "github.com/Agoric/agoric-sdk/golang/cosmos/x/vlocalchain/keeper"
)

func TestParticipatingNestedLoopRequiresBothReceipts(t *testing.T) {
	for _, variant := range []string{"complete", "missing-inbound", "missing-controller", "no-fresh-ante", "no-dispatch-scope"} {
		t.Run(variant, func(t *testing.T) {
			env := setupMsgServerTest(t, false)
			childKeeper := &admissionKeeper{queueAllowed: 100, omitInbound: variant == "missing-inbound", omitController: variant == "missing-controller"}
			if variant == "complete" {
				env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).Return(nil)
			}
			calls := 0
			baseapptestutil.RegisterCounterServer(env.app.MsgServiceRouter(), admissionCounter{dispatch: func(ctx sdk.Context) error {
				calls++
				msg := types.NewMsgInstallBundle("{}", submitAddr)
				builder := env.txConfig.NewTxBuilder()
				require.NoError(t, builder.SetMsgs(msg))
				childCtx := ctx
				var err error
				if variant != "no-fresh-ante" {
					childCtx, err = childKeeper.handler()(ctx, builder.GetTx(), false)
					require.NoError(t, err)
				}
				handler := env.app.MsgServiceRouter().Handler(msg)
				if variant == "no-dispatch-scope" {
					_, err = handler(childCtx, msg)
				} else {
					_, err = approval.RunMsg(childCtx, msg, 0, handler)
				}
				if variant == "complete" {
					require.NoError(t, err)
				} else {
					require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
				}
				return nil
			}})
			_, err := env.execute(t, &baseapptestutil.MsgCounter{Signer: submitAddr.String()})
			require.NoError(t, err)
			require.Equal(t, 1, calls)
		})
	}
}

func TestParticipatingNestedLoopsShareInboundLimit(t *testing.T) {
	for _, variant := range []string{"siblings", "parent-before-child", "parent-after-child", "priority-child"} {
		t.Run(variant, func(t *testing.T) {
			env := setupMsgServerTest(t, false)
			childKeeper := &admissionKeeper{queueAllowed: 100, priority: true}
			var parent sdk.Msg
			if variant != "siblings" {
				parent = types.NewMsgInstallBundle("{}", submitAddr)
			}
			env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).Return(nil).Times(1)
			if variant == "priority-child" {
				env.storage.EXPECT().HasEntry(gomock.Any(), gomock.Any()).Return(true).AnyTimes()
				env.storage.EXPECT().PushQueueItem(gomock.Any(), "highPriorityQueue", gomock.Any()).Return(nil)
			}
			child := childKeeper.handler()
			baseapptestutil.RegisterCounterServer(env.app.MsgServiceRouter(), admissionCounter{dispatch: func(ctx sdk.Context) error {
				runChild := func(msg sdk.Msg) error {
					builder := env.txConfig.NewTxBuilder()
					require.NoError(t, builder.SetMsgs(msg))
					childCtx, err := child(ctx, builder.GetTx(), false)
					if err != nil {
						return err
					}
					_, err = approval.RunMsg(childCtx, msg, 0, env.app.MsgServiceRouter().Handler(msg))
					return err
				}
				if variant == "siblings" {
					require.NoError(t, runChild(types.NewMsgInstallBundle("{}", submitAddr)))
				}
				if variant == "priority-child" {
					require.NoError(t, runChild(types.NewMsgWalletSpendAction(submitAddr, "{}")))
				}
				require.ErrorIs(t, runChild(types.NewMsgInstallBundle("{}", submitAddr)), ante.ErrInboundQueueFull)
				return nil
			}})
			wrapper := &baseapptestutil.MsgCounter{Signer: submitAddr.String()}
			msgs := []sdk.Msg{wrapper}
			if parent != nil {
				msgs = append(msgs, parent)
				if variant == "parent-before-child" {
					msgs[0], msgs[1] = msgs[1], msgs[0]
				}
			}
			_, err := env.execute(t, msgs...)
			require.NoError(t, err)
			expectedChildCharges := 0
			if variant == "siblings" || variant == "priority-child" {
				expectedChildCharges = 1
			}
			require.Equal(t, expectedChildCharges, childKeeper.charges, "a refused inbound must not reach controller admission")
		})
	}
}

func TestAdmissionChecksRequired(t *testing.T) {
	for _, missing := range []string{"binding", "inbound", "controller"} {
		t.Run(missing, func(t *testing.T) {
			env := setupMsgServerTest(t, false)
			env.admission.noBinding = missing == "binding"
			env.admission.omitInbound = missing == "inbound"
			env.admission.omitController = missing == "controller"
			_, err := env.execute(t, types.NewMsgInstallBundle("{}", submitAddr))
			require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
		})
	}
}

func TestAdmissionSimulationAndRepeatedExecution(t *testing.T) {
	env := setupMsgServerTest(t, false)
	msg := types.NewMsgInstallBundle("{}", submitAddr)
	env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).Return(nil).Times(3)
	for range 2 {
		_, err := env.execute(t, msg)
		require.NoError(t, err, "each ante invocation must issue fresh receipts")
	}
	require.Equal(t, 2, env.admission.charges)
	env.admission.err = errors.New("insufficient admission funds")
	_, err := env.execute(t, msg)
	require.ErrorContains(t, err, "controller refused message admission")
	builder := env.txConfig.NewTxBuilder()
	require.NoError(t, builder.SetMsgs(msg))
	bz, err := env.txConfig.TxEncoder()(builder.GetTx())
	require.NoError(t, err)
	_, _, err = env.app.Simulate(bz)
	require.NoError(t, err, "simulation tolerates admission refusal for gas estimation")
	_, err = env.execute(t, msg)
	require.Error(t, err, "simulation must not authorize a later deliver invocation")
}

func TestCheckTxReceiptsCannotAuthorizeDelivery(t *testing.T) {
	env := setupMsgServerTest(t, false)
	msg := types.NewMsgInstallBundle("{}", submitAddr)
	builder := env.txConfig.NewTxBuilder()
	require.NoError(t, builder.SetMsgs(msg))
	bz, err := env.txConfig.TxEncoder()(builder.GetTx())
	require.NoError(t, err)
	for _, checkType := range []abci.CheckTxType{abci.CheckTxType_New, abci.CheckTxType_Recheck} {
		response, err := env.app.CheckTx(&abci.RequestCheckTx{Tx: bz, Type: checkType})
		require.NoError(t, err)
		require.Zero(t, response.Code, response.Log)
	}
	require.Equal(t, 2, env.admission.charges)
	env.admission.noBinding = true
	_, err = env.execute(t, msg)
	require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
}

func TestAdmissionRejectsReentryAndRetainedContexts(t *testing.T) {
	env := setupMsgServerTest(t, false)
	msg := types.NewMsgInstallBundle("{}", submitAddr)
	var retained sdk.Context
	env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).DoAndReturn(
		func(ctx sdk.Context, _ string, _ string) error {
			retained = ctx
			_, err := env.msgServer.InstallBundle(ctx, msg)
			require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired, "reentry must not reuse admission")
			return nil
		},
	)
	_, err := env.execute(t, msg)
	require.NoError(t, err)
	_, err = env.msgServer.InstallBundle(retained, msg)
	require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
}

func TestAdmissionTracksEachMessageOccurrence(t *testing.T) {
	env := setupMsgServerTest(t, false)
	env.admission.priority = true
	env.storage.EXPECT().HasEntry(gomock.Any(), gomock.Any()).Return(true).AnyTimes()
	env.storage.EXPECT().PushQueueItem(gomock.Any(), "highPriorityQueue", gomock.Any()).Return(nil).Times(2)
	msg := types.NewMsgWalletSpendAction(submitAddr, "{}")
	_, err := env.execute(t, msg, msg)
	require.NoError(t, err, "two admitted occurrences of the same pointer need independent receipts")
	require.Equal(t, 2, env.admission.charges)
}

func TestAdmissionVerifierCannotMintExecutionAuthority(t *testing.T) {
	env := setupMsgServerTest(t, false)
	msg := types.NewMsgInstallBundle("{}", submitAddr)
	ctx := env.ctx
	ctx = ctx.WithValue(baseapp.TxMsgIdxContextKey, 0)
	_, err := env.msgServer.InstallBundle(ctx, msg)
	require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
	// The hybrid router invokes the same guarded method, without granting a
	// top-level dispatch scope to an arbitrary router caller.
	hybrid := env.app.MsgServiceRouter().HybridHandlerByMsgName("agoric.swingset.MsgInstallBundle")
	require.NotNil(t, hybrid)
	err = hybrid(ctx, msg, &types.MsgInstallBundleResponse{})
	require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
}

// These entries exercise the actual public message methods, including internal
// wallet provisioning and stored-bundle completion, rather than a stub guard.
func TestAdmittedControllerMessages(t *testing.T) {
	for _, name := range []string{"DeliverInbound", "WalletAction", "WalletSpendAction", "Provision", "InstallBundle", "SendChunk"} {
		t.Run(name, func(t *testing.T) {
			env := setupMsgServerTest(t, false)
			var msg sdk.Msg
			actions := 1
			switch name {
			case "DeliverInbound":
				msg = &types.MsgDeliverInbound{Submitter: submitAddr, Messages: []string{"hello"}, Nums: []uint64{1}}
			case "WalletAction":
				msg = types.NewMsgWalletAction(submitAddr, "{}")
				actions = 2
			case "WalletSpendAction":
				msg = types.NewMsgWalletSpendAction(submitAddr, "{}")
				actions = 2
			case "Provision":
				msg = types.NewMsgProvision("test", submitAddr, []string{types.PowerFlagSmartWallet}, submitAddr)
				env.bank.EXPECT().GetAllBalances(gomock.Any(), submitAddr).Return(sdk.NewCoins(sdk.NewInt64Coin("provisionpass", 1)))
				env.storage.EXPECT().LegacySetStorageAndNotify(gomock.Any(), gomock.Any())
				env.accounts.EXPECT().GetAccount(gomock.Any(), submitAddr).Return(authtypes.NewBaseAccountWithAddress(submitAddr))
			case "InstallBundle":
				msg = types.NewMsgInstallBundle("{}", submitAddr)
			case "SendChunk":
				chunk := []byte("{}")
				hash := sha512.Sum512(chunk)
				digest := hex.EncodeToString(hash[:])
				id, err := env.keeper.AddPendingBundleInstall(env.ctx, &types.MsgInstallBundle{
					Submitter: submitAddr,
					ChunkedArtifact: &types.ChunkedArtifact{SizeBytes: uint64(len(chunk)), Sha512: digest,
						Chunks: []*types.ChunkInfo{{SizeBytes: uint64(len(chunk)), Sha512: digest, State: types.ChunkState_CHUNK_STATE_IN_FLIGHT}}},
				})
				require.NoError(t, err)
				msg = types.NewMsgSendChunk(id, submitAddr, 0, chunk)
			}
			env.storage.EXPECT().HasEntry(gomock.Any(), gomock.Any()).Return(false).AnyTimes()
			var queued []string
			env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).DoAndReturn(
				func(_ sdk.Context, _ string, action string) error { queued = append(queued, action); return nil },
			).Times(actions)
			_, err := env.execute(t, msg)
			require.NoError(t, err)
			require.Len(t, queued, actions)
			if actions == 2 {
				require.Contains(t, queued[0], "PLEASE_PROVISION")
			}
			if name == "SendChunk" {
				require.Contains(t, queued[0], "INSTALL_BUNDLE")
				require.Nil(t, env.keeper.GetPendingBundleInstall(env.ctx, msg.(*types.MsgSendChunk).ChunkedArtifactId))
			}
		})
	}
}

type admissionCounter struct{ dispatch func(sdk.Context) error }

func (c admissionCounter) IncrementCounter(ctx context.Context, _ *baseapptestutil.MsgCounter) (*baseapptestutil.MsgCreateCounterResponse, error) {
	if err := c.dispatch(sdk.UnwrapSDKContext(ctx)); err != nil {
		return nil, err
	}
	return &baseapptestutil.MsgCreateCounterResponse{}, nil
}

type admissionCounter2 struct{ dispatch func() }

func (c admissionCounter2) IncrementCounter(context.Context, *baseapptestutil.MsgCounter2) (*baseapptestutil.MsgCreateCounterResponse, error) {
	c.dispatch()
	return &baseapptestutil.MsgCreateCounterResponse{}, nil
}

// Embed unused methods so an unexpected dependency call fails the test. These
// loops need only the address codec (and ICA's module address at construction).
type admissionAccounts struct{ authz.AccountKeeper }

func (admissionAccounts) AddressCodec() address.Codec {
	return codecaddress.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
}
func (admissionAccounts) HasAccount(context.Context, sdk.AccAddress) bool { return true }
func (admissionAccounts) GetModuleAddress(string) sdk.AccAddress          { return submitAddr }
func (admissionAccounts) GetModuleAccount(context.Context, string) sdk.ModuleAccountI {
	panic("unexpected module account lookup")
}
func (admissionAccounts) NewAccount(context.Context, sdk.AccountI) sdk.AccountI {
	panic("unexpected account creation")
}
func (admissionAccounts) SetModuleAccount(context.Context, sdk.ModuleAccountI) {
	panic("unexpected module account mutation")
}

type admissionGovStaking struct{ govtypes.StakingKeeper }

func (admissionGovStaking) IterateBondedValidatorsByPower(context.Context, func(int64, stakingtypes.ValidatorI) bool) error {
	return nil
}
func (admissionGovStaking) TotalBondedTokens(context.Context) (sdkmath.Int, error) {
	return sdkmath.NewInt(1), nil
}

func TestGovernanceExecutionRequiresAdmission(t *testing.T) {
	key := storetypes.NewKVStoreKey("gov-admission-test")
	env := setupMsgServerTest(t, false, key)
	govv1.RegisterInterfaces(env.encCfg.InterfaceRegistry)
	k := govkeeper.NewKeeper(env.encCfg.Codec, runtime.NewKVStoreService(key), admissionAccounts{}, nil,
		admissionGovStaking{}, nil, env.app.MsgServiceRouter(), govtypes.DefaultConfig(), submitAddr.String(),
		govkeeper.WithCustomCalculateVoteResultsAndVotingPowerFn(func(context.Context, govkeeper.Keeper, govv1.Proposal, map[string]govv1.ValidatorGovInfo) (sdkmath.LegacyDec, map[govv1.VoteOption]sdkmath.LegacyDec, error) {
			return sdkmath.LegacyOneDec(), map[govv1.VoteOption]sdkmath.LegacyDec{
				govv1.OptionYes: sdkmath.LegacyOneDec(), govv1.OptionNo: sdkmath.LegacyZeroDec(),
				govv1.OptionAbstain: sdkmath.LegacyZeroDec(), govv1.OptionNoWithVeto: sdkmath.LegacyZeroDec(),
			}, nil
		}),
	)
	ctx := env.ctx.WithBlockTime(time.Unix(100, 0))
	require.NoError(t, k.Params.Set(ctx, govv1.DefaultParams()))
	proposal, err := govv1.NewProposal([]sdk.Msg{types.NewMsgInstallBundle("{}", submitAddr)}, 1,
		ctx.BlockTime(), ctx.BlockTime(), "", "test", "admission boundary", submitAddr, false)
	require.NoError(t, err)
	proposal.Status = govv1.StatusVotingPeriod
	end := ctx.BlockTime()
	proposal.VotingEndTime = &end
	require.NoError(t, k.SetProposal(ctx, proposal))
	require.NoError(t, k.ActiveProposalsQueue.Set(ctx, collections.Join(end, proposal.Id), proposal.Id))
	require.NoError(t, gov.EndBlocker(ctx, k))
	result, err := k.Proposals.Get(ctx, proposal.Id)
	require.NoError(t, err)
	require.Equal(t, govv1.StatusFailed, result.Status)
	require.Contains(t, result.FailedReason, vm.ErrControllerAdmissionRequired.Error())
}

type admissionICAChannel struct{ icatypes.ChannelKeeper }

func (admissionICAChannel) GetChannel(sdk.Context, string, string) (channeltypes.Channel, bool) {
	return channeltypes.Channel{ConnectionHops: []string{"connection-0"}}, true
}

type admissionICS4 struct{ porttypes.ICS4Wrapper }

func (admissionICS4) GetAppVersion(sdk.Context, string, string) (string, bool) {
	return icatypes.NewDefaultMetadataString("connection-0", "connection-0"), true
}

func TestNestedDispatchCannotBorrowAdmission(t *testing.T) {
	for _, loop := range []string{"unknown", "authz", "ICA", "LCA"} {
		for _, order := range []string{"before-sibling", "after-sibling"} {
			t.Run(loop+"/"+order, func(t *testing.T) {
				icaKey := storetypes.NewKVStoreKey("ica-admission-test")
				env := setupMsgServerTest(t, false, icaKey)
				sibling := types.NewMsgWalletSpendAction(submitAddr, "{}")
				env.admission.priority = true
				env.storage.EXPECT().HasEntry(gomock.Any(), gomock.Any()).Return(true).AnyTimes()
				env.storage.EXPECT().PushQueueItem(gomock.Any(), "highPriorityQueue", gomock.Any()).Return(nil).Times(1)
				ak := admissionAccounts{}
				az := authzkeeper.NewKeeper(nil, env.encCfg.Codec, env.app.MsgServiceRouter(), ak)
				lca := lcakeeper.NewKeeper(env.encCfg.Codec, nil, env.app.MsgServiceRouter(), nil, ak)
				ica := hostkeeper.NewKeeper(env.encCfg.Codec, runtime.NewKVStoreService(icaKey), nil,
					admissionICS4{}, admissionICAChannel{}, ak, env.app.MsgServiceRouter(), nil, submitAddr.String())
				ica.SetParams(env.ctx, hosttypes.NewParams(true, []string{"*"}))
				ica.SetInterchainAccountAddress(env.ctx, "connection-0", "icacontroller-test", submitAddr.String())
				attempts := 0
				normalCalls := 0
				baseapptestutil.RegisterCounter2Server(env.app.MsgServiceRouter(), admissionCounter2{dispatch: func() { normalCalls++ }})
				dispatch := func(ctx sdk.Context) error {
					for _, target := range []sdk.Msg{sibling, proto.Clone(sibling), &baseapptestutil.MsgCounter2{Signer: submitAddr.String()}} {
						var err error
						switch loop {
						case "unknown":
							_, err = env.app.MsgServiceRouter().Handler(target)(ctx, target)
						case "authz":
							exec := authz.NewMsgExec(submitAddr, []sdk.Msg{target})
							_, err = az.Exec(ctx, &exec)
						case "LCA":
							_, err = lca.ExecuteTx(ctx, submitAddr.String(), []sdk.Msg{target})
						case "ICA":
							bz, packErr := icatypes.SerializeCosmosTx(env.encCfg.Codec, []proto.Message{target}, icatypes.EncodingProtobuf)
							require.NoError(t, packErr)
							data := icatypes.InterchainAccountPacketData{Type: icatypes.EXECUTE_TX, Data: bz}
							_, err = ica.OnRecvPacket(ctx, channeltypes.Packet{
								SourcePort: "icacontroller-test", DestinationPort: icatypes.HostPortID,
								DestinationChannel: "channel-0", Data: data.GetBytes(),
							})
						}
						if _, protected := target.(vm.ControllerAdmissionMsg); protected {
							require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired, "the nested loop must reach the admission guard")
							attempts++
						} else {
							require.NoError(t, err, "ordinary Cosmos messages must still execute in nested loops")
						}
					}
					return nil // Let the genuine top-level sibling execute too.
				}
				baseapptestutil.RegisterCounterServer(env.app.MsgServiceRouter(), admissionCounter{dispatch: dispatch})
				wrapper := &baseapptestutil.MsgCounter{Signer: submitAddr.String()}
				msgs := []sdk.Msg{wrapper, sibling}
				if order == "after-sibling" {
					msgs[0], msgs[1] = msgs[1], msgs[0]
				}
				_, err := env.execute(t, msgs...)
				require.NoError(t, err)
				require.Equal(t, 2, attempts)
				require.Equal(t, 1, normalCalls)
				require.Equal(t, 1, env.admission.charges, "only the top-level sibling is admitted")
			})
		}
	}
}
