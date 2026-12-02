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

`NewAnteHandler` installs `BindControllerAdmission` around the top-level chain;
BaseApp dispatch delegates to `approval.RunMsg`. A nested loop can participate by
running its own decorated antehandler and using the same dispatch helper:

```go
checkedCtx, err := loopAnte(ctx, tx, simulate)
if err != nil {
    return err
}
for index, msg := range tx.GetMsgs() {
    if _, err := approval.RunMsg(checkedCtx, msg, index, router.Handler(msg)); err != nil {
        return err
    }
}
```

Construct `loopAnte` with `ante.BindControllerAdmission` (or the generic
`approval.DecorateAnteHandler`) around that loop's admission decorator chain.
The returned context must be propagated to dispatch. Reuse the same decorated
checks where their policy is appropriate. Each loop retains its existing signer
or account authentication; nested admission does not rerun top-level signatures,
sequence increments, or transaction fees.

Using the dispatch helper with inherited parent approvals does not authorize a
nested message. Running nested ante without establishing its dispatch does not
authorize it either. Authz, ICA, LCA, governance, and future unaware loops still
fail closed for protected messages, while their ordinary Cosmos messages
continue to execute. No existing nested loop is automatically opted in. A wrapper
transaction may pass CheckTx and fail when its protected inner message executes.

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

Both `go.mod` and `go.work` replace Cosmos SDK with the relative path to the
companion checkout. From `golang/cosmos`, run:

```sh
go test ./ante ./vm/... ./x/swingset/... ./x/vlocalchain/... ./app
go test github.com/cosmos/cosmos-sdk/baseapp/approval github.com/cosmos/cosmos-sdk/baseapp github.com/cosmos/cosmos-sdk/x/authz/keeper
```
