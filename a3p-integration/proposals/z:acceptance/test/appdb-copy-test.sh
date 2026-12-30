#!/bin/bash
# Test offline copies of an application.db that went through all the upgrades.
# This leaves the chain running on a copy, for the tests that follow.

source /usr/src/upgrade-test-scripts/env_setup.sh

set -eo pipefail

APPDB_TOOL=/usr/src/agoric-sdk/golang/cosmos/build/appdb-tool
DATA="$HOME/.agoric/data"
BLOCKSTORE="$DATA/blockstore.db"

# Usage: switch_to_copy [OPTION...]
switch_to_copy() {
  "$APPDB_TOOL" copy "$@" -blockstore "$BLOCKSTORE" \
    "$DATA/application.db" "$DATA/copy.db"
  rm -rf "$DATA/application.db"
  mv "$DATA/copy.db" "$DATA/application.db"
}

# Read state from before and after the switch to iavl v1.
query_history() {
  local latest="$1" height
  for height in 50 500 1000 1500 2000 "$latest"; do
    echo "height $height"
    agd query bank total --height "$height" --output json || return 1
    agd query staking validators --height "$height" --output json || return 1
  done
}

HEIGHT="$(agd status | jq -e --raw-output '.sync_info // .SyncInfo | .latest_block_height')"
query_history "$HEIGHT" > /tmp/history-before

killAgd
"$APPDB_TOOL" list "$DATA/application.db" | tee /tmp/appdb-list
# Make sure that there is something to drop.
grep --silent "orphan records" /tmp/appdb-list

# The current software cannot run without the swingset store, so only rely on
# the tool's own checks for this one.
"$APPDB_TOOL" copy -skip swingset -blockstore "$BLOCKSTORE" \
  "$DATA/application.db" "$DATA/no-swingset.db"
rm -rf "$DATA/no-swingset.db"

# Dropping orphan records does not affect any height.
switch_to_copy -drop-orphans
startAgd
query_history "$HEIGHT" > /tmp/history-after
diff /tmp/history-before /tmp/history-after

# With only the latest height of swingset, the chain can continue but earlier
# heights cannot be queried.
killAgd
switch_to_copy -latest swingset
startAgd

# Go through swingset, not just empty blocks.
agd keys add appdb-copy --keyring-backend=test > /dev/null
ADDR="$(agd keys show appdb-copy --address --keyring-backend=test)"
provisionSmartWallet "$ADDR" 20000000ubld
agd query vstorage data "published.wallet.$ADDR.current" --output json |
  jq --exit-status '.value | length > 0'

# Check the blocks made since the copies too.
killAgd
"$APPDB_TOOL" check -blockstore "$BLOCKSTORE" "$DATA/application.db"

startAgd
