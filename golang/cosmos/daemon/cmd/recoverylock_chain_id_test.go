package cmd

import (
	"os"
	"path/filepath"
	"testing"

	"cosmossdk.io/log"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/server"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	"github.com/stretchr/testify/require"

	gaia "github.com/Agoric/agoric-sdk/golang/cosmos/app"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
)

func TestRecoveryLockStartupChainID(t *testing.T) {
	const defaultGenesis = "config/genesis.json"
	const explicitGenesis = "data/alternate.json"
	const chainID = "agoric-local"
	const genesis = `{"chain_id":"agoric-local","app_state":{}}`
	for _, tc := range []struct {
		name, path, contents, flag, genesisOption, wantError string
		wantNotExist                                         bool
	}{
		{name: "default genesis", path: defaultGenesis, contents: genesis},
		{name: "explicit genesis", path: explicitGenesis, contents: genesis, genesisOption: explicitGenesis},
		{name: "flag agrees with genesis", path: defaultGenesis, contents: genesis, flag: chainID},
		{name: "missing genesis", wantNotExist: true},
		{name: "unreadable genesis", path: defaultGenesis, contents: "{", wantError: "failed to parse chain-id from genesis file"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			if tc.path != "" {
				path := filepath.Join(home, tc.path)
				require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
				require.NoError(t, os.WriteFile(path, []byte(tc.contents), 0o600))
			}
			db := dbm.NewMemDB()
			t.Cleanup(func() { require.NoError(t, db.Close()) })
			creator := appCreator{agdServer: vm.NewAgdServer()}
			start := func() *gaia.GaiaApp {
				return creator.newApp(log.NewNopLogger(), db, nil, simtestutil.AppOptionsMap{
					flags.FlagHome: home, flags.FlagChainID: tc.flag,
					server.FlagPruning: "default", "genesis_file": tc.genesisOption,
				}).(*gaia.GaiaApp)
			}
			if tc.wantNotExist || tc.wantError != "" {
				defer func() {
					err, ok := recover().(error)
					require.True(t, ok, "expected startup to panic with an error")
					if tc.wantNotExist {
						require.ErrorIs(t, err, os.ErrNotExist)
						return
					}
					require.ErrorContains(t, err, tc.wantError)
				}()
				start()
				return
			}
			require.Equal(t, chainID, start().ChainID())
		})
	}
}
