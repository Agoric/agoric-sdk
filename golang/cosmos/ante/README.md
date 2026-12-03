# Admission-bound message execution

A `vm.ControllerAdmissionMsg` may enter its public message-server method only
when its current scope has receipts for both inbound accounting and VM
admission, and the exact message occurrence is being dispatched in that scope.
Parent and nested scopes share the receipt types, but obtain fresh receipts by
running their own antehandlers.

## Receipt types and capabilities

The Cosmos SDK `baseapp/approval` package provides the generic mechanism:

- `NewReceiptType` creates an opaque type with a unique, non-zero-sized object
  identity, returning separate `Issuer` and `Verifier` capabilities.
- `issuer.Decorate(check, matches)` wraps a check and issues receipts when it calls
  its continuation. Reuse that decorated check in different loops to issue
  compatible receipts in each loop's own scope.
- `DecorateAnteHandler` snapshots the message occurrences and creates a fresh
  scope. It closes issuance when ante returns or panics, and seals the approval
  only when the entire chain succeeds. Sealed approvals are immutable.
- `RunMsgs` runs an antehandler in a fresh scope, then dispatches all message
  occurrences through a callback using the resulting context. It stops on the
  first error, returns no partial results, and closes unused approvals on return
  or panic. A nil dispatch runs ante only, as for CheckTx. Callers retain control
  of store branches, gas, authentication, result/event aggregation, and commits.
- `RunMsg` establishes the active dispatch for one local message occurrence and
  revokes it on return, error, or panic. An occurrence cannot dispatch twice with
  the same approval. Pending child approvals cannot outlive their parent dispatch.
- `Require` checks all supplied verifier types atomically and consumes the
  occurrence once. Missing, unrelated, zero, or nil verifiers fail without
  consuming any receipts. Copied requests and parent receipts do not match.

The VM policy owns two private issuers and their corresponding verifiers.
`NewInboundDecorator` uses the inbound issuer; `NewAdmissionDecorator` uses the VM
admission issuer. `vm.RequireControllerAdmission(ctx, msg)` closes over both
verifiers and requires their receipts together. Message servers receive no
issuance capability. There is no mutable verifier callback or receipt-type
registry to configure.

## Participating loops

BaseApp runs its raw antehandler and message dispatch through
`approval.RunMsgs`. `NewAnteHandler` builds the top-level chain; BaseApp supplies
its approval scope. Successful ante writes still commit separately from message
writes, so fees and account sequences retain their existing failure semantics.
CheckTx/ReCheckTx run ante only; simulation and delivery dispatch messages.

A nested loop can use the same helper with its own admission chain:

```go
checkedCtx, results, err := approval.RunMsgs(
    ctx, tx, simulate, loopAnte,
    func(msgCtx sdk.Context, msg sdk.Msg, index int) (*sdk.Result, error) {
        handler := router.Handler(msg)
        if handler == nil {
            return nil, sdkerrors.ErrUnknownRequest
        }
        return handler(msgCtx, msg)
    },
)
```

The helper supplies the approval and per-message dispatch scopes. The callback
must call the raw message handler, without wrapping it in `RunMsg` again. Its
index is local to this batch; it does not replace outer message provenance.
`checkedCtx` preserves ante context changes, but its approvals are closed when
`RunMsgs` returns. Callers can retain or discard store branches and aggregate
results/events according to their loop's transaction semantics.

`issuer.Decorate` wrappers can be reused across parent and child chains. Existing
callers that already bind their antehandler with `BindControllerAdmission` or
`approval.DecorateAnteHandler` are supported too. Manual loops can still use those
lower-level APIs with `RunMsg`.

Agoric configures authz, the ICA host, and local chain accounts before module,
IBC, or VM port registration with the same inbound and VM admission decorator
instances used by the parent chain. The loop behind
`MsgExec` preserves its grant-before-dispatch order: after each constituent's
grant check, it runs the shared helper for that constituent with the narrow
admission chain. Earlier constituents can still affect later grants. Context
changes, including the shared inbound budget, carry between constituents. Authz
does not repeat top-level signatures, sequence increments, or transaction fees.
Its existing `authz_msg_index` events and response data are preserved.

All three account keepers expose `WithAnteHandler` for this narrow admission
chain. Without it, they still create fresh scopes but issue no policy receipts.
Governance and other unaware loops continue to fail closed for protected messages
while ordinary Cosmos messages execute. A wrapper transaction can pass CheckTx
and fail when a protected inner message executes.

The ICA host and `x/vlocalchain` keep their existing atomic batch boundaries:

- ICA checks the channel, ICA account signer, and message allowlist before
  creating its batch cache. Admission and message dispatch run together inside
  that cache. Only a completely successful batch writes the cache. Its existing
  response aggregation and cache write before response marshalling remain intact.
- LCA performs stateless validation and account-signer authentication before its
  cache. Admission, message dispatch, and response unpacking all run inside the
  cache. An unpacking failure rolls back admission and message writes too. Its
  event propagation and final cache write remain at their existing boundaries.

Unlike BaseApp's independently committed transaction ante effects, neither account
loop commits admission effects separately from message effects. Simulation mode
is forwarded to admission while each loop retains its existing cache-write policy;
the enclosing caller controls persistence of simulated work.

## Shared inbound allowance

`BindControllerAdmission` establishes the outer transaction's inbound budget.
The inbound decorator also propagates a new budget when used directly with the
generic approval wrapper. Child contexts share this budget across fresh approval
scopes, including separate sibling loops. `maxInboundPerTx` therefore applies to
the whole outer transaction rather than resetting per nested batch.

The allowance is initialized lazily from the appropriate CheckTx or delivery
queue capacity. Reservations only decrease it. Priority messages retain their
existing exemption and leave the remaining ordinary allowance at zero when they
overflow it. Catching a later child ante failure does not replenish reservations;
SDK store-cache rollback does not undo the shared in-memory budget. Independent
outer transactions, CheckTx/ReCheckTx invocations, and simulations start fresh.

## Message-server boundary

Each public method for a `ControllerAdmissionMsg` must begin with:

```go
ctx := sdk.UnwrapSDKContext(goCtx)
if err := vm.RequireControllerAdmission(ctx, msg); err != nil {
    return nil, err
}
```

This precedes validation, charging, provisioning, store writes, and dispatch to
other modules. The guard returns `vm.ErrControllerAdmissionRequired` for missing,
mismatched, expired, or already consumed approvals. Type URLs, signers, serialized
contents, and `TxMsgIdxContextKey` alone do not establish admission. The helper's
local index does not overwrite the outer transaction's message provenance.

Internal wallet auto-provisioning and completion of a stored chunked bundle stay
inside helpers of the already admitted operation. They do not mint receipts or
require a second transaction approval. Simulation retains its existing tolerance
of VM admission refusal for gas estimation, while still requiring both protocol
receipts and enforcing inbound checks.

The proofs live only in execution contexts. There are no protobuf fields,
persistent records, parameters, or state migrations. This changes consensus
execution behavior and must activate at a coordinated chain upgrade.

Both `go.mod` and `go.work` replace Cosmos SDK and IBC Go with relative paths
to their companion checkouts. From `golang/cosmos`, run:

```sh
go test ./ante ./vm/... ./x/swingset/... ./x/vlocalchain/... ./app
go test github.com/cosmos/cosmos-sdk/baseapp/approval github.com/cosmos/cosmos-sdk/baseapp github.com/cosmos/cosmos-sdk/x/authz/keeper
```
