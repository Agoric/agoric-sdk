/** @file Verify snapshot consistency, inventory reconciliation, and refund rounding bounds. */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';
import { AmountMath } from '@agoric/ertp';
import { makeRatio } from '@agoric/ertp/src/ratio.js';
import { withdrawCalc } from '@agoric/fast-usdc/src/pool-share-math.js';
import {
  boardSlottingMarshaller,
  makeBoardRemote,
} from '@agoric/internal/src/marshal/board-client-utils.js';
import { makeTestAddress } from '@agoric/orchestration/tools/make-test-address.js';
import {
  LP_DENOM,
  makeRefundInputs,
  readRefundSnapshot,
} from '../src/utils/refund-inputs.js';

/**
 * @import {Brand} from '@agoric/ertp';
 * @import {RefundSnapshot} from '../src/utils/refund-inputs.js';
 */
const USDC = /** @type {Brand<'nat'>} */ (
  /** @type {unknown} */ (makeBoardRemote({ boardId: 'boardUSDC' }))
);
const LP = /** @type {Brand<'nat'>} */ (
  /** @type {unknown} */ (makeBoardRemote({ boardId: 'boardLP' }))
);
const marshal = boardSlottingMarshaller();
const owner = (index, amount) => ({
  address: makeTestAddress(index),
  balance: { denom: LP_DENOM, amount: String(amount) },
});
const metricsValue = (
  numerator = 1001n,
  denominator = 1001n,
  encumbered = 50n,
) => ({
  encumberedBalance: AmountMath.make(USDC, encumbered),
  shareWorth: makeRatio(numerator, USDC, denominator, LP),
  ...Object.fromEntries(
    ['totalBorrows', 'totalRepays', 'totalPoolFees', 'totalContractFees'].map(
      key => [key, AmountMath.makeEmpty(USDC)],
    ),
  ),
});
const metricsResponse = metrics => ({
  value: JSON.stringify({
    blockHeight: '90',
    values: [JSON.stringify(marshal.toCapData(harden(metrics)))],
  }),
});
/**
 * Create a fully banked pool snapshot with two holders.
 * @returns {RefundSnapshot}
 */
const snapshot = () => ({
  chainId: 'agoric-test',
  height: '100',
  blockTime: '2026-12-15T00:00:00Z',
  metrics: metricsResponse(metricsValue()),
  supply: { denom: LP_DENOM, amount: '1000' },
  owners: [owner(1, 600), owner(2, 400)],
});

test('generate all holders, retain encumbrance, and make valuations reviewable', t => {
  const input = snapshot();
  const { refunds, report } = makeRefundInputs(input);
  t.is(refunds.length, 2);
  t.deepEqual(
    refunds.find(row => row.address === owner(1, 0).address),
    {
      address: owner(1, 0).address,
      shares: '600',
      minimum: '598',
    },
  );
  t.is(report.encumberedMicroUSDC, '50');
  t.is(report.inferredAvailableMicroUSDC, '950');
  t.is(report.roundingAllowanceMicroUSDC, '2');
  t.deepEqual(report.snapshot, input);
  t.deepEqual(
    makeRefundInputs({ ...input, owners: [...input.owners].reverse() }).refunds,
    refunds,
  );
});

test('preserve amounts beyond Number precision', t => {
  const value = 9007199254740993123n;
  const input = snapshot();
  input.owners = [owner(1, value)];
  input.supply.amount = String(value);
  input.metrics = metricsResponse(
    metricsValue(2n * (value + 1n), value + 1n, 0n),
  );
  t.deepEqual(makeRefundInputs(input).refunds, [
    {
      address: owner(1, 0).address,
      shares: String(value),
      minimum: String(2n * value - 1n),
    },
  ]);
});

for (const { name, mutate, message } of [
  {
    name: 'missing holder',
    mutate: s => {
      s.owners.pop();
    },
    message: /holder sum/,
  },
  {
    name: 'non-bank shares',
    mutate: s => {
      s.supply.amount = '999';
    },
    message: /outstanding shares/,
  },
  {
    name: 'duplicate holder',
    mutate: s => {
      s.owners[1].address = s.owners[0].address;
    },
    message: /duplicate holder/,
  },
  {
    name: 'bad address',
    mutate: s => {
      s.owners[0].address = 'agoric1invalid';
    },
    message: /checksum|character/i,
  },
  {
    name: 'zero shares',
    mutate: s => {
      s.owners[0].balance.amount = '0';
    },
    message: /positive integer/,
  },
  {
    name: 'wrong denom',
    mutate: s => {
      s.owners[0].balance.denom = 'other';
    },
    message: /holder denom/,
  },
  {
    name: 'future metrics',
    mutate: s => {
      s.height = '89';
    },
    message: /newer than snapshot/,
  },
]) {
  test(`reject ${name} without producing refund inputs`, t => {
    const input = snapshot();
    mutate(input);
    t.throws(() => makeRefundInputs(input), { message });
  });
}

test('reject a dust position rather than silently omit it or generate a zero minimum', t => {
  const input = snapshot();
  input.owners = [owner(1, 1), owner(2, 999)];
  t.throws(() => makeRefundInputs(input), { message: /too small/ });
});

test('minimums cover rounding in every redemption order', t => {
  const input = snapshot();
  input.owners = [owner(1, 333), owner(2, 444), owner(3, 223)];
  input.metrics = metricsResponse(metricsValue(1502n, 1001n, 0n));
  const { refunds } = makeRefundInputs(input);
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  for (const order of orders) {
    let shareWorth = makeRatio(1502n, USDC, 1001n, LP);
    for (const index of order) {
      const row = refunds[index];
      const post = withdrawCalc(
        shareWorth,
        {
          give: { PoolShare: AmountMath.make(LP, BigInt(row.shares)) },
          want: { USDC: AmountMath.make(USDC, BigInt(row.minimum)) },
        },
        { USDC: AmountMath.make(USDC, shareWorth.numerator.value - 1n) },
      );
      shareWorth = post.shareWorth;
    }
    t.is(shareWorth.denominator.value, 1n);
  }
});

test('read every page at the selected height, escaping pagination keys', async t => {
  const input = snapshot();
  let pages = 0;
  const result = await readRefundSnapshot(async (path, height) => {
    if (path.endsWith('/latest'))
      return {
        data: {
          block: {
            header: {
              chain_id: input.chainId,
              height: input.height,
              time: input.blockTime,
            },
          },
        },
        height: '100',
      };
    t.is(height, '100');
    if (path.includes('poolMetrics'))
      return { data: input.metrics, height: '100' };
    if (path.includes('supply/'))
      return { data: { amount: input.supply }, height: '100' };
    pages += 1;
    if (pages === 2) t.true(path.endsWith('pagination.key=a%2Fb%2B%3D'));
    return {
      data: {
        denom_owners: [input.owners[pages - 1]],
        pagination: { next_key: pages === 1 ? 'a/b+=' : null },
      },
      height: '100',
    };
  });
  t.deepEqual(result, input);
  t.is(pages, 2);
});

test('reject API responses that ignore snapshot height', async t => {
  await t.throwsAsync(
    readRefundSnapshot(async path =>
      path.endsWith('/latest')
        ? {
            data: {
              block: {
                header: { chain_id: 'test', height: '100', time: 'now' },
              },
            },
            height: '100',
          }
        : { data: {}, height: '101' },
    ),
    { message: /height mismatch/ },
  );
});

test('reject a repeated pagination key rather than looping or omitting holders', async t => {
  const input = snapshot();
  await t.throwsAsync(
    readRefundSnapshot(async path => {
      if (path.endsWith('/latest'))
        return {
          data: {
            block: {
              header: {
                chain_id: input.chainId,
                height: input.height,
                time: input.blockTime,
              },
            },
          },
          height: '100',
        };
      if (path.includes('poolMetrics'))
        return { data: input.metrics, height: '100' };
      if (path.includes('supply/'))
        return { data: { amount: input.supply }, height: '100' };
      return {
        data: { denom_owners: [], pagination: { next_key: 'same' } },
        height: '100',
      };
    }),
    { message: /repeated holder pagination key/ },
  );
});
