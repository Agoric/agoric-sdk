package cmd

import (
	"encoding/json"
	"maps"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	genutilcli "github.com/cosmos/cosmos-sdk/x/genutil/client/cli"
	"github.com/grpc-ecosystem/grpc-gateway/runtime"
	"github.com/spf13/cobra"

	gaia "github.com/Agoric/agoric-sdk/golang/cosmos/app"
	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
)

// recoveryLockGenesisBasic adds validation for the app-owned genesis section
// to the SDK command without registering a recovery lock module.
type recoveryLockGenesisBasic struct{}

func (recoveryLockGenesisBasic) Name() string                                                { return recoverylock.GenesisKey }
func (recoveryLockGenesisBasic) RegisterLegacyAminoCodec(*codec.LegacyAmino)                 {}
func (recoveryLockGenesisBasic) RegisterInterfaces(codectypes.InterfaceRegistry)             {}
func (recoveryLockGenesisBasic) RegisterGRPCGatewayRoutes(client.Context, *runtime.ServeMux) {}
func (recoveryLockGenesisBasic) DefaultGenesis(codec.JSONCodec) json.RawMessage              { return nil }

func (recoveryLockGenesisBasic) ValidateGenesis(_ codec.JSONCodec, _ client.TxEncodingConfig, data json.RawMessage) error {
	return gaia.ValidateRecoveryLockGenesis(data)
}

func addRecoveryLockGenesisValidation(genesisCmd *cobra.Command, basics module.BasicManager) {
	validators := maps.Clone(basics)
	validators[recoverylock.GenesisKey] = recoveryLockGenesisBasic{}
	for _, cmd := range genesisCmd.Commands() {
		if cmd.Name() == "validate" {
			cmd.RunE = genutilcli.ValidateGenesisCmd(validators).RunE
			return
		}
	}
}
