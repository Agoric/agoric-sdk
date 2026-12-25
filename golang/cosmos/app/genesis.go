package gaia

import (
	"encoding/json"

	coreaddress "cosmossdk.io/core/address"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	authcodec "github.com/cosmos/cosmos-sdk/x/auth/codec"

	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
)

// The genesis state of the blockchain is represented here as a map of raw json
// messages key'd by a identifier string.
// The identifier is used to determine which module genesis information belongs
// to so it may be appropriately routed during init chain.
// Within this application default genesis information is retrieved from
// the ModuleBasicManager which populates json from each BasicModule
// object provided to it during init.
type GenesisState map[string]json.RawMessage

// NewDefaultGenesisState generates the default state for the application.
func NewDefaultGenesisState(appCodec codec.Codec, basicManager module.BasicManager) GenesisState {
	return basicManager.DefaultGenesis(appCodec)
}

func (app *GaiaApp) DefaultGenesis() GenesisState {
	return NewDefaultGenesisState(app.appCodec, app.BasicModuleManager)
}

func accountAddressCodec() coreaddress.Codec {
	return authcodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
}

// ValidateRecoveryLockGenesis checks the optional app-owned recovery section.
func ValidateRecoveryLockGenesis(data json.RawMessage) error {
	codec := recoverylock.PolicyAddressCodec(accountAddressCodec(), sdk.GetConfig().GetBech32AccountAddrPrefix())
	return recoverylock.ValidateGenesis(data, codec, recoveryLockModuleAddresses())
}
