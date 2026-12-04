# Automatic portfolio withdrawals

The planner can initiate withdrawals without waiting for an owner transaction.
An opt-in contract upgrade enables this authority on the existing planner
capability, independently of owner delegations and auto-features. Plans can claim
rewards, swap them to USDC, withdraw principal, and transfer USDC to the registered
owner. Each submission uses the existing asynchronous withdrawal flow.
Plans may transfer between portfolio accounts and pay the owner, but no step may
deposit into an instrument. This restriction is checked before allocating a flow.

Part of the [YMax system design](DESIGN-BETA.md). Normal owner and
[delegated-agent operations](agent-delegation.md) keep their existing checks.

## Authority and upgrade inputs

Set `windDown: true` in the contract's private upgrade arguments. The default is
false. This grants **every existing planner capability holder** the new
`startWindDown` operation for every portfolio; it does not require the owner's
consent or delegation. The public facet and delegated-agent clients do not expose
this operation. Review planner capability custody before enabling it.

For Cosmos portfolios, also supply `windDownAgoricOwners`, a record from decimal
portfolio ID to owner Agoric bank address, for example:

```js
{
  windDown: true,
  windDownAgoricOwners: {
    '12': 'agoric1...', // replace with a real, checksummed owner address
  },
}
```

Obtain and independently review this association from the ymax data service (YDS).
The contract checks existing portfolio IDs and Agoric address encoding; it cannot
independently establish that YDS identified the right owner. Cross-check each YDS
association against that wallet's on-chain portfolio records before deployment.
An incorrect association sends customer funds to the wrong account.

The contract controller carries privateArgs forward to subsequent upgrades unless
overridden. The owner mapping is incarnation configuration, not a durable ownership
change or an EVM conversion. An inherited entry whose portfolio has since converted
to EVM is validated, ignored for Agoric payouts, and logged at startup; it does not
block the upgrade. The runtime recipient lookup also ignores that entry whenever
the portfolio has a `sourceAccountId`. Unknown portfolio IDs and malformed addresses
still fail validation, including addresses in converted portfolios' entries.

Owners retain the existing verified EVM conversion path. `sourceAccountId` remains
unset while a portfolio is Cosmos-owned. A later upgrade may correct or extend the
mapping. To disable operator withdrawals, override both `windDown: false` and
`windDownAgoricOwners: {}` so the inherited table is cleared too.

## Submit a withdrawal plan

Call the privileged planner's method:

```js
await E(planner).startWindDown(
  portfolioId,
  { policyVersion, rebalanceCount },
  { flow, order }, // a movement array is also accepted
  observations,  // optional for ordinary exact-amount movements
);
```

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
Cosmos payouts use `@agoric -> -agoric`: the contract's Agoric local chain account
(LCAorch) sends USDC to the upgrade-registered Agoric address. A submitted plan
cannot choose another bank recipient. Seat places are rejected because this path
has no user payout seat. `-agoric` is not available in normal owner or agent flows.

**Cosmos route limitation:** the [December 3 CCTPv1 incident thread](https://agoricopco.slack.com/archives/C08U1L00F0B/p1796336918376879)
reports that Circle set EVM CCTPv1 burn limits to zero. The existing EVM-to-Agoric
route depends on CCTPv1 through Noble; CCTPv2 here supports EVM-to-EVM transfers
only. While those limits remain zero, this upgrade cannot return EVM-held funds
to Cosmos owners. The owner table fixes the recipient, not the missing route.
USDC already on Agoric can still use `@agoric -> -agoric`; funds on Noble require
a separately verified IBC route to Agoric.

Owner-initiated EVM conversion establishes an authenticated EVM payout destination;
subsequent exits must use available EVM routes, with `detail.cctpVersion: 2n` for
cross-chain EVM transfers. Do not submit EVM-to-Agoric legs while CCTPv1 is blocked.
For owners who do not convert, recovery remains unresolved. A recovery address or
manual compensation requires a separate decision; this upgrade does not authorize
redirecting their payouts to an operator-controlled EVM address.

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
  participant LCA as LCAorch
  participant Owner as Registered owner

  Operator->>Planner: startWindDown(id, syncState, plan, observations)
  Planner->>Portfolio: startWindDown(syncState, plan, observations)
  Portfolio->>Portfolio: Check opt-in, syncState, no instrument destinations and owner
  opt Plan contains a reward swap
    Portfolio->>Timer: getCurrentTimestamp()
    Timer-->>Portfolio: Chain timestamp
    Portfolio->>Portfolio: Recheck syncState
  end
  Portfolio->>Portfolio: Bind execution evidence, reject seats and validate routes
  Portfolio->>Portfolio: Check the latest flow has finished
  Portfolio->>Portfolio: Reserve withdrawal flow with its resolved plan
  Portfolio->>Storage: Publish flow and increment submission count
  Portfolio-->>Planner: flow key
  Planner-->>Operator: flow key
  opt EVM reward claims, swaps or principal withdrawals
    Portfolio->>Remote: Execute configured calls through GMP
    Remote-->>Portfolio: Resolve asynchronous transaction observations
  end
  alt EVM portfolio
    Portfolio->>Remote: Transfer USDC to authenticated source owner
    Remote-->>Owner: USDC on source EVM chain
  else Cosmos portfolio
    Note over Portfolio,LCA: EVM-to-Agoric leg blocked while CCTPv1 burn limits are zero
    Portfolio->>LCA: Return USDC to Agoric through the planned routes
    Portfolio->>LCA: send(registered Agoric address, USDC)
    LCA-->>Owner: USDC in Agoric bank account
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

This change adds no durable portfolio fields or new flow type. It uses the existing
`withdraw` flow and existing execution bindings. Existing invocations retain their
original arguments; new operator-initiated withdrawals enable swaps through their flow
configuration. The new Agoric send route is reached only by a `-agoric` step.
Replay and interrupted-flow behavior still need validation with the release's
actual upgrade proposal and deployed contract version.

Dry-run on ymax0 before production: review the Cosmos owner mapping, exercise EVM
and Cosmos payouts, claim and swap rewards, test a partial exit/retry, and verify
both terminal flow status and recipient balances. Deployment-specific proposals and
execution scripts are supplied separately.

Before processing portfolios, disable planner auto-rebalancing so it cannot
reinvest assets between partial withdrawals. This planner change and deployment
are separate from the contract upgrade. Keep the resolver and observation services
running until all transfers have settled.

Cosmos payouts receive Noble USDC on Agoric. Complete those payouts and customers'
onward transfers well before **January 12, 2027**, when Circle will pause the Noble
USDC contract and CCTP routes. See [Circle's Noble USDC retirement schedule](https://www.circle.com/blog/circle-is-discontinuing-support-for-usdc-and-cctp-v1-on-noble).
The reported CCTPv1 burn-limit restriction already blocks EVM-to-Agoric transfers;
January 12 is not a usable-route guarantee. Verify current limits, remaining routes,
and available liquidity before each rollout batch.
