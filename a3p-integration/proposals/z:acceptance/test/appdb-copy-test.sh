#!/bin/bash
# Test offline copies of an application.db that went through all the upgrades.
# This leaves the chain running on a copy, for the tests that follow.

source /usr/src/upgrade-test-scripts/env_setup.sh

set -eo pipefail

APPDB_TOOL=/usr/src/agoric-sdk/golang/cosmos/build/appdb-tool
DATA="$HOME/.agoric/data"
BLOCKSTORE="$DATA/blockstore.db"

killAgd
"$APPDB_TOOL" list "$DATA/application.db"

# The current software cannot run without the swingset store, so only rely on
# the tool's own checks for this one.
"$APPDB_TOOL" copy -skip swingset -blockstore "$BLOCKSTORE" \
  "$DATA/application.db" "$DATA/no-swingset.db"
rm -rf "$DATA/no-swingset.db"

# The current software can run on this one.
"$APPDB_TOOL" copy -latest swingset -blockstore "$BLOCKSTORE" \
  "$DATA/application.db" "$DATA/latest-swingset.db"
rm -rf "$DATA/application.db"
mv "$DATA/latest-swingset.db" "$DATA/application.db"

startAgd

# Go through swingset, not just empty blocks.
agd keys add appdb-copy --keyring-backend=test > /dev/null
ADDR="$(agd keys show appdb-copy --address --keyring-backend=test)"
provisionSmartWallet "$ADDR" 20000000ubld
agd query vstorage data "published.wallet.$ADDR.current" --output json |
  jq --exit-status '.value | length > 0'

# Check the blocks made since the copy too.
killAgd
"$APPDB_TOOL" check -blockstore "$BLOCKSTORE" "$DATA/application.db"

startAgd
