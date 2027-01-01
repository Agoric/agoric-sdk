# Fast USDC and IST wind-down

This fixture submits both production evaluations in one BLD governance proposal. It closes the pool,
sweeps returned advances into the pool, repays remaining principal from
settlement, pays OpCo up to the cap, and redeems bank-held FastLP.

The table shows the opening and expected closing balances for
[fixture.js](fixture.js). The table uses USDC except for the FastLP supply.

| Account | Opening | Proposal movement | Closing |
| --- | ---: | ---: | ---: |
| Settlement cash | 12,634.742981 | −299.639357 principal; −12,335.103624 OpCo | 0 |
| LP pool seat cash | 782.453932 | +299.739207 principal; −1,082.193139 refunds | 0 |
| Advances receivable | 299.739207 | −299.739207 principal | 0 |
| LP capital | 1,082.193139 | −1,082.193139 refunds | 0 |
| FastLP supply (tokens) | 1,041.032258 | −1,041.032258 burned | 0 |
| Separate pool-bank cash | 0.099850 | −0.099850 principal to LP pool | 0 |

The assertions in [test-wind-down.js](test-wind-down.js) check principal
repayment from both bank accounts, the capped OpCo payment, and distribution
of LP capital. Repayment adds no fees and preserves LP capital until redemption.

The fixture uses the settlement and advance balances in the
[settlement accounting](../../../packages/fast-usdc-deploy/docs/settle-opco.md#accounting-presented-to-stakers)
and the [pool bank refund trace](../../../packages/fast-usdc-deploy/docs/pool-bank-refunds.md).
It models LP capital with two synthetic positions. Its USDC denom matches the
[mainnet deployment default](../../../packages/fast-usdc-deploy/src/start-fast-usdc.build.js).
Setup deposits 1,041.032258 USDC, accrues
41.160881 USDC of modeled LP income through a repayment, and pays an actual
299.739207-USDC advance into a third address's bank. The test-only setup upgrade
reads the existing pool kit from durable baggage; the production upgrade
replaces that code. Production exposes no fixture borrowing operation.
The [fixture builder](../../../packages/fast-usdc-deploy/test/a3p-fixture.build.js)
derives funding coins and refund minimums from this file. It writes
`seed-submission/eval-fast-usdc-seed-funding.json` and
`seed-submission/eval-fast-usdc-seed-refunds.json`. It also writes decimal-string refund inputs for the production builder. The seed builder also copies the
[completion node names](../../../packages/fast-usdc-deploy/test/a3p-completion-paths.js)
and the [config marshaller](../../../packages/fast-usdc-deploy/src/utils/config-marshal.js)
into `seed-submission/` for the harness scripts to import. For each holder, the minimum is
`floor(shares × (totalShares + poolIncome + 1) / (totalShares + 1)) − holderCount`
in micro-USDC. The extra unit is the pool's virtual seed. This is a controlled fixture,
not the production holder inventory or a reproduction of historical incidents.

From the SDK root, build the contract, then build both fixture artifacts:

```sh
yarn workspace @aglocal/fast-usdc-deploy build
cd a3p-integration/proposals/h:fast-usdc-wind-up
../../scripts/build-submission.sh ../../fast-usdc-deploy/test/a3p-fixture.build.js seed-submission
../../scripts/build-submission.sh ../../fast-usdc-deploy/src/fast-usdc-and-ist.build.js submission \
  --refunds a3p-integration/proposals/h:fast-usdc-wind-up/seed-submission/eval-fast-usdc-seed-refund-input.json \
  --dcf-address agoric1r0q3ltgz67ldu86l9c6hvmwq5qke3af5h489vm \
  --proposal-file eval-ist-wind-down-proposal.json
cd ../..
yarn synthetic-chain test --start fast-usdc-wind-up -m fast-usdc-wind-up --exact
```

The harness runs [eval.js](eval.js) from `test.sh` so the synthetic bank accounts
stay in this test's chain. The script reads
`fixture.js` and the generated funding plan, funds the synthetic-chain
accounts, and submits `seed-submission` to set up the pool. Once setup completes,
it saves `opening-balances.json` and submits the wind-down from `submission`.
The generated refunds and opening snapshot use LegibleCapData. The test checks
both against patterns after decoding their bigint amounts. It decodes the opening
metrics with the same board context as the closing metrics so their ERTP
brands can be compared.

[test-wind-down.js](test-wind-down.js) reads that snapshot, waits for FastLP redemption, and compares the closing balances with the opening balances. Both
scripts use the [shared balance reader](balances.js).
The test checks each holder's minimum, full LP capital repayment, zero real
shares and zero encumbrance. Settlement's seeded 123 ubld remain unchanged.

The predecessor has seven PSMs. Fixture setup uses the installed [proposal 59 bootstrap](https://github.com/Agoric/agoric-3-proposals/tree/master/proposals/59%3Ausdc-psm) to add USDT when absent and swaps 10,000 micro-USDC into the Noble pool. [The IST test](test-ist.js) reconciles each opening reserve against its DCF bank credit and receipt, checks all eight mint limits and closing balances, then provisions the synthetic DCF wallet and checks its bank balances again.

For production input generation, authority, accounting evidence and recovery,
start at the [deployment README](../../../packages/fast-usdc-deploy/README.md).
