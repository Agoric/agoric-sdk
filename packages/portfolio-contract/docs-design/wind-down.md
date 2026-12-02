# Return portfolio assets during YMax wind-down

An opt-in contract upgrade lets holders of the existing planner capability return
portfolio assets without an owner delegation or an enabled auto-feature. Operators
can claim rewards, swap them to USDC, withdraw principal, and transfer USDC to the
registered owner. Execute in batches and retry from fresh observations after each
flow settles.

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
The contract checks existing portfolio IDs, Cosmos ownership, and Agoric address
encoding; it cannot independently establish that YDS identified the right owner.
An incorrect association sends customer funds to the wrong account.

The mapping is incarnation configuration, not a conversion or a durable ownership
change. Repeat it on subsequent upgrades while Cosmos exits remain outstanding.
Do not include a portfolio already converted to EVM. `sourceAccountId` remains
unset for Cosmos portfolios; owners retain the existing verified conversion path.

## Submit and execute an exit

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
inspection before an exit.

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

```mermaid
sequenceDiagram
  %% Solid arrows are calls. Dashed arrows are replies or completion signals.
  %% Later execution is asynchronous; the returned flow key does not imply success.
  actor Operator
  participant Planner as Privileged planner capability
  participant Portfolio as portfolio
  participant Storage as vstorage
  participant Remote as RemoteAccount / EVM protocols
  participant LCA as LCAorch
  participant Owner as Registered owner

  Operator->>Planner: startWindDown(id, syncState, plan, observations)
  Planner->>Portfolio: startWindDown(syncState, plan, observations)
  opt Plan contains a reward swap
    Portfolio->>Portfolio: Read chain time and recheck syncState
  end
  Portfolio->>Portfolio: Check upgrade opt-in, routes, owner and latest flow
  Portfolio->>Portfolio: Bind operator evidence and reserve withdrawal flow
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
    Portfolio->>LCA: Return USDC to Agoric through the planned routes
    Portfolio->>LCA: send(registered Agoric address, USDC)
    LCA-->>Owner: USDC in Agoric bank account
  end
  Portfolio->>Storage: Publish outcome and finish flow
  Operator->>Storage: Read outcome before planning another submission
```

## Settlement and rollout

A claim, swap, or liquidity-constrained withdrawal can fail after earlier steps
have succeeded. Inspect actual holdings and transaction settlement before retrying;
do not replay a whole plan on the assumption it was atomic. A zero-minimum maximum
withdrawal does not guarantee funds for a later transfer: reconcile its proceeds
first. Dust may require another exact transfer or may be left deliberately.

This change adds no durable portfolio fields or new flow type. It uses the existing
`withdraw` flow and existing execution bindings. Existing invocations retain their
original arguments; only new wind-down invocations enable swaps through their flow
configuration. The new Agoric send route is reached only by a `-agoric` step.
Replay and interrupted-flow behavior still need validation with the release's
actual upgrade proposal and deployed contract version.

Dry-run on ymax0 before production: review the Cosmos owner mapping, exercise EVM
and Cosmos payouts, claim and swap rewards, test a partial exit/retry, and verify
both terminal flow status and recipient balances. Building the deployment proposal,
changing the UI, and shutting down services are separate operations. Customers
receiving USDC on Agoric need instructions to move it off-chain.
