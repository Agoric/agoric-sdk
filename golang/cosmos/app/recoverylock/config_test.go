package recoverylock

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"

	"cosmossdk.io/log"

	"github.com/Agoric/agoric-sdk/golang/cosmos/agoric"
	"github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"
)

func TestRecoveryLockManifestFields(t *testing.T) {
	data, err := json.Marshal(params{})
	require.NoError(t, err)
	fields, err := strictJSON(data)
	require.NoError(t, err)
	require.Equal(t, paramKeys, slices.Sorted(maps.Keys(fields.(map[string]any))))
	appConfig := sdk.NewConfig()
	agoric.SetAgoricConfig(appConfig)
	require.Equal(t, appConfig.GetBech32AccountAddrPrefix(), accountPrefix)
}

func configuredManifest(t *testing.T) []byte {
	t.Helper()
	manifest, err := strictJSON(paramsFile)
	require.NoError(t, err)
	m := manifest.(map[string]any)
	m["activation_height"] = 10000
	m["activation_time_estimate"] = 1000000
	m["estimate_ref_height"] = 9000
	m["estimate_ref_time"] = 995000
	m["expiry_time"] = 1000000 + 2*unbondingSeconds + expiryMargin
	out, err := json.Marshal(m)
	require.NoError(t, err)
	return out
}

func TestRecoveryLockChainConfigAndEmbeddedWallets(t *testing.T) {
	manifestWithPlaceholder := strings.Replace(string(configuredManifest(t)), `"activation_height":10000`,
		`"activation_height":"SET_BEFORE_TAG"`, 1)
	cfg, err := configForChain(mainnetChainID, []byte(manifestWithPlaceholder), listedFile, nil)
	require.ErrorContains(t, err, placeholder)
	require.Nil(t, cfg)
	cfg, err = configForChain("agoric-local", []byte(manifestWithPlaceholder), listedFile, nil)
	require.NoError(t, err)
	require.Nil(t, cfg)

	manifest := configuredManifest(t)
	cfg, err = configForChain(mainnetChainID, manifest, listedFile, nil)
	require.NoError(t, err)
	require.Len(t, cfg.listed, 476)
	cfg, err = configForChain("agoric-local", manifest, listedFile, nil)
	require.NoError(t, err)
	require.Nil(t, cfg)
	cfg, err = configForChain(mainnetChainID, manifest, listedFile, nil)
	require.NoError(t, err)
	recovery, err := address.NewBech32Codec(accountPrefix).BytesToString(cfg.recovery)
	require.NoError(t, err)
	require.Equal(t, "agoric1atuap9kfnt6y8ykvn3437e7j3z8qffh3jk3y72", recovery)
	for _, payer := range []string{
		"juno1mhwea2pnk7td6pt44fwl2r8vx4nhm2dchryru8",
		"juno1m0rl5rjq8djmzm9heqzhwlxd8l7aj4v36j4r2a",
	} {
		key, err := address.NewBech32Codec("juno").StringToBytes(payer)
		require.NoError(t, err)
		require.Len(t, key, 20)
		require.True(t, cfg.isFeePayer(key))
	}
	require.Len(t, cfg.payers, 2)
	_, err = configForChain(mainnetChainID, manifest, append(bytes.Clone(listedFile), '\n'), nil)
	require.ErrorContains(t, err, "digest")
	p, err := decodeParams(manifest)
	require.NoError(t, err)

	p.ExpiryTime--
	_, err = buildConfig(p, listedFile, nil)
	require.ErrorContains(t, err, "expiry")
	p.ExpiryTime++
	p.ListCount--
	_, err = buildConfig(p, listedFile, nil)
	require.ErrorContains(t, err, "count")
}

func TestRecoveryLockKnownTestWallets(t *testing.T) {
	seeds := []string{
		"recoverylock-test-recovery", "recoverylock-test-listed-0", "recoverylock-test-listed-1",
		"recoverylock-test-listed-2", "recoverylock-test-fee-payer-0", "recoverylock-test-fee-payer-1",
	}
	p, err := decodeParams(configuredManifest(t))
	require.NoError(t, err)
	for _, seed := range seeds {
		h := sha256.Sum256([]byte(seed))
		key := &secp256k1.PrivKey{Key: h[:]}
		addr := key.PubKey().Address()
		s, err := address.NewBech32Codec(accountPrefix).BytesToString(addr)
		require.NoError(t, err)
		p.RecoveryAddress = s
		manifest, err := json.Marshal(p)
		require.NoError(t, err)
		_, err = configForChain(mainnetChainID, manifest, listedFile, nil)
		require.ErrorContains(t, err, "test address", s)
	}
}

func TestRecoveryLockManifestRejectsInvalidJSON(t *testing.T) {
	manifest := string(configuredManifest(t))
	_, err := decodeParams([]byte(strings.Replace(manifest, "{", `{"list_count":476,`, 1)))
	require.ErrorContains(t, err, "duplicate JSON key")
	_, err = decodeParams([]byte(fmt.Sprintf("%s {}", manifest)))
	require.ErrorContains(t, err, "trailing data")
}

func TestRecoveryLockEmbeddedPlaceholderStartup(t *testing.T) {
	var output bytes.Buffer
	logger := log.NewLogger(&output)
	require.Nil(t, mustConfig("agoric-local", nil, logger))
	require.Contains(t, output.String(), "recovery lock inactive")
	require.PanicsWithValue(t, `recovery lock config for chain "agoric-3": recovery lock field "activation_height" is SET_BEFORE_TAG`, func() {
		mustConfig(mainnetChainID, nil, logger)
	})
}

func TestRecoveryLockTestManifestChainPolicy(t *testing.T) {
	p, err := decodeParams(configuredManifest(t))
	require.NoError(t, err)
	p.TestValues = true
	p.ActivationHeight = 3
	p.ExpiryTime = 200
	ac := address.NewBech32Codec(accountPrefix)
	addr, err := ac.BytesToString(bytes.Repeat([]byte{1}, 20))
	require.NoError(t, err)
	list := []byte(addr + "\n")
	p.ListSHA256 = fmt.Sprintf("%x", sha256.Sum256(list))
	p.ListCount = 1
	manifest, err := json.Marshal(p)
	require.NoError(t, err)

	cfg, err := configForChain(mainnetChainID, manifest, list, nil)
	require.EqualError(t, err, "mainnet requires production recovery lock values")
	require.Nil(t, cfg)

	cfg, err = configForChain("agoric-local", manifest, list, nil)
	if !testBuild {
		require.EqualError(t, err, "test values require the recoverylock_test tag")
		require.Nil(t, cfg)
		return
	}
	require.NoError(t, err)
	require.EqualValues(t, 3, cfg.height)
	require.EqualValues(t, 200, cfg.expiry)
	require.True(t, cfg.isListed(bytes.Repeat([]byte{1}, 20)))
	_, err = configForChain("agoric-local", manifest, nil, nil)
	require.ErrorContains(t, err, "digest")
}
