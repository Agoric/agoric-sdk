//go:build recoverylock_test

package recoverylock

import (
	"slices"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

const testBuild = true

// SetTestConfig installs a fixture on a non-mainnet app for signed transaction tests.
func (l *Lock) SetTestConfig(height, expiry int64, recovery sdk.AccAddress, listed, payers []sdk.AccAddress) {
	if l.chainID == mainnetChainID {
		panic("recovery lock fixtures require a non-mainnet chain")
	}
	c := &config{
		height: height, expiry: expiry, recovery: slices.Clone(recovery),
		listed: make(map[string]struct{}, len(listed)),
		payers: make(map[string]struct{}, len(payers)),
	}
	for _, addr := range listed {
		c.listed[string(addr)] = struct{}{}
	}
	for _, addr := range payers {
		c.payers[string(addr)] = struct{}{}
	}
	l.cfg = c
}
