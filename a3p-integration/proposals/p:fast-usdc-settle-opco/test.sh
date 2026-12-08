#!/bin/bash
set -euo pipefail

settlement=$(cat settlement-address.txt)
pool=$(cat pool-address.txt)
agd query bank balances "$settlement" --output=json > settlement-after.json
agd query bank balances agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h --output=json > opco-after.json
agd query bank balances "$pool" --output=json > pool-after.json
node test/balances.js
