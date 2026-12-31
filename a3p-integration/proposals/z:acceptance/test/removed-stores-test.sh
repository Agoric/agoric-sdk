#!/bin/bash
# The upgrade to this software removed the "swingset" store. Check what it
# recorded, then run the chain without the data of that store.

source /usr/src/upgrade-test-scripts/env_setup.sh

set -eo pipefail

APPDB_TOOL=/usr/src/agoric-sdk/golang/cosmos/build/appdb-tool
DATA="$HOME/.agoric/data"
BLOCKSTORE="$DATA/blockstore.db"

UPGRADE_HEIGHT="$(agd query upgrade applied UNRELEASED_A3P_INTEGRATION --output json | jq -r '.height // .header.height')"
LATEST_HEIGHT="$(agd status | jq -e --raw-output '.sync_info // .SyncInfo | .latest_block_height')"
echo "upgraded at $UPGRADE_HEIGHT, now at $LATEST_HEIGHT"

# Other stores must keep their history, from before and after the switch to iavl
# v1 as well as around the upgrade.
query_history() {
  local height
  for height in 50 500 1000 1500 2000 "$((UPGRADE_HEIGHT - 1))" "$UPGRADE_HEIGHT" "$LATEST_HEIGHT"; do
    echo "height $height"
    agd query bank total --height "$height" --output json || return 1
    agd query staking validators --height "$height" --output json || return 1
  done
}
query_history > /tmp/history-before

agd query removedstores --output json | tee /tmp/removed-stores
jq --exit-status --arg height "$((UPGRADE_HEIGHT - 1))" \
  '.removed_stores | length == 1 and .[0].name == "swingset" and .[0].height == $height' \
  /tmp/removed-stores
RECORDED="$(jq -r '.removed_stores[0].hash' /tmp/removed-stores | base64 -d | od -An -v -tx1 | tr -d ' \n')"

killAgd
# Docker's overlay filesystem cannot rename a directory that comes from an image
# layer, which `drop` needs to do. Replace it with one made in this container.
cp -a "$DATA/application.db" "$DATA/fresh.db"
rm -rf "$DATA/application.db"
mv "$DATA/fresh.db" "$DATA/application.db"

# The data is still there, up to right before the upgrade. The check ties the hash
# to the app hash in the block headers.
"$APPDB_TOOL" roots "$((UPGRADE_HEIGHT - 1))" "$DATA/application.db" | tee /tmp/roots
grep --extended-regexp "^swingset +$RECORDED\$" /tmp/roots
if "$APPDB_TOOL" roots "$UPGRADE_HEIGHT" "$DATA/application.db" | grep "^swingset "; then
  echo "The upgrade did not remove the swingset store" >&2
  exit 1
fi
"$APPDB_TOOL" check -blockstore "$BLOCKSTORE" "$DATA/application.db" | tee /tmp/check
grep --extended-regexp "^swingset .* to $((UPGRADE_HEIGHT - 1))\)" /tmp/check

# Now this software can run without that data.
"$APPDB_TOOL" drop -skip swingset -drop-orphans "$DATA/application.db"
startAgd
"$APPDB_TOOL" check -skip swingset -drop-orphans \
  -source "$DATA/application.db.original" "$DATA/application.db.frozen"
rm -rf "$DATA/application.db.original" "$DATA/application.db.frozen"
query_history > /tmp/history-after
diff /tmp/history-before /tmp/history-after

# Go through swingset, not just empty blocks.
agd keys add removed-stores --keyring-backend=test > /dev/null
ADDR="$(agd keys show removed-stores --address --keyring-backend=test)"
provisionSmartWallet "$ADDR" 20000000ubld
agd query vstorage data "published.wallet.$ADDR.current" --output json |
  jq --exit-status '.value | length > 0'

# Check the blocks made since too, then make sure that it can start once more.
killAgd
"$APPDB_TOOL" check -skip swingset -blockstore "$BLOCKSTORE" "$DATA/application.db"
startAgd
