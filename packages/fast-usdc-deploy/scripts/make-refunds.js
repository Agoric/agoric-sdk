#!/usr/bin/env node
/** @file Generate refunds.json and its source snapshot from an Agoric REST API. */
import '@endo/init';
import { unlink, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  makeRefundInputs,
  readRefundSnapshot,
} from '../src/utils/refund-inputs.js';

const { values } = parseArgs({
  options: {
    api: { type: 'string' },
    out: { type: 'string', default: 'refunds.json' },
  },
});
if (!values.api)
  throw Error('Use --api <Agoric REST API URL> [--out refunds.json]');
const api = new URL(values.api);
if (!['https:', 'http:'].includes(api.protocol))
  throw Error('Expected HTTP(S) API URL');

const snapshot = await readRefundSnapshot(async (path, height) => {
  const response = await fetch(new URL(path, api), {
    headers: height ? { 'x-cosmos-block-height': height } : {},
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw Error(`${path}: HTTP ${response.status}`);
  return {
    data: await response.json(),
    height: response.headers.get('x-cosmos-block-height'),
  };
});
const { refunds, report } = makeRefundInputs(snapshot);
const output = values.out || assert.fail('missing output filename');
// Exclusive creation prevents accidentally replacing already reviewed inputs.
await writeFile(output, `${JSON.stringify(refunds, null, 2)}\n`, {
  flag: 'wx',
});
try {
  await writeFile(
    `${output}.snapshot.json`,
    `${JSON.stringify({ api: api.href, ...report }, null, 2)}\n`,
    { flag: 'wx' },
  );
} catch (cause) {
  await unlink(output);
  throw cause;
}
console.log(
  `Wrote ${refunds.length} refunds to ${values.out} from ${snapshot.chainId} height ${snapshot.height}.`,
);
console.log(`Source and valuations: ${values.out}.snapshot.json`);
console.log(
  `Outstanding advances: ${report.encumberedMicroUSDC} micro-USDC; the current refund core-eval requires zero at execution.`,
);
