package cmd

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/cosmos/cosmos-sdk/client"
	clitestutil "github.com/cosmos/cosmos-sdk/testutil/cli"
	"github.com/cosmos/cosmos-sdk/types/module"
	genutilcli "github.com/cosmos/cosmos-sdk/x/genutil/client/cli"
	genutiltypes "github.com/cosmos/cosmos-sdk/x/genutil/types"
	"github.com/spf13/cobra"
	"github.com/stretchr/testify/require"
)

func TestGenesisValidateRejectsInvalidRecoveryLock(t *testing.T) {
	genesisCmd := &cobra.Command{Use: "genesis"}
	basics := module.NewBasicManager()
	validate := genutilcli.ValidateGenesisCmd(basics)
	genesisCmd.AddCommand(validate)
	addRecoveryLockGenesisValidation(genesisCmd, basics)
	genesis := genutiltypes.NewAppGenesisWithVersion("recovery-validation-test", json.RawMessage(`{"recoverylock":{}}`))
	path := filepath.Join(t.TempDir(), "genesis.json")
	require.NoError(t, genesis.SaveAs(path))
	_, err := clitestutil.ExecTestCLICmd(client.Context{}, genesisCmd, []string{"validate", path})
	require.ErrorContains(t, err, "invalid recovery lock genesis window")
}
