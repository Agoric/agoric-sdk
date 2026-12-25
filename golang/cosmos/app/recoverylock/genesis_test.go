package recoverylock

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/stretchr/testify/require"
)

func TestRecoveryLockGenesisExportsOnlyActiveWindow(t *testing.T) {
	lock, ctx := recoveryActivationContext(t)
	data, err := lock.ExportGenesis(ctx)
	require.NoError(t, err)
	require.Empty(t, data)

	plan := "UNRELEASED_A3P_INTEGRATION"
	if testBuild {
		plan = "RECOVERY_LOCK_TEST"
	}
	require.NoError(t, lock.Activate(ctx, plan, func(context.Context) (time.Duration, error) {
		return 21 * 24 * time.Hour, nil
	}))
	data, err = lock.ExportGenesis(ctx)
	require.NoError(t, err)
	require.Contains(t, string(data), policyAddressPrefix+"1")
	var exported genesisState
	require.NoError(t, json.Unmarshal(data, &exported))
	require.Equal(t, plan, exported.Activation.Plan)
	imported, importCtx := recoveryActivationContext(t)
	restore, err := imported.PrepareGenesis(importCtx, data)
	require.NoError(t, err)
	require.NoError(t, restore())

	otherPrefix := testAccountPrefix
	if testBuild {
		otherPrefix = accountPrefix
	}
	other, otherCtx := recoveryActivationContext(t)
	other.policyAddr = address.NewBech32Codec(otherPrefix)
	_, err = other.PrepareGenesis(otherCtx, data)
	require.ErrorContains(t, err, "hrp does not match bech32 prefix")
	require.Nil(t, other.activeConfig(otherCtx))
	require.Equal(t, lock.activeConfig(ctx), imported.activeConfig(importCtx))

	// An export immediately after opening the database can have an empty context time.
	lock.lastTime = func() time.Time { return exported.Activation.Expiry }
	data, err = lock.ExportGenesis(ctx.WithBlockTime(time.Time{}))
	require.NoError(t, err)
	require.Empty(t, data)

	rejected, rejectCtx := recoveryActivationContext(t)
	exported.Activation.Policy[0] ^= 1
	data, err = json.Marshal(exported)
	require.NoError(t, err)
	_, err = rejected.PrepareGenesis(rejectCtx, data)
	require.ErrorContains(t, err, "policy digest mismatch")
	require.Nil(t, rejected.activeConfig(rejectCtx))
}
