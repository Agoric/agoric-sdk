import '@endo/init/debug.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { CHAINID, makeAgd } from '@agoric/synthetic-chain';
import {
  LOCAL_CONFIG,
  makeVstorageKit,
  retryUntilCondition,
} from '@agoric/client-utils';
import { fixture } from './fixture.js';
import { readPsmBalances } from './ist-balances.js';

test('IST reserves reach the DCF bank account before smart-wallet provisioning', async () => {
  const agd = makeAgd({ execFileSync }).withOpts({ keyringBackend: 'test' });
  const { query } = agd.readOnly();
  const storage = makeVstorageKit({ fetch }, LOCAL_CONFIG);
  const opening = JSON.parse(
    await readFile(new URL('./opening-psms.json', import.meta.url), 'utf8'),
  );
  const publishedWallet = async () => {
    const { children } = await query([
      'vstorage',
      'children',
      'published.wallet',
    ]);
    return children.includes(fixture.dcf);
  };
  assert.equal(await publishedWallet(), false);
  const retry = {
    maxRetries: 60,
    retryIntervalMs: 1000,
    setTimeout,
    log: () => {},
  };
  for (const { name, reserve, denom, bank } of opening) {
    const path = `psm.IST.${name}`;
    await retryUntilCondition(
      () => query(['vstorage', 'data', `published.${path}.settlement`]),
      result =>
        Boolean(
          result &&
          typeof result === 'object' &&
          'value' in result &&
          result.value,
        ),
      `DCF receipt for ${name}`,
      retry,
    );
    const receipt = await storage.readLatestHead(
      `published.${path}.settlement`,
    );
    assert.equal(receipt.address, fixture.dcf);
    const { anchorPoolBalance } = await storage.readLatestHead(
      `published.${path}.metrics`,
    );
    const { current } = await storage.readLatestHead(
      `published.${path}.governance`,
    );
    assert.equal(current.MintLimit.value.value, 0n, name);
    assert.equal(anchorPoolBalance.value, 0n, name);
    assert.equal(receipt.amount.brand, anchorPoolBalance.brand, name);
    assert.equal(receipt.amount.value, BigInt(reserve), name);
    const { balances } = await query(['bank', 'balances', fixture.dcf]);
    const credited = BigInt(
      balances.find(coin => coin.denom === denom)?.amount ?? '0',
    );
    assert.equal(credited - BigInt(bank), BigInt(reserve), name);
  }
  const settled = await readPsmBalances(storage, query);
  // Public BIP39 test vector; this key exists only in the synthetic keyring.
  const key = JSON.parse(
    execFileSync(
      'agd',
      [
        'keys',
        'add',
        'a3p-dcf',
        '--recover',
        '--keyring-backend=test',
        '--output',
        'json',
      ],
      {
        input:
          'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about\n',
        encoding: 'utf8',
      },
    ),
  );
  assert.equal(key.address, fixture.dcf);
  const send = async (args, from) => {
    const tx = await agd.tx(args, { from, chainId: CHAINID, yes: true });
    assert.equal(tx.code, 0, tx.raw_log);
  };
  await send(
    ['bank', 'send', 'gov1', fixture.dcf, '20000000ubld,10000000uist'],
    'gov1',
  );
  await send(
    ['swingset', 'provision-one', 'DCF', fixture.dcf, 'SMART_WALLET'],
    'a3p-dcf',
  );
  await retryUntilCondition(
    publishedWallet,
    exists => exists,
    'new DCF smart wallet',
    retry,
  );
  assert.deepEqual(await readPsmBalances(storage, query), settled);
});
