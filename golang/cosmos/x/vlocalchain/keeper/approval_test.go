package keeper

import (
	"testing"

	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/baseapp/approval"
	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/x/vlocalchain/types"
)

type admissionAccounts struct{ types.AccountKeeper }

func (admissionAccounts) AddressCodec() address.Codec {
	return addresscodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
}

type admissionRouter struct {
	handle func(sdk.Context, sdk.Msg) (*sdk.Result, error)
}

func (r admissionRouter) Handler(sdk.Msg) func(sdk.Context, sdk.Msg) (*sdk.Result, error) {
	return r.handle
}

func TestAdmissionAndMessagesCommitOnlyAfterResponseUnpacking(t *testing.T) {
	for _, corrupt := range []bool{false, true} {
		t.Run(map[bool]string{false: "commit", true: "unpack-failure"}[corrupt], func(t *testing.T) {
			key := storetypes.NewKVStoreKey("local-admission")
			ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("transient")).Ctx
			enc := moduletestutil.MakeTestEncodingConfig()
			banktypes.RegisterInterfaces(enc.InterfaceRegistry)
			issuer, verifier := approval.NewReceiptType()
			response, err := codectypes.NewAnyWithValue(&banktypes.MsgSendResponse{})
			require.NoError(t, err)
			if corrupt {
				response = &codectypes.Any{TypeUrl: "/unregistered.response"}
			}
			router := admissionRouter{handle: func(msgCtx sdk.Context, msg sdk.Msg) (*sdk.Result, error) {
				require.True(t, approval.Require(msgCtx, msg, verifier))
				msgCtx.KVStore(key).Set([]byte("message"), []byte("written"))
				return &sdk.Result{MsgResponses: []*codectypes.Any{response}}, nil
			}}
			k := NewKeeper(enc.Codec, key, router, nil, admissionAccounts{}).WithAnteHandler(
				func(ctx sdk.Context, tx sdk.Tx, _ bool) (sdk.Context, error) {
					ctx.KVStore(key).Set([]byte("admission"), []byte("written"))
					ctx.EventManager().EmitEvent(sdk.NewEvent("admission"))
					for index, msg := range tx.GetMsgs() {
						require.True(t, issuer.Issue(ctx, msg, index))
					}
					return ctx, nil
				})
			addr := sdk.AccAddress([]byte("local-account"))
			msg := banktypes.NewMsgSend(addr, addr, sdk.NewCoins(sdk.NewInt64Coin("stake", 1)))
			results, err := k.ExecuteTx(ctx, addr.String(), []sdk.Msg{msg})
			if corrupt {
				require.Error(t, err)
				require.Nil(t, results)
				require.Nil(t, ctx.KVStore(key).Get([]byte("admission")))
				require.Nil(t, ctx.KVStore(key).Get([]byte("message")))
				require.Empty(t, ctx.EventManager().Events())
			} else {
				require.NoError(t, err)
				require.Len(t, results, 1)
				require.IsType(t, &banktypes.MsgSendResponse{}, results[0])
				require.Equal(t, []byte("written"), ctx.KVStore(key).Get([]byte("admission")))
				require.Equal(t, []byte("written"), ctx.KVStore(key).Get([]byte("message")))
			}
		})
	}
}
