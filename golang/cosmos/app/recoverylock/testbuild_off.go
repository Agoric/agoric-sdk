//go:build !recoverylock_test

package recoverylock

import sdk "github.com/cosmos/cosmos-sdk/types"

const policyAddressSuffix = ""

type testConfig struct{}

func (*Lock) testPolicy(sdk.Context) *config { return nil }
