package keeper_test

import (
	"context"
	"testing"

	"cosmossdk.io/log"
	sdkmath "cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	"cosmossdk.io/x/tx/signing"
	abci "github.com/cometbft/cometbft/abci/types"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	baseapptestutil "github.com/cosmos/cosmos-sdk/baseapp/testutil"
	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/codec"
	"github.com/cosmos/cosmos-sdk/codec/address"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/std"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	authtx "github.com/cosmos/cosmos-sdk/x/auth/tx"
	"github.com/cosmos/cosmos-sdk/x/authz"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/cosmos/gogoproto/proto"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/ante"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

// Use the real BaseApp execution boundary; fixtures cannot mint execution scopes.
type admissionApp struct {
	app      *baseapp.BaseApp
	txConfig client.TxConfig
	encCfg   moduletestutil.TestEncodingConfig
	ctx      sdk.Context
}

type admissionParams struct{ params cmtproto.ConsensusParams }

func (p *admissionParams) Get(context.Context) (cmtproto.ConsensusParams, error) {
	return p.params, nil
}
func (p *admissionParams) Has(context.Context) (bool, error) { return true, nil }
func (p *admissionParams) Set(_ context.Context, params cmtproto.ConsensusParams) error {
	p.params = params
	return nil
}

func newAdmissionApp(t *testing.T, handler sdk.AnteHandler, keys ...storetypes.StoreKey) *admissionApp {
	t.Helper()
	enc := moduletestutil.MakeTestEncodingConfig()
	signingOptions := signing.Options{
		AddressCodec:          address.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix()),
		ValidatorAddressCodec: address.NewBech32Codec(sdk.GetConfig().GetBech32ValidatorAddrPrefix()),
	}
	types.DefineCustomGetSigners(&signingOptions)
	registry, err := codectypes.NewInterfaceRegistryWithOptions(codectypes.InterfaceRegistryOptions{
		ProtoFiles: proto.HybridResolver, SigningOptions: signingOptions,
	})
	require.NoError(t, err)
	enc.InterfaceRegistry = registry
	enc.Codec = codec.NewProtoCodec(registry)
	std.RegisterInterfaces(registry)
	types.RegisterInterfaces(enc.InterfaceRegistry)
	authz.RegisterInterfaces(enc.InterfaceRegistry)
	banktypes.RegisterInterfaces(enc.InterfaceRegistry)
	baseapptestutil.RegisterInterfaces(enc.InterfaceRegistry)
	txc := authtx.NewTxConfig(enc.Codec, authtx.DefaultSignModes)
	app := baseapp.NewBaseApp(t.Name(), log.NewNopLogger(), dbm.NewMemDB(), txc.TxDecoder())
	app.SetInterfaceRegistry(enc.InterfaceRegistry)
	app.SetTxEncoder(txc.TxEncoder())
	app.SetParamStore(&admissionParams{})
	app.SetAnteHandler(handler)
	app.MountStores(keys...)
	require.NoError(t, app.LoadLatestVersion())
	_, err = app.InitChain(&abci.RequestInitChain{ConsensusParams: &cmtproto.ConsensusParams{}})
	require.NoError(t, err)
	_, err = app.FinalizeBlock(&abci.RequestFinalizeBlock{Height: 1})
	require.NoError(t, err)
	return &admissionApp{app: app, txConfig: txc, encCfg: enc, ctx: app.NewContext(false)}
}

func (a *admissionApp) execute(t *testing.T, msgs ...sdk.Msg) (*sdk.Result, error) {
	t.Helper()
	builder := a.txConfig.NewTxBuilder()
	require.NoError(t, builder.SetMsgs(msgs...))
	_, result, err := a.app.SimDeliver(a.txConfig.TxEncoder(), builder.GetTx())
	return result, err
}

// Test double for ante's keeper capabilities. The real decorators and real
// message methods run; this isolates admission failures from bank provisioning.
type admissionKeeper struct {
	err            error
	charges        int
	priority       bool
	queueAllowed   int32
	omitInbound    bool
	omitController bool
	noBinding      bool
	sharedChecks   []sdk.AnteDecorator
}

func (k *admissionKeeper) handler() sdk.AnteHandler {
	return func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
		var decorators []sdk.AnteDecorator
		if !k.omitInbound {
			decorators = append(decorators, ante.NewInboundDecorator(k))
		}
		if !k.omitController {
			decorators = append(decorators, ante.NewAdmissionDecorator(k))
		}
		if k.sharedChecks != nil {
			decorators = k.sharedChecks
		}
		handler := sdk.ChainAnteDecorators(decorators...)
		if !k.noBinding {
			handler = ante.BindControllerAdmission(handler)
		}
		return handler(ctx, tx, simulate)
	}
}

func (k *admissionKeeper) GetState(sdk.Context) types.State {
	return types.State{QueueAllowed: []types.QueueSize{
		types.NewQueueSize(types.QueueInbound, k.queueAllowed),
		types.NewQueueSize(types.QueueInboundMempool, k.queueAllowed),
	}}
}
func (k *admissionKeeper) InboundQueueLength(sdk.Context) (int32, error) { return 0, nil }
func (k *admissionKeeper) IsHighPriorityAddress(sdk.Context, sdk.AccAddress) (bool, error) {
	return k.priority, nil
}
func (k *admissionKeeper) GetBeansPerUnit(sdk.Context) map[string]sdkmath.Uint {
	beans := make(map[string]sdkmath.Uint)
	for _, entry := range types.DefaultParams().BeansPerUnit {
		beans[entry.Key] = entry.Beans
	}
	return beans
}
func (k *admissionKeeper) ChargeBeans(sdk.Context, map[string]sdkmath.Uint, sdk.AccAddress, sdkmath.Uint) error {
	k.charges++
	return k.err
}
func (k *admissionKeeper) GetSmartWalletState(sdk.Context, sdk.AccAddress) types.SmartWalletState {
	return types.SmartWalletStateProvisioned
}
func (k *admissionKeeper) ChargeForSmartWallet(sdk.Context, map[string]sdkmath.Uint, sdk.AccAddress) error {
	return k.err
}
