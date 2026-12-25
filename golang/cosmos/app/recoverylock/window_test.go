package recoverylock

import (
	"testing"
	"time"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"
)

func TestRecoveryLockConsensusWindow(t *testing.T) {
	l := &Lock{cfg: &config{height: 10, expiry: 200}, lastHeight: func() int64 { return 9 }}
	var ctx sdk.Context
	ctx = ctx.WithBlockHeight(9).WithBlockTime(time.Unix(100, 0))
	require.False(t, l.legacyActive(ctx))
	require.True(t, l.legacyActive(ctx.WithBlockHeight(10)))
	require.True(t, l.legacyActive(ctx.WithBlockHeight(100).WithBlockTime(time.Unix(199, 0))))
	require.False(t, l.legacyActive(ctx.WithBlockHeight(10).WithBlockTime(time.Unix(200, 0))))
	require.True(t, l.legacyActive(ctx.WithIsCheckTx(true)))
	require.True(t, l.legacyActive(ctx.WithBlockHeight(0).WithIsCheckTx(true)))
	require.False(t, (&Lock{}).legacyActive(ctx.WithBlockHeight(10)))
}
