#!/usr/bin/env node
/**
 * @file Fund the fixture and submit the combined Fast USDC and IST wind-down.
 *
 * Usage: Run `./test.sh` in the a3p harness. See `README.md` for the fixture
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
import { readPsmBalances } from './ist-balances.js';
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
    const { children } = await agd
      .readOnly()
      .query(['vstorage', 'children', 'published.psm.IST']);
    if (!children.includes('USDT')) {
      await a3p.passCoreEvalProposal([
        {
          dir: 'fixture-usdt',
          name: 'add-usdt',
          bundles: [],
          evals: [{ permit: 'add-usdt-permit.json', script: 'add-usdt.js' }],
        },
      ]);
    }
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
      () =>
        agd
          .readOnly()
          .query(['vstorage', 'data', `published.${SEED_COMPLETION}`]),
      result =>
        Boolean(
          result &&
          typeof result === 'object' &&
          'value' in result &&
          result.value,
        ),
      'fixture setup completion',
      {
        maxRetries: 60,
        retryIntervalMs: 1_000,
        setTimeout: schedule,
        log: () => {},
      },
    );
    assert.equal(await vstorageKit.readPublished(SEED_COMPLETION), 'fulfilled');
    const openingPsms = await readPsmBalances(
      vstorageKit,
      agd.readOnly().query,
    );
    const noble = openingPsms.find(pool => pool.name === 'USDC');
    assert(
      noble && BigInt(noble.reserve) >= fixture.anchorSeed,
      'funded Noble USDC pool',
    );
    await write(
      new URL('./opening-psms.json', import.meta.url),
      JSON.stringify(openingPsms),
    );
    const opening = await captureBalances(fixture);
    const snapshot = harden({ ...opening, metrics: { ...opening.metrics } });
    mustMatch(snapshot, BalanceSnapshotShape, 'opening balances');
    const legible = toLegible(vstorageKit.marshaller.toCapData(snapshot));
    await write(openingBalancesUrl, `${JSON.stringify(legible, null, 2)}\n`);
    return openingPsms;
  };

  const openingPsms = await prepare();
  try {
    await evalBundles('submission');
  } catch (error) {
    // A long upgrade block can close the RPC connection while a3p polls the vote.
    // Re-read that proposal only. Retrying evalBundles would submit a second vote.
    const id = /^agd query gov proposal (\d+) -o json$/.exec(
      error.command,
    )?.[1];
    if (!id || !error.stderr?.includes('EOF')) throw error;
    const { query } = a3p.makeAgd({ execFileSync: run }).readOnly();
    const { proposal } = await retryUntilCondition(
      () => query(['gov', 'proposal', id]),
      result =>
        Boolean(
          result?.proposal?.status &&
          result.proposal.status !== 'PROPOSAL_STATUS_VOTING_PERIOD',
        ),
      'combined governance vote',
      { maxRetries: 60, retryIntervalMs: 1000, setTimeout: schedule },
    );
    assert.equal(proposal.title, 'Core eval of submission');
    assert.equal(proposal.status, 'PROPOSAL_STATUS_PASSED');
  }
  // Passage precedes execution. Wait for the upgrade blocks to commit before
  // starting either suite's bank and wallet queries.
  const { query } = a3p.makeAgd({ execFileSync: run }).readOnly();
  for (const { name } of openingPsms) {
    await retryUntilCondition(
      () => query(['vstorage', 'data', `published.psm.IST.${name}.settlement`]),
      result => Boolean(result?.value),
      `committed settlement for ${name}`,
      {
        maxRetries: 60,
        retryIntervalMs: 1000,
        setTimeout: schedule,
        log: () => {},
      },
    );
  }
};

await main();
