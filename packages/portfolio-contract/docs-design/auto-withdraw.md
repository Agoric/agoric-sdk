# Automatic portfolio withdrawals

The planner can unwind EVM and Cosmos portfolios without waiting for an owner
transaction, and pay EVM owners at their authenticated source address.
An opt-in contract upgrade enables this authority on the existing planner
capability, independently of owner delegations and auto-features. Plans can claim
rewards, swap them to USDC, withdraw principal, and transfer USDC to the authenticated
EVM owner. Each submission uses an existing asynchronous rebalance, reward, or
withdrawal flow.
Plans may transfer between portfolio accounts and pay the owner, but no step may
deposit into an instrument. This restriction is checked before allocating a flow.

Part of the [YMax system design](DESIGN-BETA.md). Normal owner and
[delegated-agent operations](agent-delegation.md) keep their existing checks.

## Authority and upgrade inputs

Set `"features.windDown": true` in the contract's private upgrade arguments. The
default is false. The flag is logged at startup and published as `windDown` in the
contract's `features` vstorage record. This grants **every existing planner
capability holder** the new `startWindDown` operation for every portfolio; it
does not require the owner's consent or delegation. The public facet and
delegated-agent clients do not expose this operation. Review planner capability
custody before enabling it.

Cosmos-owned portfolios can unwind positions and claim or swap rewards into their
own accounts. Owner payouts require an EVM portfolio with an authenticated
`sourceAccountId`; Cosmos owners can use the existing owner-initiated EVM
conversion path to receive payouts through this operation.

### Recovery account for Cosmos-owned portfolios

Cosmos-owned portfolios can't be paid on Agoric: CCTP v1 burns on EVM chains have
stopped. The optional private argument `windDownRecoveryAccount`, a full CAIP-10
EVM account such as `eip155:42161:0x…`, lets `withdraw` wind-down flows of
portfolios without an EVM owner pay that account instead, for off-chain
reimbursement. Without it, those flows are rejected.

- Startup rejects an account that isn't `eip155`, is on an unsupported chain, or
  has a malformed address. The chain is part of the account because the
  recipient may be a smart wallet that exists on that chain only.
- The contract publishes it as `windDownRecoveryAccount` in its own vstorage
  record, next to `contractAccount`.
- Only `startWindDown` withdrawals can pay it: they bind each payout step to the
  recovery account, as a `recoveryPayout` execution binding. Owner-initiated
  flows never can, and portfolios with an EVM owner always pay their owner.
- A recovery payout `-R` comes only from the portfolio's own account `@R` on the
  recovery chain R. Funds elsewhere move there first through ordinary steps, such
  as CCTPv2 `@Base -> @Arbitrum` or CCTP `@noble -> @Arbitrum`; the account on R is
  created if needed.
- A `withdraw` is rejected while an owner transfer to EVM is pending, and the
  flow fails if the portfolio has an EVM owner when its movements are queued,
  as it starts executing. This is best effort: an owner transfer started after
  the flow, and completed once its movements are queued, doesn't stop the
  payout, even though account creation and earlier transfers run first. The
  recovery account is then paid for a portfolio that has an EVM owner, and the
  owner is reimbursed off-chain like other recovery payouts. A check just
  before the payout is sent, an extra call that only recovery payouts would
  make, would narrow that window; closing it would need coordination with the
  owner transfer.

The contract controller carries privateArgs forward to subsequent upgrades unless
overridden. To disable operator withdrawals, override `"features.windDown": false`.

## Submit a wind-down plan

Call the privileged planner's method:

```js
await E(planner).startWindDown(
  portfolioId,
  { policyVersion, rebalanceCount },
  'rebalance', // or 'claimRewards' or 'withdraw'
  { flow, order }, // a movement array is also accepted
  observations,  // optional for ordinary exact-amount movements
);
```

The caller selects the published flow type:

| Type | Allowed operations | Portfolios |
| --- | --- | --- |
| `rebalance` | Exit positions, move between portfolio accounts, claim and swap rewards | EVM and Cosmos |
| `claimRewards` | Claim and swap rewards only | EVM and Cosmos |
| `withdraw` | Rebalance operations plus a positive payout to the authenticated owner, or to the recovery account | EVM, or Cosmos with a recovery account |

Unlike other flows, a wind-down flow may start while the portfolio has a running
flow, so that a stuck flow doesn't block the exit. The wind-down tool checks for
active flows itself before starting one.

Only `withdraw` derives `toChain`, from `sourceAccountId` or else the recovery
account, and records the summed payout amount. Payout places are rejected in both other types. Every type rejects
instrument destinations, seats, and deposit places (`+Chain`, including
`+agoric`). Reward
claims and swaps require existing portfolio accounts, and instrument claims
require positions the portfolio holds.

The result is a flow key, **not a settlement receipt**. Follow published flow and
transaction statuses through completion. A new submission requires the previous
latest flow to have finished and the current policy version and rebalance count.
Older stuck flows retain the existing concurrency behavior and need operational
inspection before another withdrawal.

`observations` has the existing `PlanObservations` representation, including
`holdings`, `aaveClaims`, `compoundClaims`, `merklClaims`, and `oneInchSwaps` where
needed. Claims and swaps use the current evidence selectors by index. This path
accepts operator-supplied evidence without an attestor signature, allocation
mandate, or reward-budget check. Exact-amount transfers require no observations;
maximum/share withdrawals still require the raw holdings used to bind them.

Execution still uses configured distributors, pools, vaults, USDC, and routers.
Claims pay the portfolio's own RemoteAccount, the concrete per-portfolio chain
account from the system diagrams. Swaps retain protected-token, output-token,
minimum-output, slippage, and expiry checks. Router approvals are bounded and reset.
The contract reads chain time for swap binding and rechecks submission versions
after that asynchronous read.

EVM payouts go to the existing authenticated source address on its source chain.
A submitted plan cannot choose another recipient. Seat places are rejected because
this path has no user payout seat.

The [December 3 CCTPv1 incident thread](https://agoricopco.slack.com/archives/C08U1L00F0B/p1796336918376879)
reports zero EVM CCTPv1 burn limits. Use `detail.cctpVersion: 2n` for cross-chain
EVM transfers and verify current route availability before submitting a plan.
CCTPv2 here supports EVM-to-EVM transfers only; a route through Agoric still depends
on CCTPv1. Same-chain EVM payouts do not require CCTP.

```mermaid
sequenceDiagram
  %% Solid arrows are calls. Dashed arrows are replies or completion signals.
  %% Later execution is asynchronous; the returned flow key does not imply success.
  actor Operator
  participant Planner as Privileged planner capability
  participant Portfolio as portfolio
  participant Timer as Chain timer
  participant Storage as vstorage
  participant Remote as RemoteAccount / EVM protocols
  participant Owner as Authenticated EVM owner

  Operator->>Planner: startWindDown(id, syncState, type, plan, observations)
  Planner->>Portfolio: startWindDown(syncState, type, plan, observations)
  Portfolio->>Portfolio: Check opt-in, syncState, flow type and allowed places
  opt Plan contains a reward swap
    Portfolio->>Timer: getCurrentTimestamp()
    Timer-->>Portfolio: Chain timestamp
    Portfolio->>Portfolio: Recheck syncState
  end
  Portfolio->>Portfolio: Bind execution evidence
  Portfolio->>Portfolio: Check the latest flow has finished
  Portfolio->>Portfolio: Reserve selected flow type with its resolved plan
  Portfolio->>Storage: Publish flow and increment submission count
  Portfolio-->>Planner: flow key
  Planner-->>Operator: flow key
  opt EVM reward claims, swaps or principal withdrawals
    Portfolio->>Remote: Execute configured calls through GMP
    Remote-->>Portfolio: Resolve asynchronous transaction observations
  end
  opt Withdraw with a positive EVM owner payout
    Portfolio->>Remote: Transfer USDC to authenticated source owner
    Remote-->>Owner: USDC on source EVM chain
  end
  Portfolio->>Storage: Publish outcome and finish flow
  Operator->>Storage: Read outcome before planning another submission
```

## Settlement, retries, and upgrade behavior

A claim, swap, or liquidity-constrained withdrawal can fail after earlier steps
have succeeded. Inspect actual holdings and transaction settlement before retrying;
do not replay a whole plan on the assumption it was atomic. A zero-minimum maximum
withdrawal does not guarantee funds for a later transfer: reconcile its proceeds
first. Dust may require another exact transfer or may be left deliberately.

This change adds no durable portfolio fields or new flow type. A recovery payee
is recorded in the execution bindings of the flow that pays it. It uses the existing
`rebalance`, `claimRewards`, and `withdraw` flows and existing execution bindings.
Existing invocations retain their original arguments; new operator-initiated
flows enable swaps through their flow configuration. Replay and interrupted-flow behavior still need validation
with the release's actual upgrade proposal and deployed contract version.

Dry-run on ymax0 before production: exercise EVM payouts, claim and swap rewards,
test a partial exit/retry, and verify both terminal flow status and recipient
balances. Deployment-specific proposals and execution scripts are supplied separately.

Before processing portfolios, disable planner auto-rebalancing so it cannot
reinvest assets between partial withdrawals. This planner change and deployment
are separate from the contract upgrade. Keep the resolver and observation services
running until all transfers have settled.
