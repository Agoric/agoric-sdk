package keeper

import (
	"context"

	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores/types"
)

// Querier is used as Keeper will have duplicate methods if used directly, and
// gRPC names take precedence over keeper.
type Querier struct {
	Keeper
}

var _ types.QueryServer = Querier{}

func (k Querier) RemovedStores(ctx context.Context, _ *types.QueryRemovedStoresRequest) (*types.QueryRemovedStoresResponse, error) {
	all, err := k.GetAll(ctx)
	if err != nil {
		return nil, err
	}
	return &types.QueryRemovedStoresResponse{RemovedStores: all}, nil
}
