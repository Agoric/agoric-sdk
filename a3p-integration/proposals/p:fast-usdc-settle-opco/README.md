# Fast USDC settlement disposition

Upgrade localchain and Fast USDC, then transfer the live settlement USDC balance to the fixed OpCo address using its creator facet. The [design and staker accounting](../../../packages/fast-usdc-deploy/docs/settle-opco.md) describe the verified payments and the unattributed remainder.

The localchain upgrade preserves MsgSend sequence counters for legacy accounts whose durable state lacks `lastSequence`. Without it, funds move but the CoreEval rejects afterward. The fixture requires fulfillment of the complete generated behavior as well as bank deltas.

From `a3p-integration`, build the submission and run the proposal:

```sh
scripts/build-all-submissions.sh
yarn synthetic-chain test -m fast-usdc-settle-opco --exact
```

`eval.sh` funds the existing settlement account with 12,634.742981 test USDC and 123 ubld, records settlement/recipient/pool bank balances, then submits the generated CoreEval through the standard governance runner. A test-only wrapper publishes a marker after awaiting the generated behavior; `test.sh` requires that marker and checks the exact USDC delta at OpCo, zero settlement USDC, preserved BLD and unchanged pool balances.

The fixture uses the existing Fast USDC deployment from the predecessor image, whose creator lacks the transfer method until upgraded. Only synthetic-chain funds are seeded; the production CoreEval upgrades with retained private arguments and discovers its source account and USDC denom from the contract.
