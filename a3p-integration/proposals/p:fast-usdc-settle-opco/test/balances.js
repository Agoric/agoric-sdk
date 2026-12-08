/** @file Assert real bank deltas after the settlement CoreEval proposal. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const denom =
  'ibc/FE98AAD68F02F03565E9FA39A5E627946699B2B07115889ED812D8BA639576A9';
const read = async name =>
  JSON.parse(await readFile(`${name}.json`, 'utf8')).balances;
const [before, after, opcoBefore, opcoAfter, poolBefore, poolAfter] =
  await Promise.all(
    [
      'settlement-before',
      'settlement-after',
      'opco-before',
      'opco-after',
      'pool-before',
      'pool-after',
    ].map(read),
  );
const usdc = coins => BigInt(coins.find(c => c.denom === denom)?.amount || '0');
assert(
  usdc(before) >= 12634742981n,
  'fixture must exercise a nonzero settlement',
);
assert.equal(usdc(after), 0n, 'settlement USDC must be empty');
assert.equal(
  usdc(opcoAfter) - usdc(opcoBefore),
  usdc(before),
  'OpCo must receive the entire starting settlement USDC',
);
assert.deepEqual(
  after.filter(c => c.denom !== denom),
  before.filter(c => c.denom !== denom),
  'other settlement assets must remain',
);
assert.deepEqual(poolAfter, poolBefore, 'pool bank balances must remain');
console.log(
  'Settlement emptied; OpCo received its full USDC balance; other assets and pool balances preserved.',
);
