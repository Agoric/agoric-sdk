package recoverylock

import (
	"io/fs"
	"testing"

	"github.com/stretchr/testify/require"
)

const testBuild = policyAddressPrefix == testAccountPrefix

func TestRecoveryLockBuildAddressPrefix(t *testing.T) {
	files, err := fs.Sub(assets, "params")
	require.NoError(t, err)
	accepted, rejected := "production", "test"
	if testBuild {
		accepted, rejected = rejected, accepted
	}
	policy, err := configForPlan(files, accepted, nil)
	require.NoError(t, err)
	require.NotNil(t, policy)
	policy, err = configForPlan(files, rejected, nil)
	require.ErrorContains(t, err, "Bech32 prefix")
	require.Nil(t, policy)
}

func TestRecoveryLockRejectsMixedPolicyAddressPrefixes(t *testing.T) {
	files, err := fs.Sub(assets, "params")
	require.NoError(t, err)
	production, err := readPlanFile(files, "production")
	require.NoError(t, err)
	fixture, err := readPlanFile(files, "test")
	require.NoError(t, err)
	production.FeePayers = append(production.FeePayers, fixture.FeePayers...)
	_, err = production.buildPolicy(files, accountPrefix, nil)
	require.ErrorContains(t, err, `expected Bech32 prefix "agoric"`)
	production.FeePayers = production.FeePayers[:len(production.FeePayers)-len(fixture.FeePayers)]
	production.List, production.ListSHA256, production.ListCount = fixture.List, fixture.ListSHA256, fixture.ListCount
	_, err = production.buildPolicy(files, accountPrefix, nil)
	require.ErrorContains(t, err, `expected Bech32 prefix "agoric"`)
}
