# Transfer Fast USDC settlement USDC to OpCo

BLD stakers are asked to authorize transferring the **entire execution-time USDC balance** of Fast USDC's settlement account to `agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h`. Verified replacement payments account for **97.58%** of the 8 December 2026 balance; approval asks stakers to trust OpCo's disposition of the remaining **2.42%**.

The CoreEval upgrades localchain before transferring. Older settlement accounts lack the `lastSequence` field used by MsgSend notifications; the compatibility fix retains their counters in a durable weak map. Without that fix, the transfer can occur and the CoreEval subsequently reject. Completion and bank balances must both be checked before any retry.

- CoreEval: [AGO-1844](https://linear.app/agoric/issue/AGO-1844/fast-usdc-build-core-eval-to-claim-settlement-balance).
- Accounting: [AGO-1840](https://linear.app/agoric/issue/AGO-1840/fast-usdc-account-for-dollar12k-stuck).
- Implementation: [settlement CoreEval](../src/settle-opco.core.js).
- Evidence: [24 matched replacement payments](settle-opco-payments.json).

## Accounting presented to stakers

| 8 December 2026, Agoric height 28647475 | USDC |
| --- | ---: |
| Settlement balance | 12,634.742981 |
| 24 matched historical replacement payments | 12,328.695796 |
| Unattributed remainder | 306.047185 |

During the April 2025 forwarding incident, customer funds reached settlement but delivery failed. Separate payments subsequently delivered the same amounts to the intended recipients. All 24 ledger entries match an original settlement receipt, an indexed `FORWARD_FAILED` record, a replacement payment and a successful IBC acknowledgement. Timeout refunds at the indexed failure height were located for 22 of 24; the two missing refund links are explicit in the JSON.

For the largest example, **5,006.962 USDC** reached settlement in [the original receipt](https://www.mintscan.io/agoric/tx/5997409EC69216D353603047D4BA582AD359D63B5F37759E84D9E924E8515B21), returned there after [a forwarding timeout](https://www.mintscan.io/agoric/tx/C9773B27CB37BB6BB004AB961698AA616C1F9A615DEAF7C143C2A73EE89427CC), and was separately delivered by [the replacement payment](https://www.mintscan.io/agoric/tx/F6E0999A74C880EA408B25AFA0DD41080CCF242D07339345DAD1BA7810A3BB31) with [a successful acknowledgement](https://www.mintscan.io/agoric/tx/31EE9C24A0A01F94EF5E7570246BB52ECB430CEB4F8255E366ED5D04B6787E49). The receipt and refund are the same principal, counted once.

The historical [reimbursement ledger](https://github.com/Agoric/agoric-private/issues/307#issuecomment-2887303757) associates these payments with OpCo; [Dean specified the recipient address](https://github.com/Agoric/agoric-private/issues/307#issuecomment-2887296009). Those provenance records require repository access. Twenty payments came from that address, and four from a separate GUI wallet; chain data alone does not prove beneficial ownership. Source EVM transaction identities come from the indexer, without independent decoding of the EVM receipts.

The **306.047185-USDC remainder is not a verified reimbursement claim**. Eight earlier failed forwards totaling 4.24 USDC and other nonterminal transactions need further reconciliation. The pool's separately reported **299.739207-USDC encumbrance** is a liability measure, not an allocation of settlement funds. This proposal sends the remainder to OpCo as an explicit governance disposition. It does not repay that pool liability. Prior reimbursement through another route has not been ruled out and must be checked before proposing this transfer.

## Upgrade before using the creator's transfer method

After awaiting the bundled localchain vat upgrade, the CoreEval upgrades Fast USDC. The a3p predecessor's deployed creator lacks `sendFromSettlementAccount()`, even though the method exists in SDK source. The builder therefore includes the Fast USDC contract bundle, following the existing Fast USDC upgrade builders. The CoreEval then calls `adminFacet.upgradeContract()` with that bundle and the kit's retained private arguments. An upgrade failure stops execution before the balance query or transfer. No contract source change is introduced here.

After upgrading, it discovers settlement through the public facet's `getStaticInfo()` and obtains the USDC denom and brand from Zoe's terms for that same instance. It queries the local Cosmos bank balance, then invokes the creator-only `sendFromSettlementAccount()` with that full amount and the fixed OpCo recipient.

```mermaid
sequenceDiagram
    %% Calls and returns show causal order; voting authorizes the later CoreEval.
    actor OpCo as Agoric OpCo
    actor Staker as BLD staker
    participant Gov as Chain governance
    participant Eval as Approved CoreEval
    participant Admin as Fast USDC admin facet
    participant FU as Fast USDC public and creator facets
    participant Zoe
    participant LC as Localchain / Cosmos bank
    OpCo->>Gov: Submit CoreEval and accounting
    Staker->>Gov: Review evidence and vote
    Gov->>Eval: Execute after proposal passes
    Eval->>LC: Upgrade localchain (preserve legacy account sequences)
    LC-->>Eval: Upgrade completed
    Eval->>Admin: upgradeContract(reviewed bundle ID, retained privateArgs)
    Admin-->>Eval: New contract incarnation
    Eval->>FU: getStaticInfo()
    FU-->>Eval: Settlement address
    Eval->>Zoe: getTerms(instance)
    Zoe-->>Eval: USDC denom and brand
    Eval->>LC: Query settlement USDC balance
    LC-->>Eval: Balance at query time
    Eval->>FU: sendFromSettlementAccount(fixed OpCo address, balance)
    FU->>LC: Send USDC from settlement to OpCo
    LC-->>FU: Send completed
    FU-->>Eval: Before and after account balances
```

The behavior manifest requests `fastUsdcKit`, `zoe`, `localchain`, `vatAdminSvc` and `vatStore`. The latter two authorize upgrading the localchain vat; the standard CoreEval loader also requests its bundle-installation powers. The artifact fixes both upgrade bundles and the destination; it accepts no recipient or principal override. A zero balance skips the transfer after upgrading. Upgrade, query or send failures reject evaluation; transfer completion is logged only after the send resolves.

The two upgrades and transfer are not transactional together: a later query/send failure leaves completed upgrades installed. Review both full upgrade bundles against the deployed versions, including retained state and in-flight flows, before submission. The package test upgrades a current fixture, while a3p exercises the older predecessor deployment; neither establishes compatibility with an independently changed mainnet deployment.

“Entire balance” means the amount returned by the execution-time query. Query and send are asynchronous: an intervening spend can make the send fail, and later deposits can remain. Re-evaluation repeats both upgrades, queries again and can send newly arrived funds; it is not a permanent shutdown or a recurring sweep. Other settlement assets, liquidity-pool assets and contract fees are outside this transfer.

## Validation

- **Quick boundary tests:** upgrade ordering and failure, retained private arguments, exact bigint amounts, fixed recipient, zero balance, malformed/wrong-asset responses, query/send failures and manifest/build wiring. Run `yarn ava test/settle-opco.test.js` in `packages/fast-usdc-deploy`.
- **SwingSet test under packages:** evaluates the generated proposal against the existing deployed-contract fixture and checks the bank query and creator-generated `MsgSend`. Run `yarn test` in the same package. Its bridges are mocked, so it does not establish bank deltas.
- **a3p integration:** [the settlement proposal](../../../a3p-integration/proposals/p:fast-usdc-settle-opco/README.md) seeds real bank USDC and BLD, executes the generated CoreEval through governance and checks the exact recipient increase, empty settlement USDC and preserved other settlement assets/pool balances. It does not reenact the historical cross-chain incident or verify ownership claims.

The a3p fixture wraps the generated behavior with a test-only fulfillment marker. It requires that marker after awaiting the full behavior, alongside the bank assertions; governance passage alone is insufficient. The unmodified predecessor-localchain proposal fails this completion assertion after sending funds. No completion marker or test storage authority is added to the production artifact.
