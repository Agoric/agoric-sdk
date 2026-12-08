/** @file tests for sign-then-broadcast in the wind-down tool (AGO-1813) */
import test from 'ava';
import { createHash } from 'node:crypto';

import {
  signThenBroadcast,
  TxOutcomeError,
  txHashOf,
  type IncludedTx,
} from '../src/wind-down-tool/broadcast.ts';

const TX_BYTES = new Uint8Array([1, 2, 3, 4]);
const HASH = createHash('sha256').update(TX_BYTES).digest('hex').toUpperCase();

class CheckTxRejection extends Error {}

const makePowers = ({
  broadcast = async () => HASH,
  included = [{ code: 0, height: 7 }] as (IncludedTx | null)[],
}: {
  broadcast?: () => Promise<string>;
  included?: (IncludedTx | null)[];
} = {}) => {
  const events: string[] = [];
  let polls = 0;
  return {
    events,
    powers: {
      sign: async () => {
        events.push('sign');
        return TX_BYTES;
      },
      broadcastSync: async () => {
        events.push('broadcast');
        return broadcast();
      },
      isCheckTxRejection: (err: unknown) => err instanceof CheckTxRejection,
      getTx: async () => {
        events.push('getTx');
        const tx = included[Math.min(polls, included.length - 1)];
        polls += 1;
        return tx;
      },
      onSigned: (hash: string) => {
        events.push(`signed ${hash}`);
      },
      onBroadcast: async (hash: string) => {
        events.push(`reported ${hash}`);
      },
      delay: async () => {},
      pollIntervalMs: 1,
      inclusionTimeoutMs: 3,
    },
  };
};

test('txHashOf is the uppercase hex SHA-256 of the signed bytes', t => {
  t.is(txHashOf(TX_BYTES), HASH);
});

test('records the hash before broadcasting and reports it before inclusion', async t => {
  const { events, powers } = makePowers();
  const result = await signThenBroadcast(powers);
  t.deepEqual(result, { txHash: HASH, tx: { code: 0, height: 7 } });
  t.deepEqual(events, [
    'sign',
    `signed ${HASH}`,
    'broadcast',
    `reported ${HASH}`,
    'getTx',
  ]);
});

test('a CheckTx rejection is deterministic and is not reported', async t => {
  const { events, powers } = makePowers({
    broadcast: async () => {
      throw new CheckTxRejection('insufficient fees');
    },
  });
  const err = await t.throwsAsync(signThenBroadcast(powers), {
    instanceOf: TxOutcomeError,
    message: /rejected by CheckTx: insufficient fees/,
  });
  t.is(err?.txHash, HASH);
  t.is(err?.outcome, 'never');
  t.false(events.some(e => e.startsWith('reported')));
});

test('a failure on chain is deterministic, but was already reported', async t => {
  const { events, powers } = makePowers({
    included: [{ code: 11, height: 9, rawLog: 'out of gas' }],
  });
  const err = await t.throwsAsync(signThenBroadcast(powers), {
    instanceOf: TxOutcomeError,
    message: /failed on chain at height 9 \(code 11\): out of gas/,
  });
  t.is(err?.outcome, 'never');
  t.true(events.includes(`reported ${HASH}`));
});

test('an ambiguous broadcast error is reported, and inclusion still counts', async t => {
  const { events, powers } = makePowers({
    broadcast: async () => {
      throw Error('socket hang up');
    },
    included: [null, { code: 0, height: 8 }],
  });
  const result = await signThenBroadcast(powers);
  t.is(result.tx.height, 8);
  t.true(events.includes(`reported ${HASH}`));
});

test('never included: the outcome is unknown, with the hash', async t => {
  const { events, powers } = makePowers({
    broadcast: async () => {
      throw Error('timeout');
    },
    included: [null],
  });
  const err = await t.throwsAsync(signThenBroadcast(powers), {
    instanceOf: TxOutcomeError,
    message: /broadcast outcome unknown \(timeout\)/,
  });
  t.is(err?.txHash, HASH);
  t.is(err?.outcome, 'unknown');
  t.true(events.includes(`reported ${HASH}`));
});

test('a failed inclusion query is not taken as proof of anything', async t => {
  const { powers } = makePowers();
  let calls = 0;
  const result = await signThenBroadcast({
    ...powers,
    getTx: async () => {
      calls += 1;
      if (calls === 1) throw Error('RPC down');
      return { code: 0, height: 5 };
    },
  });
  t.is(result.tx.height, 5);
});
