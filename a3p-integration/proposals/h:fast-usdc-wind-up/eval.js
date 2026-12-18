#!/usr/bin/env node
/**
 * @file Fund the fixture and submit the FastUSDC wind-down.
 *
 * Usage: Run `./eval.sh` in the a3p harness. See `README.md` for the fixture
 * inputs and outputs.
 */
import '@endo/init/debug.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import * as a3p from '@agoric/synthetic-chain';
import {
  LOCAL_CONFIG,
  makeVstorageKit,
  retryUntilCondition,
} from '@agoric/client-utils';
import { mustMatch } from '@endo/patterns';
import { BalanceSnapshotShape } from './accounting-files.js';
import { makeBalanceReader } from './balances.js';
import { fixture } from './fixture.js';
/* eslint-disable require-extensions/require-extensions -- evalBundles submits top-level .js files as CoreEvals. */
import { SEED_COMPLETION } from './seed-submission/eval-fast-usdc-seed-completion-paths.mjs';
import { toLegible } from './seed-submission/eval-fast-usdc-seed-config-marshal.mjs';
/* eslint-enable require-extensions/require-extensions */

const fundingUrl = new URL(
  './seed-submission/eval-fast-usdc-seed-funding.json',
  import.meta.url,
);

const main = async ({
  execFileSync: run = execFileSync,
  readFile: read = readFile,
  writeFile: write = writeFile,
  evalBundles = a3p.evalBundles,
  fetch: fetchUrl = fetch,
  setTimeout: schedule = setTimeout,
  chainId = a3p.CHAINID,
  openingBalancesUrl = new URL('./opening-balances.json', import.meta.url),
} = {}) => {
  const prepare = async () => {
    const agd = a3p.makeAgd({ execFileSync: run }).withOpts({
      keyringBackend: 'test',
    });
    const vstorageKit = makeVstorageKit({ fetch: fetchUrl }, LOCAL_CONFIG);
    const { readAccounts, captureBalances } = makeBalanceReader({
      query: agd.readOnly().query,
      vstorageKit,
    });
    const funding = JSON.parse(await read(fundingUrl, 'utf8'));
    const { settlementAccount, poolAccount } = await readAccounts();
    const transfers = [
      { address: settlementAccount, coins: funding.settlement },
      { address: poolAccount, coins: funding.pool },
      ...funding.holders,
    ];
    for (const { address, coins } of transfers) {
      const result = await agd.tx(
        ['bank', 'send', 'validator', address, coins],
        {
          chainId,
          from: 'validator',
          yes: true,
        },
      );
      assert.equal(result.code, 0, result.raw_log);
    }

    await evalBundles('seed-submission');
    await retryUntilCondition(
      () => vstorageKit.readPublished(SEED_COMPLETION),
      status => status === 'fulfilled',
      'fixture setup completion',
      {
        maxRetries: 60,
        retryIntervalMs: 1_000,
        setTimeout: schedule,
        log: () => {},
      },
    );
    const opening = await captureBalances(fixture);
    const snapshot = harden({ ...opening, metrics: { ...opening.metrics } });
    mustMatch(snapshot, BalanceSnapshotShape, 'opening balances');
    const legible = toLegible(vstorageKit.marshaller.toCapData(snapshot));
    await write(openingBalancesUrl, `${JSON.stringify(legible, null, 2)}\n`);
  };

  await prepare();
  await evalBundles('submission');
};

await main();
