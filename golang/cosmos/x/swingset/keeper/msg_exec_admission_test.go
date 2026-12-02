package keeper_test

import (
	"errors"
	"testing"

	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	authzkeeper "github.com/cosmos/cosmos-sdk/x/authz/keeper"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"

	"github.com/Agoric/agoric-sdk/golang/cosmos/ante"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

func setupMsgExecAdmission(t *testing.T, missing string) *testMsgServerEnv {
	t.Helper()
	key := storetypes.NewKVStoreKey("authz-admission")
	env := setupMsgServerTest(t, false, key)
	// The exact same decorated instances participate in parent and child chains.
	sharedInbound := ante.NewInboundDecorator(env.admission)
	sharedVM := ante.NewAdmissionDecorator(env.admission)
	env.admission.sharedChecks = []sdk.AnteDecorator{sharedInbound, sharedVM}
	var childChecks []sdk.AnteDecorator
	if missing != "inbound" {
		childChecks = append(childChecks, sharedInbound)
	}
	if missing != "controller" {
		childChecks = append(childChecks, sharedVM)
	}
	k := authzkeeper.NewKeeper(runtime.NewKVStoreService(key), env.encCfg.Codec, env.app.MsgServiceRouter(), admissionAccounts{}).
		WithAnteHandler(sdk.ChainAnteDecorators(childChecks...))
	authz.RegisterMsgServer(env.app.MsgServiceRouter(), k)
	return env
}

func TestMsgExecObtainsBothControllerReceipts(t *testing.T) {
	for _, variant := range []string{"success", "recursive", "simulate-refusal", "unauthorized", "missing-inbound", "missing-controller"} {
		t.Run(variant, func(t *testing.T) {
			missing := ""
			if variant == "missing-inbound" {
				missing = "inbound"
			}
			if variant == "missing-controller" {
				missing = "controller"
			}
			env := setupMsgExecAdmission(t, missing)
			msg := types.NewMsgInstallBundle("{}", submitAddr)
			grantee := submitAddr
			if variant == "unauthorized" {
				grantee = sdk.AccAddress([]byte("other-grantee"))
			}
			exec := authz.NewMsgExec(grantee, []sdk.Msg{msg})
			if variant == "recursive" {
				inner := exec
				exec = authz.NewMsgExec(submitAddr, []sdk.Msg{&inner})
			}
			if variant == "success" || variant == "recursive" || variant == "simulate-refusal" {
				env.storage.EXPECT().PushQueueItem(gomock.Any(), "actionQueue", gomock.Any()).Return(nil)
			}
			var err error
			if variant == "simulate-refusal" {
				env.admission.err = errors.New("admission refused")
				builder := env.txConfig.NewTxBuilder()
				require.NoError(t, builder.SetMsgs(&exec))
				bz, encodeErr := env.txConfig.TxEncoder()(builder.GetTx())
				require.NoError(t, encodeErr)
				_, _, err = env.app.Simulate(bz)
			} else {
				_, err = env.execute(t, &exec)
			}
			switch variant {
			case "unauthorized":
				require.ErrorIs(t, err, authz.ErrNoAuthorizationFound)
				require.Zero(t, env.admission.charges)
			case "missing-inbound", "missing-controller":
				require.ErrorIs(t, err, vm.ErrControllerAdmissionRequired)
			default:
				require.NoError(t, err)
				require.Equal(t, 1, env.admission.charges, "only the protected child is admitted")
			}
		})
	}
}

func TestMsgExecSharesInboundLimitAndRollsBackMessageState(t *testing.T) {
	for _, variant := range []string{"two-children", "parent-first", "parent-last"} {
		t.Run(variant, func(t *testing.T) {
			env := setupMsgExecAdmission(t, "")
			pending := &types.MsgInstallBundle{Submitter: submitAddr, ChunkedArtifact: makeChunkedArtifact(t, 1)}
			second := types.NewMsgInstallBundle("{}", submitAddr)
			var msgs []sdk.Msg
			if variant == "two-children" {
				exec := authz.NewMsgExec(submitAddr, []sdk.Msg{pending, second})
				msgs = []sdk.Msg{&exec}
			} else {
				exec := authz.NewMsgExec(submitAddr, []sdk.Msg{second})
				msgs = []sdk.Msg{pending, &exec}
				if variant == "parent-last" {
					msgs[0], msgs[1] = msgs[1], msgs[0]
				}
			}
			_, err := env.execute(t, msgs...)
			require.ErrorIs(t, err, ante.ErrInboundQueueFull)
			require.Nil(t, env.keeper.GetPendingBundleInstall(env.ctx, 1), "a later failure must roll back earlier message writes")
			require.Equal(t, 1, env.admission.charges)
		})
	}
}

func TestBaseAppSuppliesScopeForRawAdmissionAnte(t *testing.T) {
	env := setupMsgServerTest(t, true)
	env.admission.noBinding = true
	_, err := env.execute(t, types.NewMsgInstallBundle("{}", submitAddr))
	require.NoError(t, err, "the shared BaseApp loop supplies approval scope creation")
}
