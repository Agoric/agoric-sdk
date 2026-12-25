package recoverylock

import (
	"testing"

	storetypes "cosmossdk.io/store/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	swingsettypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
)

type bundleReaderFixture struct{}

func (bundleReaderFixture) GetPendingBundleInstall(ctx sdk.Context, _ uint64) *swingsettypes.MsgInstallBundle {
	ctx.GasMeter().ConsumeGas(10, "bundle read")
	return nil
}

func TestRecoveryLockBundlePolicyGas(t *testing.T) {
	l := &Lock{bundles: bundleReaderFixture{}}
	var ctx sdk.Context
	ctx = ctx.WithGasMeter(storetypes.NewGasMeter(1))
	require.NoError(t, l.checkBundle(ctx, nil, &swingsettypes.MsgSendChunk{ChunkedArtifactId: 1}))
	require.Zero(t, ctx.GasMeter().GasConsumed())
}
