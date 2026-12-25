# Recovery lock inputs

Each registered software-upgrade plan requires an embedded `<PLAN>.json` file. A file containing `{}` leaves the current lock state alone. A missing or invalid file fails validation. The exact plan name selects the policy during the upgrade. Release tagging identifies the upgrade version and environment variant in the plan name. List paths are relative to this directory.

A plan can reference any embedded JSON file under this directory with `{"policy":"path/to/policy.json"}`. The reference must be the entire plan object, and its target must contain a full policy. The main, devnet, Emerynet, and A3P upgrade plans select `production.json`, which uses `web3auth.txt`. `UNRELEASED_BASIC` and `UNRELEASED_REAPPLY` opt out. The tagged Go upgrade test registers the separate `RECOVERY_LOCK_TEST` fixture plan, which selects `test.json` and `test-web3auth.txt`. Every policy requires at least one fee payer.

The recovery address, fee payers, and every wallet-list row use the app's Bech32 account codec in ordinary builds. Builds tagged `recoverylock_test` append `test` to the app's prefix. Genesis export and import use the same policy codec. Transactions use the chain's normal account encoding.

`scripts/init-release.sh` renames the production plan file and checks the embedded policies against the renamed registry. Release validation checks either prefix for other plans and requires `agoric` for the designated production plan, which may explicitly opt out. Once an upgrade activates a lock, chain state holds its policy and expiry.
