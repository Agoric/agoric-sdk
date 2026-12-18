# Repay FastUSDC LP principal and cap the OpCo payment

BLD stakers are asked to authorize **upgrading FastUSDC to withdrawal-only mode**, repaying outstanding LP principal first from **returned advances in the pool bank account** and then from **settlement**, and transferring **up to 12,335.103624 USDC** of the remaining settlement balance to `agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h`. Repayment credits the LP pool seat and clears encumbrance without minting shares or charging fees.

The [combined wind-down builder](../src/wind-down.build.js) embeds the approved FastLP holder list in the same governance evaluation. The CoreEval waits for settlement disposition before publishing the redemption service and executing LP refunds.

The accounting is backed by the [24 matched replacement payments](settle-opco-payments.json) and [five pool bank refunds](pool-bank-refunds.md).

## Accounting presented to stakers

| 8 December 2026, Agoric height 28647475 | USDC |
| --- | ---: |
| Settlement balance | 12,634.742981 |
| 24 matched historical replacement payments | 12,328.695796 |
| Settlement balance outside the replacement-payment ledger | 306.047185 |

Applying the 15 December pool encumbrance to that unchanged settlement balance gives:

| Proposed allocation | USDC |
| --- | ---: |
| Outstanding LP principal | 299.739207 |
| Repaid from returned principal in the pool bank account | 0.099850 |
| Repaid from settlement | 299.639357 |
| Settlement available after repayment | 12,335.103624 |
| Maximum settlement payment to OpCo | 12,335.103624 |

The proposal embeds the verified pool bank principal as `poolBankPrincipalUusdc: "99850"` and the OpCo cap as `opcoCapUusdc: "12335103624"`. The CoreEval credits the sweep against live outstanding principal before drawing the balance from settlement. It then pays OpCo the lesser of the live remaining settlement balance and the approved cap.

During the April 2025 forwarding incident, customer funds reached settlement but delivery failed. Separate payments subsequently delivered the same amounts to the intended recipients. All 24 ledger entries match an original settlement receipt, an indexed `FORWARD_FAILED` record, a replacement payment and a successful IBC acknowledgement. Timeout refunds at the indexed failure height were located for 22 of 24; the two missing refund links are explicit in the JSON.

For the largest example, **5,006.962 USDC** reached settlement in [the original receipt](https://www.mintscan.io/agoric/tx/5997409EC69216D353603047D4BA582AD359D63B5F37759E84D9E924E8515B21), returned there after [a forwarding timeout](https://www.mintscan.io/agoric/tx/C9773B27CB37BB6BB004AB961698AA616C1F9A615DEAF7C143C2A73EE89427CC), and was separately delivered by [the replacement payment](https://www.mintscan.io/agoric/tx/F6E0999A74C880EA408B25AFA0DD41080CCF242D07339345DAD1BA7810A3BB31) with [a successful acknowledgement](https://www.mintscan.io/agoric/tx/31EE9C24A0A01F94EF5E7570246BB52ECB430CEB4F8255E366ED5D04B6787E49). The receipt and refund are the same principal, counted once.

The [payment ledger](settle-opco-payments.json) records the on-chain evidence for all 24 payments. Twenty came from the proposed OpCo recipient address and four came from a second Agoric address. Source EVM transaction IDs come from the indexer.

Of the **306.047185 USDC** outside the replacement-payment ledger, the proposal uses **299.639357 USDC** to repay LP principal and includes the remaining **6.407828 USDC** in the OpCo cap for operating costs.

## Upgrade before using the creator's transfer method

The CoreEval upgrades Fast USDC with its retained private arguments and `withdrawalOnly: true`. This latches the deposit/borrow gate and installs the repayment operation on the creator facet. That facet uses the contract's existing pool bank and settlement account capabilities.

The creator withdraws the specified **0.099850 USDC** from `poolAccount` and credits it as principal repayment. It then reads the updated encumbrance and draws the remainder from settlement. Both repayments increase available LP cash and reduce encumbrance by the same amount, leaving shareWorth unchanged.

After repayment, the CoreEval discovers settlement through `getStaticInfo()`, obtains the USDC denom and brand from Zoe terms, and queries the remaining bank balance. It calls `sendFromSettlementAccount()` with the capped amount and the fixed OpCo recipient.

### Settlement disposition

#### Governance handoff

The proposal description identifies the FastUSDC upgrade and its target bundle ID, states the sweep amount and OpCo recipient and cap, and links to the accounting evidence. The generated script pins the bundle ID, sweep amount, and payout cap. The CoreEval code fixes the recipient, shown as `agoric1opco` in the diagrams. The proposal carries the script and permit in `evals`, which the keeper forwards to SwingSet in the `CORE_EVAL` action after passage. [Proposal fields](../../../golang/cosmos/proto/agoric/swingset/swingset.proto) · [Governance handoff](../../../golang/cosmos/x/swingset/keeper/proposal.go)

```mermaid
sequenceDiagram
    %% Solid arrows are calls or local assignments. Dashed arrows return values.
    %% Governance calls are schematic. Arguments show only the fields used here.
    actor Submitter as Proposal submitter
    actor Staker as BLD staker
    participant Gov as Chain governance
    participant Boot as Bootstrap CoreEval runner
    Submitter->>Submitter: accounting = {ledger: settle-opco-payments.json,<br/>matchedUSDC: 12328.695796, poolBankUSDC: 0.099850,<br/>settlementPrincipalUSDC: 299.639357}
    Submitter->>Submitter: poolBankPrincipalUusdc = "99850"
    Submitter->>Submitter: opcoCapUusdc = "12335103624"
    Submitter->>Submitter: opcoAddress = 'agoric1opco'
    Submitter->>Submitter: bundleID = FastUSDC contract bundle ID pinned by the builder
    Submitter->>Submitter: coreEval = {js_code, json_permits}<br/>pins bundleID, poolBankPrincipalUusdc, opcoCapUusdc,<br/>fixes opcoAddress
    Submitter->>Submitter: description = upgrade and bundleID, OpCo recipient and cap,<br/>accounting summary and ledger link
    Submitter->>Gov: submitProposal({description, evals: [coreEval]})
    Gov-->>Submitter: proposalId
    Staker->>Gov: listProposals()
    Gov-->>Staker: proposalId and description
    Staker->>Staker: choice = review(description and linked evidence)
    Staker->>Gov: vote(proposalId, choice)
    Gov->>Boot: CORE_EVAL({evals: [coreEval]})
```

#### Upgrade and repay principal

Bootstrap calls `settleForWindDown` in [`wind-down.core.js`](../src/wind-down.core.js). The resolved [`fastUsdcKit`](../src/start-fast-usdc.core.js) supplies the facets and the original `privateArgs`, including the deployed localchain and saved fee config.

```mermaid
sequenceDiagram
    %% Arguments show the fields used in this phase. Dashed arrows return values.
    participant Boot as Bootstrap CoreEval runner
    participant Eval as Settlement behavior
    participant Admin as Fast USDC admin facet
    participant Creator as Fast USDC creator facet
    participant Pool as Liquidity Pool
    participant Bank as poolAccount
    participant Account as Settlement account
    Boot->>Eval: settleForWindDown(<br/>{fastUsdcKit: {adminFacet, creatorFacet, privateArgs, ...}, ...},<br/>{bundleID, poolBankPrincipalUusdc: "99850", ...})
    Eval->>Eval: upgradeArgs = {...privateArgs, withdrawalOnly: true}
    Eval->>Admin: upgradeContract(bundleID, upgradeArgs)
    Admin-->>Eval: { incarnationNumber: 2 }
    Eval->>Creator: repayAdvancesForWindDown(99850n)
    Creator->>Creator: sweep = 0.099850 USDC
    Creator->>Creator: source = empty seat
    Creator->>Bank: withdraw(sweep)
    Bank-->>Creator: USDC payment
    Creator->>Creator: depositToSeat(source, {USDC: sweep}, {USDC: payment})
    Creator->>Pool: repay(source, {Principal: sweep, ...})
    Creator->>Pool: getEncumberedBalance()
    Pool-->>Creator: remaining = 299.639357 USDC
    Creator->>Account: withdraw(remaining)
    Account-->>Creator: USDC payment
    Creator->>Creator: depositToSeat(source, {USDC: remaining}, {USDC: payment})
    Creator->>Pool: repay(source, {Principal: remaining, ...})
    Creator-->>Eval: principal repaid
```

#### Pay OpCo

The same settlement behavior continues after repayment returns. It gets the instance, public facet, and creator facet from `fastUsdcKit`, and the cap from the proposal options. The public facet supplies the settlement address. The creator facet alone can send from the contract's settlement account and reads its balances before and after the send.

```mermaid
sequenceDiagram
    %% The balance query and deposit are schematic bank operations.
    %% The addresses, denom and balance are illustrative. Return shapes are abbreviated.
    participant Eval as Settlement behavior
    participant Public as Fast USDC public facet
    participant Creator as Fast USDC creator facet
    participant Account as Settlement account
    participant OpCo as OpCo bank account
    Eval->>Public: getStaticInfo()
    Public-->>Eval: { settlementAddress: 'agoric1settle' }
    Eval->>Account: queryBalance('agoric1settle', 'uusdc')
    Account-->>Eval: balance = { denom: 'uusdc', amount: '12335103624' }
    Eval->>Eval: amount = USDC Amount of min(BigInt(balance.amount), 12335103624n)<br/>= 12,335.103624 USDC
    opt Amount is nonzero
        Eval->>Creator: sendFromSettlementAccount('agoric1opco', amount)
        Creator->>Creator: recipient = chainHub.resolveAccountId('agoric1opco')
        Creator->>Account: send(recipient, amount)
        Account->>Account: coin = amountToCoin(amount)
        Note over OpCo: deposit(coin) represents an x/bank MsgSend credit
        Account->>OpCo: deposit(coin)
        Account-->>Creator: Send completed
        Creator-->>Eval: {before, after}
    end
```

The settlement behavior gets the FastUSDC facets through `fastUsdcKit`, the contract terms through `zoe`, and the bank query through the deployed `localchain`.

#### Redeem FastLP

After settlement succeeds, the settlement behavior resolves `fastUsdcSettlementComplete`. The refund behavior redeems the listed FastLP positions and credits USDC to their holders, subject to the minimum payout for each holder in the proposal.

## Failure modes

The phases commit separately. If a phase fails, completed effects remain in place and execution stops before the next phase. Any recovery uses the recorded results and live chain state to decide what action to authorize.

- **A withdrawal or principal credit fails.** Log the source account and amount before each withdrawal, then record the withdrawal result and the principal credited to the pool. Preserve any funded repayment seat and record its allocation for recovery.
- **The OpCo send fails or its outcome is unclear.** Log the settlement address, OpCo address, denom, amount, and pre-send balance before sending. Record the result and post-send balance when available. Reconcile an uncertain send against the bank records before deciding on recovery. LP refunds wait for confirmed settlement disposition.

## Validation

- Verify that the exact pool bank repayment reduces the settlement debit by the same amount and that the OpCo payment stays within the cap. Exercise a failed repayment and an uncertain OpCo send, and verify that execution stops and leaves enough information to reconcile the funds.
- Run the combined proposal against the accounting balances above. Check the pool bank, LP pool, settlement, and OpCo balance changes through LP redemption, including that the OpCo payment brings settlement USDC to zero in this scenario.
