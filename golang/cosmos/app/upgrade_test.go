package gaia

import (
	"os"
	"testing"

	"github.com/cosmos/cosmos-sdk/codec/address"

	"github.com/Agoric/agoric-sdk/golang/cosmos/agoric"
	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBuildProposalSteps(t *testing.T) {
	testCases := []struct {
		name         string
		makeStep     func() (vm.CoreProposalStep, error)
		expectedJson string
	}{
		{
			"buildProposalStepFromScript",
			func() (vm.CoreProposalStep, error) {
				return buildProposalStepFromScript(
					"UNRELEASED_A3P_INTEGRATION",
					"@agoric/builders/scripts/vats/upgrade-orchestration.js",
				)
			},
			`{"module":"@agoric/builders/scripts/vats/upgrade-orchestration.js",` +
				`"entrypoint":"defaultProposalBuilder",` +
				`"args":[{"variant":"A3P_INTEGRATION"}]}`,
		},
		{
			"buildProposalStepWithArgs",
			func() (vm.CoreProposalStep, error) {
				return buildProposalStepWithArgs(
					"@agoric/builders/scripts/vats/upgrade-vats.js",
					"upgradeVatsProposalBuilder",
					// Map iteration is randomised; use an anonymous struct instead.
					struct {
						Ibc string `json:"ibc"`
					}{
						Ibc: "@agoric/vats/src/vat-ibc.js",
					},
				)
			},
			`{"module":"@agoric/builders/scripts/vats/upgrade-vats.js",` +
				`"entrypoint":"upgradeVatsProposalBuilder",` +
				`"args":[{"ibc":"@agoric/vats/src/vat-ibc.js"}]}`,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			ps, err := tc.makeStep()

			assert.NoError(t, err)
			expected := vm.CoreProposalStepForModules(*vm.NewArbitraryCoreProposal(
				tc.expectedJson,
			))

			assert.EqualValues(t, len(expected), len(ps), "Expected length %d to be %d", len(expected), len(ps))
			for i, prop := range ps {
				assert.EqualValues(t, expected[i], prop, "Expected %d to be %v, got %v", i, expected[i], prop)
			}
		})
	}
}

// Run against the actual registry, including after init-release renames plans.
func TestRecoveryLockPlanFiles(t *testing.T) {
	productionPlan := os.Getenv("AGORIC_RECOVERY_PRODUCTION_PLAN")
	if productionPlan == "" && isUpgradeNameOfThisVersion("UNRELEASED_main") {
		productionPlan = "UNRELEASED_main"
	}
	config := sdk.NewConfig()
	agoric.SetAgoricConfig(config)
	accountHRP := config.GetBech32AccountAddrPrefix()
	modules := recoveryLockModuleAddresses()
	if productionPlan != "" {
		require.Contains(t, upgradeNamesOfThisVersion, productionPlan, "production upgrade plan must be registered")
		require.NoError(t, recoverylock.ValidatePlanFile(productionPlan, address.NewBech32Codec(accountHRP), modules),
			"production recovery lock plan %q", productionPlan)
	}
	require.NoError(t, recoverylock.ValidatePlanFiles(upgradeNamesOfThisVersion, accountHRP, modules))
}
