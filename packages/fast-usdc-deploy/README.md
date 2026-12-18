# Fast USDC deployment

This package builds governance proposals to start, upgrade, and wind down
Fast USDC. A `*.build.js` script generates the bundles, CoreEval script, and
permit. Governance approval precedes execution.

See the [product overview](../fast-usdc/README.md) for the flow of funds and
the [contract overview](../fast-usdc-contract/README.md) for the oracle feed
and transaction lifecycle.

## Fast USDC wind-down

The proposed wind-down closes the pool to new deposits and borrowing, sweeps
returned advance principal from `poolAccount` into the LP pool, and uses
settlement funds to repay the outstanding principal that remains. It then
pays OpCo up to the approved cap and redeems the listed FastLP positions.

From the SDK root, generate the draft holder list and build the proposal:

```sh
./packages/fast-usdc-deploy/scripts/make-refunds.js --api https://main.api.agoric.net --out refunds.json
agoric run packages/fast-usdc-deploy/src/wind-down.build.js --refunds refunds.json
```

Both settlement and wind-down builders accept `--opco-address <address>`. The
default in the [settlement builder](src/settle-opco.build.js) is `agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h`. The generated CoreEval
pins the selected recipient alongside the payout cap.

Review `refunds.json` alongside its source report, `refunds.json.snapshot.json`.

| For | Read |
| --- | --- |
| Principal repayment, payout cap, and failure modes | [Settlement design](docs/settle-opco.md) |
| Returned advance principal | [Pool bank refunds](docs/pool-bank-refunds.md) |
| Holder reconciliation and payout minimums | [Refund input calculation](src/utils/refund-inputs.js) |
| Proposal ordering and authority | [Wind-down CoreEval](src/wind-down.core.js) |
| Refund list format, redemption, and saved jobs | [Refund CoreEval](src/refund-liquidity.core.js) |
| Individual payout recovery and retry | [Redemption helper](src/utils/liquidity-refund.js), [refund builder](src/refund-liquidity.build.js) |
