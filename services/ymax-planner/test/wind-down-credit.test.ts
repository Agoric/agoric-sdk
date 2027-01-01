/** @file tests for crediting recovery payouts to Agoric owners (AGO-1851) */
import test from 'ava';

import {
  compareCredits,
  creditMemo,
  isRecoveryPayout,
  parseCreditMemo,
  planCredits,
  type RecoveryPayout,
} from '../src/wind-down-tool/credit.ts';

const OWNER_A = 'agoric1a7vlnz6vmnk66yad9ydzrx0rmyrj3cnkj7qf0g';
const OWNER_B = 'agoric12wsywne726ya2e39g33969ppy9ce0w5hslsdx6';

const payouts: RecoveryPayout[] = [
  { portfolioKey: 'portfolio56', flowKey: 'flow3', amount: 1_021_707n },
  { portfolioKey: 'portfolio8', flowKey: 'flow9', amount: 5_000_000n },
  { portfolioKey: 'portfolio8', flowKey: 'flow7', amount: 15_257_603n },
];

test('memo round-trips', t => {
  const memo = creditMemo('ymax0', 'portfolio8', ['flow7', 'flow9']);
  t.is(memo, 'ymax0 wind-down recovery credit: portfolio8 flow7,flow9');
  t.deepEqual(parseCreditMemo(memo), {
    contract: 'ymax0',
    portfolioKey: 'portfolio8',
    flowKeys: ['flow7', 'flow9'],
  });
  t.is(
    parseCreditMemo('ymax0 wind-down recovery credit: portfolio8'),
    undefined,
  );
  t.is(parseCreditMemo('hello'), undefined);
});

test('isRecoveryPayout: done withdraws to the recovery chain only', t => {
  const flow = { type: 'withdraw', state: 'done', toChain: 'Base' };
  t.true(isRecoveryPayout(flow, 'Base'));
  t.false(isRecoveryPayout({ ...flow, state: 'run' }, 'Base'));
  t.false(isRecoveryPayout({ ...flow, state: 'fail' }, 'Base'));
  t.false(isRecoveryPayout({ ...flow, toChain: 'Arbitrum' }, 'Base'));
  t.false(isRecoveryPayout({ type: 'withdraw', state: 'done' }, 'Base'));
  t.false(isRecoveryPayout({ ...flow, type: 'rebalance' }, 'Base'));
});

test('planCredits: one credit per portfolio, flows in order', t => {
  const plan = planCredits({
    contract: 'ymax0',
    payouts,
    priorCredits: [],
    owners: {
      portfolio8: { address: OWNER_A, confirmed: true },
      portfolio56: { address: OWNER_B, confirmed: true },
    },
    balance: 100_000_000n,
  });
  t.deepEqual(plan.credits, [
    {
      portfolioKey: 'portfolio8',
      owner: OWNER_A,
      flowKeys: ['flow7', 'flow9'],
      amount: 20_257_603n,
      memo: 'ymax0 wind-down recovery credit: portfolio8 flow7,flow9',
      ready: true,
      flags: [],
    },
    {
      portfolioKey: 'portfolio56',
      owner: OWNER_B,
      flowKeys: ['flow3'],
      amount: 1_021_707n,
      memo: 'ymax0 wind-down recovery credit: portfolio56 flow3',
      ready: true,
      flags: [],
    },
  ]);
  t.is(plan.readyUusd, 21_279_310n);
  t.is(plan.owedUusd, 21_279_310n);
  t.deepEqual(plan.flags, []);
});

test('planCredits: flows already credited are not owed again', t => {
  const plan = planCredits({
    contract: 'ymax0',
    payouts,
    priorCredits: [
      {
        contract: 'ymax0',
        portfolioKey: 'portfolio8',
        flowKeys: ['flow7'],
        txHash: 'AA',
      },
      // Another instance's credit for the same portfolio id doesn't count.
      {
        contract: 'ymax1',
        portfolioKey: 'portfolio56',
        flowKeys: ['flow3'],
        txHash: 'BB',
      },
    ],
    owners: {
      portfolio8: { address: OWNER_A, confirmed: true },
      portfolio56: { address: OWNER_B, confirmed: true },
    },
    balance: 100_000_000n,
  });
  t.deepEqual(
    plan.credits.map(c => [c.portfolioKey, c.flowKeys, c.amount]),
    [
      ['portfolio8', ['flow9'], 5_000_000n],
      ['portfolio56', ['flow3'], 1_021_707n],
    ],
  );
});

test('planCredits: flags double and unexpected credits', t => {
  const plan = planCredits({
    contract: 'ymax0',
    payouts,
    priorCredits: [
      {
        contract: 'ymax0',
        portfolioKey: 'portfolio56',
        flowKeys: ['flow3'],
        txHash: 'AA',
      },
      {
        contract: 'ymax0',
        portfolioKey: 'portfolio56',
        flowKeys: ['flow3'],
        txHash: 'BB',
      },
      {
        contract: 'ymax0',
        portfolioKey: 'portfolio1',
        flowKeys: ['flow2'],
        txHash: 'CC',
      },
    ],
    owners: { portfolio8: { address: OWNER_A, confirmed: true } },
    balance: 100_000_000n,
  });
  t.deepEqual(plan.flags, [
    'portfolio56.flow3 credited twice: AA and BB',
    'portfolio1.flow2 was credited (CC) but is not a recovery payout',
  ]);
});

test('planCredits: an unconfirmed owner or a short balance holds a credit', t => {
  const plan = planCredits({
    contract: 'ymax0',
    payouts,
    priorCredits: [],
    owners: {
      portfolio8: { address: OWNER_A, confirmed: true },
      portfolio56: {
        address: OWNER_B,
        confirmed: false,
        reason: `the smart wallet ${OWNER_B} did not publish published.ymax0.portfolios.portfolio56`,
      },
    },
    balance: 20_000_000n,
  });
  t.deepEqual(
    plan.credits.map(c => [c.portfolioKey, c.ready, c.flags]),
    [
      [
        'portfolio8',
        false,
        [
          'the crediting account holds 20000000, short of this credit after 0 of earlier ones',
        ],
      ],
      [
        'portfolio56',
        false,
        [
          `owner not confirmed: the smart wallet ${OWNER_B} did not publish published.ymax0.portfolios.portfolio56`,
        ],
      ],
    ],
  );
  t.is(plan.readyUusd, 0n);
  t.is(plan.owedUusd, 21_279_310n);
});

test('compareCredits: owner, flows and amount must not change', t => {
  const fresh = planCredits({
    contract: 'ymax0',
    payouts,
    priorCredits: [],
    owners: {
      portfolio8: { address: OWNER_A, confirmed: true },
      portfolio56: { address: OWNER_B, confirmed: true },
    },
    balance: 100_000_000n,
  }).credits;
  t.deepEqual(compareCredits(fresh, fresh), []);
  const [p8, p56] = fresh;
  t.deepEqual(
    compareCredits(
      [
        { ...p8, owner: OWNER_B, amount: 1n },
        { ...p56, portfolioKey: 'portfolio57' },
      ],
      fresh,
    ),
    [
      `portfolio8: owner changed: ${OWNER_B} -> ${OWNER_A}`,
      'portfolio8: amount changed: 1 -> 20257603',
      'portfolio57: no longer owed',
    ],
  );
});
