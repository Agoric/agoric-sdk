# Admission-bound message execution

A `vm.ControllerAdmissionMsg` may enter its public message-server method only
when both ante admission protocols approved that exact top-level message
occurrence and BaseApp is currently executing it.

`NewAnteHandler` installs `BindControllerAdmission` around the complete ante
chain. The wrapper snapshots the decoded message instances and creates fresh
transaction-local receipts. `NewInboundDecorator` records successful inbound
accounting; `NewAdmissionDecorator` records controller admission. Receipts become
usable only after the entire wrapped chain succeeds. Once sealed, their
approvals cannot change. Consuming a receipt also records that its occurrence
has executed.

The companion Cosmos SDK change gives each `BaseApp.runMsgs` handler invocation
a private execution scope. `baseapp.ConsumeTxMsgExecution` verifies the exact
request pointer and returns its top-level index once. BaseApp revokes even an
unconsumed scope when the handler returns, errors, or panics. Context copies
share consumption and revocation; a copied protobuf request has no authority.

At the beginning of each public method for a `ControllerAdmissionMsg`, call:

```go
ctx := sdk.UnwrapSDKContext(goCtx)
if err := vm.RequireControllerAdmission(ctx, msg); err != nil {
    return nil, err
}
```

This must precede validation, charging, provisioning, store writes, or dispatch
to any other module. The guard consumes the execution scope and ante receipt.
It returns `vm.ErrControllerAdmissionRequired` when either proof is absent,
mismatched, or already consumed. Type URLs, signers, serialized contents, and
`TxMsgIdxContextKey` alone do not establish admission.

Authz, ICA, LCA, governance, and future unaware dispatch loops cannot borrow an
outer message's scope or a sibling's receipt. They require no denylist or module
configuration. Their ordinary Cosmos messages continue to execute. A wrapper
transaction can pass CheckTx and then fail when its protected inner message
reaches the message server. Supporting protected messages through another loop
requires an explicit extension of the admission and execution protocols,
including inbound accounting and fee semantics.

The guard belongs on public message-server entries. Internal effects, such as
wallet auto-provisioning and completion of a stored chunked bundle, remain
internal helpers of the already admitted operation. They do not mint receipts
or require a second transaction admission.

CheckTx, ReCheckTx, simulation, and block execution each create fresh receipts.
CheckTx and ReCheckTx do not execute message handlers. Simulation retains the
existing behavior of tolerating controller admission refusal for gas estimation;
it still requires protocol participation and enforces inbound checks.

The proofs live only in execution contexts. There are no protobuf fields,
persistent records, parameters, or state migrations. This changes consensus
execution behavior and must activate at a coordinated chain upgrade.

Both `go.mod` and `go.work` currently replace Cosmos SDK with the relative path
to the companion checkout. From `golang/cosmos`, run:

```sh
go test ./ante ./vm/... ./x/swingset/... ./x/vlocalchain/... ./app
go test github.com/cosmos/cosmos-sdk/baseapp github.com/cosmos/cosmos-sdk/x/authz/keeper
```
