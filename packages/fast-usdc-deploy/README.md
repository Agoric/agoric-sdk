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
default in the [settlement builder](src/settle-opco.build.js) is `agoric1sqpfvrx609q2kr236zfngde48dx8zmyl35ph5w`. The generated CoreEval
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

## One BLD vote for Fast USDC and IST

Build the Fast USDC contract and supply the approved FastLP list and confirmed DCF
Agoric address. Each PSM deposits its anchor into the bank purse for that
brand at the DCF address. DCF can provision a smart wallet after settlement.

```sh
yarn workspace @aglocal/fast-usdc-deploy build
agoric run packages/fast-usdc-deploy/src/fast-usdc-and-ist.build.js \
  --refunds refunds.json --dcf-address agoric1dn9ugqvsmwwk8gm9spt49kue3z08r6je75z8dv
```

The builder writes `fast-usdc-and-ist.json`, one governance proposal containing
two CoreEvals with separate permits. Install the bundles listed in **both**
generated plans. To prepare the single unsigned governance transaction, supply
both permit/script pairs to the same command:

```sh
agd tx gov submit-proposal swingset-core-eval \
  eval-fast-usdc-wind-down-permit.json eval-fast-usdc-wind-down.js \
  eval-ist-wind-down-permit.json eval-ist-wind-down.js \
  --title='Wind down Fast USDC and IST stability modules' \
  --description="$(jq -r .description fast-usdc-and-ist.json)" \
  --chain-id="$CHAIN_ID" --deposit="$DEPOSIT" --from="$PROPOSER" --generate-only
```

The bridge starts both evaluations independently. A failure in one can leave
the other complete. Reconcile Fast USDC repayment and refunds and the eight
IST pool balances before retrying a failed action. Each PSM publishes its DCF
address and anchor amount under its `.settlement` storage node. A rejected
deposit can retry the original payment. A consumed payment without an
acknowledgment requires recipient-side reconciliation.

The PSM upgrade carries forward the durable state and facet names of the
[release PSM](https://github.com/Agoric/agoric-sdk/blob/224776f3e0ec53bf7081313b49690af7ece9357a/packages/inter-protocol/src/psm/psm.js).
Rehearse both evaluations together on a mainnet fork with the final refund
list and recipient before submission.
