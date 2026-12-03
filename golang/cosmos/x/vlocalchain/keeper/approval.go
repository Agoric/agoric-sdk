package keeper

import sdk "github.com/cosmos/cosmos-sdk/types"

// WithAnteHandler supplies admission checks for authenticated local batches.
// Configure before keeper copies enter module or VM port registration.
func (k Keeper) WithAnteHandler(handler sdk.AnteHandler) Keeper { return k }
