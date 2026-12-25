package recoverylock

import (
	"io/fs"
	"testing"

	"github.com/Agoric/agoric-sdk/golang/cosmos/agoric"
	"github.com/cosmos/cosmos-sdk/codec/address"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"
)

func TestRecoveryLockEmbeddedWallets(t *testing.T) {
	appConfig := sdk.NewConfig()
	agoric.SetAgoricConfig(appConfig)
	require.Equal(t, appConfig.GetBech32AccountAddrPrefix(), accountPrefix)

	files, err := fs.Sub(assets, "params")
	require.NoError(t, err)
	p, err := readPlanFile(files, "production")
	require.NoError(t, err)
	cfg, err := p.buildPolicy(files, address.NewBech32Codec(accountPrefix), nil)
	require.NoError(t, err)
	require.Len(t, cfg.listed, 476)
	recovery, err := address.NewBech32Codec(accountPrefix).BytesToString(cfg.recovery)
	require.NoError(t, err)
	require.Equal(t, "agoric1atuap9kfnt6y8ykvn3437e7j3z8qffh3jk3y72", recovery)
	for _, payer := range p.FeePayers {
		key, err := address.NewBech32Codec(accountPrefix).StringToBytes(payer)
		require.NoError(t, err)
		require.True(t, cfg.isFeePayer(key))
	}
	p.ListCount--
	_, err = p.buildPolicy(files, address.NewBech32Codec(accountPrefix), nil)
	require.ErrorContains(t, err, "count")
	p.ListCount++
	p.ListSHA256 = ""
	_, err = p.buildPolicy(files, address.NewBech32Codec(accountPrefix), nil)
	require.ErrorContains(t, err, "digest")
}
