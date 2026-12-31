package removedstores

import (
	"context"
	"encoding/json"
	"fmt"

	"cosmossdk.io/core/appmodule"
	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/codec"
	cdctypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	"github.com/grpc-ecosystem/grpc-gateway/runtime"
	"github.com/spf13/cobra"

	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores/client/cli"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores/keeper"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores/types"
)

var (
	_ appmodule.AppModule   = AppModule{}
	_ module.HasGenesis     = AppModule{}
	_ module.HasServices    = AppModule{}
	_ module.AppModuleBasic = AppModule{}
)

// AppModule has no transactions. Only upgrade handlers write to its store.
type AppModule struct {
	keeper keeper.Keeper
}

func NewAppModule(k keeper.Keeper) AppModule { return AppModule{keeper: k} }

func (AppModule) IsAppModule()                                  {}
func (AppModule) IsOnePerModuleType()                           {}
func (AppModule) Name() string                                  { return types.ModuleName }
func (AppModule) ConsensusVersion() uint64                      { return 1 }
func (AppModule) RegisterLegacyAminoCodec(*codec.LegacyAmino)   {}
func (AppModule) RegisterInterfaces(cdctypes.InterfaceRegistry) {}
func (AppModule) GetQueryCmd() *cobra.Command                   { return cli.GetQueryCmd() }

func (AppModule) RegisterGRPCGatewayRoutes(clientCtx client.Context, mux *runtime.ServeMux) {
	if err := types.RegisterQueryHandlerClient(context.Background(), mux, types.NewQueryClient(clientCtx)); err != nil {
		panic(err)
	}
}

func (am AppModule) RegisterServices(cfg module.Configurator) {
	types.RegisterQueryServer(cfg.QueryServer(), keeper.Querier{Keeper: am.keeper})
}

func (AppModule) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(&types.GenesisState{})
}

func (AppModule) ValidateGenesis(cdc codec.JSONCodec, _ client.TxEncodingConfig, bz json.RawMessage) error {
	var data types.GenesisState
	if err := cdc.UnmarshalJSON(bz, &data); err != nil {
		return err
	}
	for _, s := range data.RemovedStores {
		if s.Name == "" || s.Height <= 0 || len(s.Hash) == 0 {
			return fmt.Errorf("incomplete record of removed store %q", s.Name)
		}
	}
	return nil
}

func (am AppModule) InitGenesis(ctx sdk.Context, cdc codec.JSONCodec, bz json.RawMessage) {
	var data types.GenesisState
	cdc.MustUnmarshalJSON(bz, &data)
	for _, s := range data.RemovedStores {
		if err := am.keeper.Set(ctx, s); err != nil {
			panic(err)
		}
	}
}

func (am AppModule) ExportGenesis(ctx sdk.Context, cdc codec.JSONCodec) json.RawMessage {
	all, err := am.keeper.GetAll(ctx)
	if err != nil {
		panic(err)
	}
	return cdc.MustMarshalJSON(&types.GenesisState{RemovedStores: all})
}
