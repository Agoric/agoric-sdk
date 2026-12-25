package recoverylock

import (
	"context"
	"encoding/json"
	"testing"
	"time"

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
	var exported genesisState
	require.NoError(t, json.Unmarshal(data, &exported))
	require.Equal(t, plan, exported.Activation.Plan)
	imported, importCtx := recoveryActivationContext(t)
	require.NoError(t, imported.InitGenesis(importCtx, data))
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
	require.ErrorContains(t, rejected.InitGenesis(rejectCtx, data), "policy digest mismatch")
	require.Nil(t, rejected.activeConfig(rejectCtx))
}
