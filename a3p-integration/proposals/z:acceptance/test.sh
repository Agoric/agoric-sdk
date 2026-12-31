#!/bin/bash
set -euo pipefail

DIRECTORY_PATH="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &> /dev/null && pwd)"

# Place here any test that should be executed using the executed proposal.
# The effects of this step are not persisted in further proposal layers.

# segregate so changing these does not invalidate the proposal image
# à la https://github.com/Agoric/agoric-3-proposals/pull/213
cd test

# test the state right after the previous proposals
yarn ava initial.test.js

# XXX some of these tests have path dependencies so no globs
yarn ava core-eval.test.js

echo ACCEPTANCE TESTING recorded instances
yarn ava recorded-retired.test.js

echo ACCEPTANCE TESTING valueVow
yarn ava valueVow.test.js

echo ACCEPTANCE TESTING wallet
yarn ava wallet.test.js

# The psm/oracle/vaults/reserve `agops` subcommands were removed from agoric-sdk
# (#12719), but the psm/oracles/governance acceptance tests below still exercise
# those contracts, which remain live on chains upgraded before the removal.
# @agoric/synthetic-chain resolves agops from $AGORIC_SDK/node_modules/.bin/agops
# (the in-repo, de-Inter-Protocol CLI), so repoint it at the published `agoric`
# pinned by this proposal, which retains those subcommands.
SDK_AGOPS="${AGORIC_SDK:-/usr/src/agoric-sdk}/node_modules/.bin/agops"
PUBLISHED_AGOPS="$DIRECTORY_PATH/node_modules/.bin/agops"
test -x "$PUBLISHED_AGOPS" || { echo "missing published agops at $PUBLISHED_AGOPS" >&2; exit 1; }
ln -sf "$PUBLISHED_AGOPS" "$SDK_AGOPS"
echo "Repointed $SDK_AGOPS -> $PUBLISHED_AGOPS ($("$SDK_AGOPS" --version 2>/dev/null || echo '?'))"

echo ACCEPTANCE TESTING psm
yarn ava psm.test.js

echo ACCEPTANCE TESTING oracles
yarn ava oracles.test.js

echo ACCEPTANCE TESTING governance
yarn ava governance.test.js

echo ACCEPTANCE TESTING stake BLD
# XXX correct misnaming
# UNTIL https://github.com/Agoric/agoric-3-proposals/issues/212
DELEGATOR_ADDRRESS=$VALIDATORADDR
VALIDATOR_ADDRESS=$(agd query staking delegations "$DELEGATOR_ADDRRESS" --output json | jq -r ".delegation_responses[0].delegation.validator_address")
export VALIDATOR_ADDRESS
echo "VALIDATOR_ADDRESS: $VALIDATOR_ADDRESS from delegator $DELEGATOR_ADDRRESS (named 'VALIDATORADDR' in env)"

yarn ava stakeBld.test.js

# PROTOTYPE: without a copy of the swing-store's export data in the multistore,
# neither state-sync nor a genesis export can restore a node. This skips the tests
# of these, including the follower that joins through state-sync.
echo ACCEPTANCE TESTING removed stores
./removed-stores-test.sh
