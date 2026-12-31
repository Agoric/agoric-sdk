package keeper

import (
	"context"
	"fmt"
	"slices"

	corestore "cosmossdk.io/core/store"
	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores/types"
)

// Keeper records the final root hash of stores that software upgrades removed.
// Whoever has the data of such a store can use this to prove that it is
// complete and correct, such as when a later upgrade restores it.
type Keeper struct {
	cdc          codec.Codec
	storeService corestore.KVStoreService
}

func NewKeeper(cdc codec.Codec, storeService corestore.KVStoreService) Keeper {
	return Keeper{cdc: cdc, storeService: storeService}
}

// storeKey sorts by height, and keeps earlier records if a store gets added
// back and removed again.
func storeKey(s types.RemovedStore) []byte {
	return append(sdk.Uint64ToBigEndian(uint64(s.Height)), s.Name...)
}

// Record saves what the commit info has on each store that is not mounted
// anymore. The commit info must be the one from right before the upgrade.
func (k Keeper) Record(ctx context.Context, info *storetypes.CommitInfo, isMounted func(name string) bool) ([]types.RemovedStore, error) {
	var removed []types.RemovedStore
	for _, s := range info.StoreInfos {
		if isMounted(s.Name) {
			continue
		}
		if s.CommitId.Version != info.Version || len(s.CommitId.Hash) == 0 {
			return nil, fmt.Errorf("store %s has no root hash for height %d", s.Name, info.Version)
		}
		removed = append(removed, types.RemovedStore{Name: s.Name, Height: info.Version, Hash: s.CommitId.Hash})
	}
	// The order in the commit info differs between nodes.
	slices.SortFunc(removed, func(a, b types.RemovedStore) int { return slices.Compare([]byte(a.Name), []byte(b.Name)) })
	for _, s := range removed {
		if err := k.Set(ctx, s); err != nil {
			return nil, err
		}
	}
	return removed, nil
}

func (k Keeper) Set(ctx context.Context, s types.RemovedStore) error {
	bz, err := k.cdc.Marshal(&s)
	if err != nil {
		return err
	}
	return k.storeService.OpenKVStore(ctx).Set(storeKey(s), bz)
}

func (k Keeper) GetAll(ctx context.Context) ([]types.RemovedStore, error) {
	it, err := k.storeService.OpenKVStore(ctx).Iterator(nil, nil)
	if err != nil {
		return nil, err
	}
	defer it.Close()
	all := []types.RemovedStore{}
	for ; it.Valid(); it.Next() {
		var s types.RemovedStore
		if err := k.cdc.Unmarshal(it.Value(), &s); err != nil {
			return nil, err
		}
		all = append(all, s)
	}
	// Error() is no use here: the iterators of cached stores return an error when
	// they are at the end.
	return all, nil
}
