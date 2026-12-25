//go:build recoverylock_test

package recoverylock

import (
	"slices"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

const policyAddressSuffix = testAddressSuffix

type testConfig struct {
	config *config
	height int64
	expiry int64
}

func (l *Lock) testPolicy(ctx sdk.Context) *config {
	if l.testConfig.config == nil {
		return nil
	}
	height := ctx.BlockHeight()
	if ctx.IsCheckTx() || ctx.IsReCheckTx() {
		if height == 0 && l.lastHeight != nil {
			height = l.lastHeight()
		}
		height++
	}
	if height >= l.testConfig.height && (ctx.BlockTime().IsZero() || ctx.BlockTime().Unix() < l.testConfig.expiry) {
		return l.testConfig.config
	}
	return nil
}

// SetTestConfig installs a fixture for signed transaction tests.
func (l *Lock) SetTestConfig(height, expiry int64, recovery sdk.AccAddress, listed, payers []sdk.AccAddress) {
	c := &config{
		recovery: slices.Clone(recovery),
		listed:   make(map[string]struct{}, len(listed)),
		payers:   make(map[string]struct{}, len(payers)),
	}
	for _, addr := range listed {
		c.listed[string(addr)] = struct{}{}
	}
	for _, addr := range payers {
		c.payers[string(addr)] = struct{}{}
	}
	l.testConfig = testConfig{config: c, height: height, expiry: expiry}
}
