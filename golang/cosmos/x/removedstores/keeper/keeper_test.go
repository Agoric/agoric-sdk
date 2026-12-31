package keeper_test

import (
	"errors"
	"fmt"
	"testing"

	"cosmossdk.io/log"
	"cosmossdk.io/store/iavl"
	"cosmossdk.io/store/metrics"
	"cosmossdk.io/store/rootmulti"
	storetypes "cosmossdk.io/store/types"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	dbm "github.com/cosmos/cosmos-db"
	iavltree "github.com/cosmos/iavl"
	"github.com/cosmos/cosmos-sdk/runtime"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	"github.com/stretchr/testify/require"

	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores/keeper"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/removedstores/types"
)

func open(t *testing.T, db dbm.DB, upgrades *storetypes.StoreUpgrades, names ...string) (*rootmulti.Store, map[string]*storetypes.KVStoreKey) {
	t.Helper()
	ms := rootmulti.NewStore(db, log.NewNopLogger(), metrics.NewNoOpMetrics())
	keys := storetypes.NewKVStoreKeys(names...)
	for _, key := range keys {
		ms.MountStoreWithDB(key, storetypes.StoreTypeIAVL, nil)
	}
	require.NoError(t, ms.LoadLatestVersionAndUpgrade(upgrades))
	return ms, keys
}

func TestUpgradeWithoutStore(t *testing.T) {
	db := dbm.NewMemDB()
	old, oldKeys := open(t, db, nil, "bank", "swingset")
	var before storetypes.CommitID
	for h := range 5 {
		for name, key := range oldKeys {
			old.GetCommitKVStore(key).Set(fmt.Appendf(nil, "key%d", h), []byte(name))
		}
		before = old.Commit()
	}

	// As done by UpgradeStoreLoader with the new software.
	ms, keys := open(t, db, &storetypes.StoreUpgrades{Added: []string{types.StoreKey}}, "bank", types.StoreKey)
	require.Equal(t, before, ms.LastCommitID(), "the node would not agree with the last block")
	info, err := ms.GetCommitInfo(before.Version)
	require.NoError(t, err)
	require.Equal(t, before.Hash, info.Hash())

	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(keys[types.StoreKey]))
	ctx := sdk.NewContext(ms, cmtproto.Header{Height: before.Version + 1}, false, log.NewNopLogger())
	removed, err := k.Record(ctx, info, func(name string) bool { return keys[name] != nil })
	require.NoError(t, err)
	require.Len(t, removed, 1)
	require.Equal(t, "swingset", removed[0].Name)
	require.Equal(t, before.Version, removed[0].Height)
	after := ms.Commit()

	// Restoring the data under another name gives the recorded hash.
	exporter, err := old.GetCommitKVStore(oldKeys["swingset"]).(*iavl.Store).Export(before.Version)
	require.NoError(t, err)
	defer exporter.Close()
	restored, restoredKeys := open(t, dbm.NewMemDB(), nil, "swingset2")
	store := restored.GetCommitKVStore(restoredKeys["swingset2"]).(*iavl.Store)
	importer, err := store.Import(before.Version)
	require.NoError(t, err)
	defer importer.Close()
	for {
		node, err := exporter.Next()
		if errors.Is(err, iavltree.ErrorExportDone) {
			break
		}
		require.NoError(t, err)
		require.NoError(t, importer.Add(node))
	}
	require.NoError(t, importer.Commit())
	require.Equal(t, removed[0].Hash, store.LastCommitID().Hash)

	// A restart, and then an upgrade that does not remove anything.
	ms, keys = open(t, db, nil, "bank", types.StoreKey)
	require.Equal(t, after, ms.LastCommitID())
	info, err = ms.GetCommitInfo(after.Version)
	require.NoError(t, err)
	require.Len(t, info.StoreInfos, 2)
	k = keeper.NewKeeper(cdc, runtime.NewKVStoreService(keys[types.StoreKey]))
	ctx = sdk.NewContext(ms, cmtproto.Header{Height: after.Version + 1}, false, log.NewNopLogger())
	none, err := k.Record(ctx, info, func(name string) bool { return keys[name] != nil })
	require.NoError(t, err)
	require.Empty(t, none)
	// Queries and genesis exports read through a cache.
	ctx, _ = ctx.CacheContext()
	res, err := keeper.Querier{Keeper: k}.RemovedStores(ctx, &types.QueryRemovedStoresRequest{})
	require.NoError(t, err)
	require.Equal(t, removed, res.RemovedStores)

	// A genesis export keeps the records.
	exported := removedstores.NewAppModule(k).ExportGenesis(ctx, cdc)
	require.NoError(t, removedstores.AppModule{}.ValidateGenesis(cdc, nil, exported))
	other, otherKeys := open(t, dbm.NewMemDB(), nil, types.StoreKey)
	k = keeper.NewKeeper(cdc, runtime.NewKVStoreService(otherKeys[types.StoreKey]))
	ctx = sdk.NewContext(other, cmtproto.Header{Height: 1}, false, log.NewNopLogger())
	removedstores.NewAppModule(k).InitGenesis(ctx, cdc, exported)
	all, err := k.GetAll(ctx)
	require.NoError(t, err)
	require.Equal(t, removed, all)
}

func TestRecordRejectsIncompleteInfo(t *testing.T) {
	ms, keys := open(t, dbm.NewMemDB(), nil, types.StoreKey)
	k := keeper.NewKeeper(moduletestutil.MakeTestEncodingConfig().Codec, runtime.NewKVStoreService(keys[types.StoreKey]))
	ctx := sdk.NewContext(ms, cmtproto.Header{Height: 6}, false, log.NewNopLogger())
	for _, id := range []storetypes.CommitID{{Version: 4, Hash: []byte("x")}, {Version: 5}} {
		_, err := k.Record(ctx, &storetypes.CommitInfo{Version: 5, StoreInfos: []storetypes.StoreInfo{{Name: "a", CommitId: id}}},
			func(string) bool { return false })
		require.ErrorContains(t, err, "store a has no root hash")
	}
}
