#!/bin/bash
set -euo pipefail

source /usr/src/upgrade-test-scripts/env_setup.sh

settlement=$(agd query vstorage data published.fastUsdc --output=json | jq -er '.value | fromjson | .values[-1] | fromjson | .settlementAccount')
denom=ibc/FE98AAD68F02F03565E9FA39A5E627946699B2B07115889ED812D8BA639576A9
opco=agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h

# Seed a nonzero USDC balance and another asset to check the transfer's scope.
# shellcheck disable=SC2086
agd tx bank send validator "$settlement" "12634742981${denom},123ubld" $SIGN_BROADCAST_OPTS --output=json > funding.json
jq -e '.code == 0' funding.json
agd query bank balances "$settlement" --output=json > settlement-before.json
agd query bank balances "$opco" --output=json > opco-before.json
pool=$(agd query vstorage data published.fastUsdc --output=json | jq -er '.value | fromjson | .values[-1] | fromjson | .poolAccount')
agd query bank balances "$pool" --output=json > pool-before.json
printf '%s\n' "$settlement" > settlement-address.txt
printf '%s\n' "$pool" > pool-address.txt

cp /usr/src/upgrade-test-scripts/eval_submission.js .
yarn node ./eval_submission.js
