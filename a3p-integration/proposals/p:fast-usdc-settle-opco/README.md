# Fast USDC settlement disposition

Upgrade Fast USDC, then transfer the live settlement USDC balance to the fixed OpCo address using its creator facet. The [design and staker accounting](../../../packages/fast-usdc-deploy/docs/settle-opco.md) describe the verified payments and the unattributed remainder.

**Known blocker:** bank assertions pass, but localchain's notification rejects after the transfer with `set lastSequence: not extensible`. The test currently checks bank deltas, not successful CoreEval completion. Do not treat its passing exit status as a clean end-to-end result.

From `a3p-integration`, build the submission and run the proposal:

```sh
scripts/build-all-submissions.sh
yarn synthetic-chain test -m fast-usdc-settle-opco --exact
```

`eval.sh` funds the existing settlement account with 12,634.742981 test USDC and 123 ubld, records settlement/recipient/pool bank balances, then submits the generated CoreEval through the standard governance runner. `test.sh` checks the exact USDC delta at OpCo, zero settlement USDC, preserved BLD and unchanged pool balances.

The fixture uses the existing Fast USDC deployment from the predecessor image, whose creator lacks the transfer method until upgraded. Only synthetic-chain funds are seeded; the production CoreEval upgrades with retained private arguments and discovers its source account and USDC denom from the contract.
