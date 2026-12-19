/** @file tests for sign-then-broadcast and YDS follow-up in the wind-down tool (AGO-1813) */
import test from 'ava';
import { createHash } from 'node:crypto';

import {
  judgeActivity,
  NOT_INDEXED_TIMEOUT_MS,
} from '../src/wind-down-tool/activity.ts';
import {
  signThenBroadcast,
  TxRejectedError,
  txHashOf,
} from '../src/wind-down-tool/broadcast.ts';

const TX_BYTES = new Uint8Array([1, 2, 3, 4]);
const HASH = createHash('sha256').update(TX_BYTES).digest('hex').toUpperCase();

class CheckTxRejection extends Error {}

const makePowers = (broadcast: () => Promise<string> = async () => HASH) => {
  const events: string[] = [];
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
      onSigned: (hash: string) => {
        events.push(`signed ${hash}`);
      },
      onBroadcast: async (hash: string) => {
        events.push(`reported ${hash}`);
      },
    },
  };
};

test('txHashOf is the uppercase hex SHA-256 of the signed bytes', t => {
  t.is(txHashOf(TX_BYTES), HASH);
});

test('records the hash before broadcasting, then reports it', async t => {
  const { events, powers } = makePowers();
  t.deepEqual(await signThenBroadcast(powers), { txHash: HASH });
  t.deepEqual(events, [
    'sign',
    `signed ${HASH}`,
    'broadcast',
    `reported ${HASH}`,
  ]);
});

test('a CheckTx rejection is not reported', async t => {
  const { events, powers } = makePowers(async () => {
    throw new CheckTxRejection('insufficient fees');
  });
  const err = await t.throwsAsync(signThenBroadcast(powers), {
    instanceOf: TxRejectedError,
    message: /rejected by CheckTx: insufficient fees/,
  });
  t.is(err?.txHash, HASH);
  t.false(events.some(e => e.startsWith('reported')));
});

test('an ambiguous broadcast error is still reported', async t => {
  const { events, powers } = makePowers(async () => {
    throw Error('socket hang up');
  });
  const result = await signThenBroadcast(powers);
  t.is(result.txHash, HASH);
  t.is((result.broadcastError as Error).message, 'socket hang up');
  t.true(events.includes(`reported ${HASH}`));
});

const found = (data: object) => ({ status: 200, body: { data } });
const notFound = (code: string, message?: string) => ({
  status: 404,
  body: { code, message },
});

test('judgeActivity: a done flow releases the lock', t => {
  t.deepEqual(
    judgeActivity(found({ state: 'done', flow: { flowKey: 'flow2' } }), 0),
    { kind: 'done', flowKey: 'flow2' },
  );
});

test('judgeActivity: a running flow waits', t => {
  t.like(
    judgeActivity(found({ state: 'run', flow: { flowKey: 'flow2' } }), 0),
    {
      kind: 'waiting',
      flowKey: 'flow2',
    },
  );
  t.like(judgeActivity(found({ state: 'init' }), 0), { kind: 'waiting' });
});

test('judgeActivity: a failed flow needs attention', t => {
  t.like(
    judgeActivity(
      found({
        state: 'fail',
        error: 'GMP reverted',
        flow: { flowKey: 'flow3' },
      }),
      0,
    ),
    {
      kind: 'attention',
      flowKey: 'flow3',
      reason: 'flow3 failed: GMP reverted',
    },
  );
});

test('judgeActivity: a failure without a flow started nothing', t => {
  // e.g. startWindDown threw, or the transaction failed on chain
  t.like(judgeActivity(found({ state: 'fail', error: 'stale syncState' }), 0), {
    kind: 'never',
    reason: 'failed: stale syncState',
  });
  t.like(judgeActivity(notFound('ERR_TRANSACTION_REJECTED', 'out of gas'), 0), {
    kind: 'never',
    reason: 'rejected: out of gas',
  });
});

test('judgeActivity: not indexed yet waits, then needs attention', t => {
  t.like(judgeActivity(notFound('ERR_ACTIVITY_NOT_FOUND'), 60_000), {
    kind: 'waiting',
  });
  t.like(
    judgeActivity(
      notFound('ERR_ACTIVITY_NOT_FOUND'),
      NOT_INDEXED_TIMEOUT_MS + 1,
    ),
    { kind: 'attention', reason: 'not indexed by YDS after 10 minutes' },
  );
});

test('judgeActivity: another portfolio, or YDS trouble', t => {
  t.like(judgeActivity(notFound('ERR_PORTFOLIO_MISMATCH'), 0), {
    kind: 'attention',
  });
  t.like(judgeActivity({ status: 502 }, 0), { kind: 'waiting' });
  t.like(judgeActivity({ status: 0, body: { error: 'ECONNRESET' } }, 0), {
    kind: 'waiting',
  });
});
