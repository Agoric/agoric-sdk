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
# Test-only wrapper: record fulfillment of the generated behavior. Governance
# passing and bank deltas alone do not establish successful CoreEval completion.
node --input-type=module <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
const base = 'submission/eval-fast-usdc-settle-opco';
const permit = JSON.parse(readFileSync(`${base}-permit.json`, 'utf8'));
permit.consume.chainStorage = true;
writeFileSync(`${base}-permit.json`, JSON.stringify(permit));
const script = readFileSync(`${base}.js`, 'utf8');
writeFileSync(`${base}.js`, `${script}
async powers => {
  await behavior(powers);
  const node = await E(powers.consume.chainStorage).makeChildNode('testSettlementCompletion');
  await E(node).setValue('fulfilled');
};
`);
EOF
yarn node ./eval_submission.js
