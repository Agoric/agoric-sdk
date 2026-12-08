# Fast USDC deployment

CoreEval builders deploy and maintain Fast USDC through chain governance. See the [settlement disposition design and accounting](docs/settle-opco.md) for the proposed transfer to OpCo.

Run the settlement boundary tests from this directory:

```sh
yarn ava test/settle-opco.test.js
```

The [a3p settlement proposal](../../a3p-integration/proposals/p:fast-usdc-settle-opco/README.md) tests the transfer against a synthetic chain's bank balances.
