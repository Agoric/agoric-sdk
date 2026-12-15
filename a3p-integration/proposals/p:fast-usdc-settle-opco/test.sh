#!/bin/bash
set -euo pipefail

agd query vstorage data published.testSettlementCompletion --output=json |
  jq -e '.value | fromjson | .values[-1] == "fulfilled"'

settlement=$(cat settlement-address.txt)
pool=$(cat pool-address.txt)
agd query bank balances "$settlement" --output=json > settlement-after.json
agd query bank balances agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h --output=json > opco-after.json
agd query bank balances "$pool" --output=json > pool-after.json
node test/balances.js
