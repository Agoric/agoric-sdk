/** @file tests for the wind-down tool's payout (withdraw) phase (AGO-1813) */
import test from 'ava';

import {
  allowRunningFlows,
  BLD_PER_STEP_UBLD,
  DUST_OVERRIDE_THRESHOLDS,
  type ChainConditions,
} from '../src/wind-down-tool/exit-phase.ts';
import { checkGas } from '../src/wind-down-tool/gas-gate.ts';
import {
  compareWithConfirmed,
  stepChains,
} from '../src/wind-down-tool/submission.ts';
import { swapKey } from '../src/wind-down-tool/swap-phase.ts';
import {
  planWithdrawPhase,
  type WithdrawPlanArgs,
} from '../src/wind-down-tool/withdraw-phase.ts';

const usd = (x: number) => BigInt(Math.round(x * 1e6));

const okChain = (stepGasUsd = 0.02): ChainConditions => ({
  gas: checkGas('Ethereum', 150_000_000n),
  stepGasUusd: usd(stepGasUsd),
});
const spikedChain = (stepGasUsd = 0.02): ChainConditions => ({
  gas: checkGas('Ethereum', 10n ** 12n),
  stepGasUusd: usd(stepGasUsd),
});

const OWNER = '0x1111111111111111111111111111111111111111';
const status = (
  extra: Partial<WithdrawPlanArgs['status']> = {},
): WithdrawPlanArgs['status'] => ({
  positionKeys: [],
  policyVersion: 3,
  rebalanceCount: 7,
  sourceAccountId: `eip155:42161:${OWNER}`,
  flowsRunning: {},
  accountIdByChain: {},
  ...extra,
});

const cctpV2Min = (src: string, dest: string) =>
  src === dest || src === 'Avalanche' ? undefined : usd(1);

const plan = (args: Partial<WithdrawPlanArgs> = {}) =>
  planWithdrawPhase({
    portfolioKey: 'portfolio42',
    status: status(),
    balances: {},
    rewardTokens: [],
    cosmosCash: {},
    chains: {
      Arbitrum: okChain(),
      Base: okChain(),
      Ethereum: okChain(0.5),
      Optimism: okChain(0.5),
      Avalanche: okChain(),
    },
    payoutChain: 'Arbitrum',
    cctpV2Min,
    ...args,
  });

test('pays out the payout chain account alone', t => {
  const p = plan({ balances: { '@Arbitrum': usd(50), '@Base': 0n } });
  t.is(p.type, 'withdraw');
  t.deepEqual(p.syncState, { policyVersion: 3, rebalanceCount: 7 });
  t.deepEqual(p.steps, [
    {
      src: '@Arbitrum',
      dest: '-Arbitrum',
      amount: usd(50),
      fee: BLD_PER_STEP_UBLD,
    },
  ]);
  t.is(p.order, undefined);
  t.is(p.moveUusd, usd(50));
  t.true(p.ready);
});

test('moves other chains by CCTPv2, then pays out the total', t => {
  const p = plan({
    balances: {
      '@Arbitrum': usd(50),
      '@Base': usd(20),
      // dust: under $1 on a chain that is not the payout chain
      '@Ethereum': usd(0.9),
      // dust: under 10x a $0.50 transfer
      '@Optimism': usd(3),
      // no CCTPv2 route
      '@Avalanche': usd(4),
    },
  });
  t.deepEqual(p.steps, [
    {
      src: '@Base',
      dest: '@Arbitrum',
      amount: usd(20),
      fee: BLD_PER_STEP_UBLD,
      detail: { cctpVersion: 2n },
    },
    {
      src: '@Arbitrum',
      dest: '-Arbitrum',
      amount: usd(70),
      fee: BLD_PER_STEP_UBLD,
    },
  ]);
  t.deepEqual(p.order, [[1, [0]]]);
  t.is(p.moveUusd, usd(70));
  const action = (place: string) =>
    p.decisions.find(d => d.place === place)?.action;
  t.is(action('@Base'), 'transfer');
  t.is(action('@Arbitrum'), 'payout');
  t.is(action('@Ethereum'), 'dust');
  t.is(action('@Optimism'), 'dust');
  t.is(action('@Avalanche'), 'report-only');
  t.true(p.flags.some(f => f.includes('CCTP transfers from Base')));
  t.deepEqual(stepChains(p.steps[0]), ['Base', 'Arbitrum']);
  t.deepEqual(stepChains(p.steps[1]), ['Arbitrum', 'Arbitrum']);
});

test('a chain with positions still counts toward its total', t => {
  // $2 of cash alone is under the $2.40 chain minimum, but the chain holds more.
  const p = plan({
    balances: { '@Base': usd(2), Aave_Base: usd(0.5) },
    status: status({ positionKeys: ['Aave_Base'] }),
    allowNonCash: true,
    thresholds: { ...DUST_OVERRIDE_THRESHOLDS, minChainUusd: usd(2.4) },
  });
  t.deepEqual(
    p.steps.map(s => `${s.src}->${s.dest} ${s.amount}`),
    [`@Base->@Arbitrum ${usd(2)}`, `@Arbitrum->-Arbitrum ${usd(2)}`],
  );
});

test('holds back a payout while non-cash holdings remain', t => {
  const args: Partial<WithdrawPlanArgs> = {
    status: status({
      positionKeys: ['Aave_Arbitrum', 'Compound_Base', 'USDN'],
    }),
    balances: {
      '@Arbitrum': usd(50),
      Aave_Arbitrum: usd(5),
      // dust positions don't count
      Compound_Base: 50n,
      // unread positions do
      USDN: undefined,
    },
  };
  const held = plan(args);
  t.deepEqual(held.steps, []);
  const payout = held.decisions.find(d => d.place === '@Arbitrum');
  t.is(payout?.action, 'deferred');
  t.regex(payout?.reason ?? '', /--allow-non-cash/);
  t.deepEqual(
    held.decisions
      .filter(d => d.reason?.endsWith('not cash'))
      .map(d => d.place),
    ['Aave_Arbitrum', 'USDN'],
  );

  const allowed = plan({ ...args, allowNonCash: true });
  t.is(allowed.steps.length, 1);
  t.true(
    allowed.flags.some(
      f => f.startsWith('non-cash holdings remain') && f.includes('USDN ?'),
    ),
  );
});

test('positions the exit phase leaves as dust do not hold back a payout', t => {
  const args: Partial<WithdrawPlanArgs> = {
    status: status({ positionKeys: ['Aave_Optimism', 'Compound_Base'] }),
    balances: {
      '@Arbitrum': usd(50),
      Aave_Optimism: usd(0.03),
      Compound_Base: usd(0.03),
    },
  };
  t.deepEqual(plan(args).steps, []);
  t.deepEqual(
    plan({ ...args, exitDust: new Set(['Aave_Optimism']) }).steps,
    [],
  );
  const p = plan({
    ...args,
    exitDust: new Set(['Aave_Optimism', 'Compound_Base']),
  });
  t.is(p.steps.length, 1);
  t.deepEqual(p.flags, []);
});

test('reward tokens left unswapped hold back a payout', t => {
  const token = {
    chain: 'Ethereum',
    tokenId: '0x365AccFCa291e7D3914637ABf1F7635dB165Bb09' as const,
    symbol: 'FXN',
    decimals: 18,
    amount: 10n ** 18n,
  };
  const balances = { '@Arbitrum': usd(50) };
  t.deepEqual(
    plan({ balances, rewardTokens: [{ ...token, referenceUusd: usd(11) }] })
      .steps,
    [],
  );
  // unpriced: still not cash
  t.deepEqual(plan({ balances, rewardTokens: [token] }).steps, []);
  // worth less than the dust epsilon: ignored
  t.is(
    plan({ balances, rewardTokens: [{ ...token, referenceUusd: 10n }] }).steps
      .length,
    1,
  );
  // left as dust by the swap phase: ignored
  t.is(
    plan({
      balances,
      rewardTokens: [{ ...token, referenceUusd: usd(0.5) }],
      swapDust: new Set([swapKey(token.chain, token.tokenId)]),
    }).steps.length,
    1,
  );
  // nothing held
  t.is(
    plan({ balances, rewardTokens: [{ ...token, amount: 0n }] }).steps.length,
    1,
  );
});

test('waits for gas anywhere the flow would act', t => {
  const balances = { '@Arbitrum': usd(50), '@Base': usd(20) };
  const baseSpiked = plan({
    balances,
    chains: { Arbitrum: okChain(), Base: spikedChain() },
  });
  t.deepEqual(baseSpiked.steps, []);
  t.is(
    baseSpiked.decisions.find(d => d.place === '@Arbitrum')?.action,
    'deferred',
  );
  const payoutSpiked = plan({
    balances,
    chains: { Arbitrum: spikedChain(), Base: okChain() },
  });
  t.deepEqual(payoutSpiked.steps, []);
  // A chain whose cash is dust anyway doesn't hold the payout back.
  const dustSpiked = plan({
    balances: { '@Arbitrum': usd(50), '@Base': usd(0.1) },
    chains: { Arbitrum: okChain(), Base: spikedChain() },
  });
  t.is(dustSpiked.steps.length, 1);
});

test('a small payout is dust', t => {
  const p = plan({
    balances: { '@Arbitrum': usd(0.15) },
    chains: { Arbitrum: okChain() },
  });
  t.deepEqual(p.steps, []);
  t.is(p.decisions[0].action, 'dust');
  t.is(
    plan({
      balances: { '@Arbitrum': usd(0.15) },
      chains: { Arbitrum: okChain() },
      thresholds: DUST_OVERRIDE_THRESHOLDS,
    }).steps.length,
    1,
  );
});

test('a transfer alone makes a payout', t => {
  const p = plan({ balances: { '@Arbitrum': 0n, '@Base': usd(20) } });
  t.deepEqual(
    p.steps.map(s => `${s.src}->${s.dest} ${s.amount}`),
    [`@Base->@Arbitrum ${usd(20)}`, `@Arbitrum->-Arbitrum ${usd(20)}`],
  );
  t.is(p.decisions.find(d => d.place === '@Arbitrum')?.takeUusd, usd(20));
});

test('unpayable cosmos owners are only reported', t => {
  const cosmosOwned = plan({
    status: status({ sourceAccountId: undefined }),
    payoutChain: undefined,
    balances: { '@Arbitrum': usd(50) },
  });
  t.deepEqual(cosmosOwned.steps, []);
  t.is(cosmosOwned.decisions[0].action, 'report-only');
});

const RECOVERY = 'eip155:8453:0x2222222222222222222222222222222222222222';

test('a cosmos-owned portfolio pays the recovery account on its chain', t => {
  const p = plan({
    status: status({
      sourceAccountId: undefined,
      accountIdByChain: {
        Arbitrum: 'eip155:42161:0xa',
        Base: 'eip155:8453:0xb',
      },
    }),
    payoutChain: 'Base',
    recoveryAccountId: RECOVERY,
    balances: { '@Arbitrum': usd(20), '@Base': usd(5) },
  });
  t.deepEqual(
    p.steps.map(s => `${s.src}->${s.dest} ${s.amount}`),
    [`@Arbitrum->@Base ${usd(20)}`, `@Base->-Base ${usd(25)}`],
  );
  t.is(p.payoutChain, 'Base');
  t.is(p.payee, RECOVERY);
  t.true(
    p.flags.some(f => f.startsWith(`pays the recovery account ${RECOVERY}`)),
  );
  t.false(p.flags.some(f => f.includes('first transfer creates it')));
});

test('a recovery payout flags creating the recovery chain account', t => {
  const p = plan({
    status: status({
      sourceAccountId: undefined,
      accountIdByChain: { Arbitrum: 'eip155:42161:0xa' },
    }),
    payoutChain: 'Base',
    recoveryAccountId: RECOVERY,
    balances: { '@Arbitrum': usd(20) },
  });
  t.deepEqual(
    p.steps.map(s => `${s.src}->${s.dest} ${s.amount}`),
    [`@Arbitrum->@Base ${usd(20)}`, `@Base->-Base ${usd(20)}`],
  );
  t.true(
    p.flags.some(f =>
      f.includes('no Base account: the first transfer creates it'),
    ),
  );
});

test('an EVM owner is paid even with a recovery account', t => {
  const p = plan({
    recoveryAccountId: RECOVERY,
    balances: { '@Arbitrum': usd(50) },
  });
  t.is(p.payee, `eip155:42161:${OWNER}`);
  t.deepEqual(
    p.steps.map(s => `${s.src}->${s.dest}`),
    ['@Arbitrum->-Arbitrum'],
  );
  t.false(p.flags.some(f => f.includes('recovery account')));
});

test('a pending ownership transfer holds back the payout', t => {
  const p = plan({
    status: status({
      sourceAccountId: undefined,
      pendingOwnerTransfer: { evmAddress: OWNER },
    }),
    payoutChain: 'Base',
    recoveryAccountId: RECOVERY,
    balances: { '@Base': usd(50) },
  });
  t.deepEqual(p.steps, []);
  t.is(p.decisions[0].action, 'deferred');
  t.regex(p.decisions[0].reason ?? '', /ownership transfer/);
});

test('compareWithConfirmed refuses a changed payee', t => {
  const balances = { '@Base': usd(50) };
  const args = {
    status: status({ sourceAccountId: undefined }),
    payoutChain: 'Base',
    balances,
  };
  const confirmed = plan({ ...args, recoveryAccountId: RECOVERY });
  t.deepEqual(compareWithConfirmed(confirmed, confirmed), []);
  t.regex(
    compareWithConfirmed(
      confirmed,
      plan({
        ...args,
        recoveryAccountId:
          'eip155:8453:0x3333333333333333333333333333333333333333',
      }),
    ).join(),
    /payee changed/,
  );
});

test('Noble USDC of at least 1 USDC moves by CCTP with the transfers', t => {
  const cctpFromNobleMin = (dest: string) =>
    dest === 'Arbitrum' || dest === 'Base' ? usd(1) : undefined;
  const p = plan({
    balances: { '@Arbitrum': usd(50), '@Base': usd(20) },
    cosmosCash: { '@noble': usd(2.4) },
    cctpFromNobleMin,
  });
  t.deepEqual(
    p.steps.map(
      s => `${s.src}->${s.dest} ${s.amount} ${s.detail?.cctpVersion ?? 'v1'}`,
    ),
    [
      `@Base->@Arbitrum ${usd(20)} 2`,
      `@noble->@Arbitrum ${usd(2.4)} v1`,
      `@Arbitrum->-Arbitrum ${usd(72.4)} v1`,
    ],
  );
  t.is(p.steps[1].fee, BLD_PER_STEP_UBLD);
  t.deepEqual(p.order, [[2, [0, 1]]]);
  t.deepEqual(stepChains(p.steps[1]), ['Arbitrum']);
  t.false(p.flags.some(f => f.startsWith('@noble cash')));

  // Under the 1 USDC minimum, Noble's cash stays.
  const small = plan({
    balances: { '@Arbitrum': usd(50) },
    cosmosCash: { '@noble': usd(0.9) },
    cctpFromNobleMin,
  });
  t.deepEqual(
    small.steps.map(s => s.src),
    ['@Arbitrum'],
  );
  t.is(small.decisions.find(d => d.place === '@noble')?.action, 'dust');

  // Noble alone makes a payout, here to the recovery account.
  const nobleOnly = plan({
    status: status({ sourceAccountId: undefined }),
    payoutChain: 'Base',
    recoveryAccountId: RECOVERY,
    cosmosCash: { '@noble': usd(2.4) },
    cctpFromNobleMin,
  });
  t.deepEqual(
    nobleOnly.steps.map(s => `${s.src}->${s.dest} ${s.amount}`),
    [`@noble->@Base ${usd(2.4)}`, `@Base->-Base ${usd(2.4)}`],
  );

  // An unread Noble balance holds the payout back.
  const unread = plan({
    balances: { '@Arbitrum': usd(50) },
    cosmosCash: { '@noble': undefined },
    cctpFromNobleMin,
  });
  t.deepEqual(unread.steps, []);
  t.is(unread.decisions.find(d => d.place === '@noble')?.action, 'deferred');

  // Without an EVM owner or a recovery account, it is only reported.
  const unpaid = plan({
    status: status({ sourceAccountId: undefined }),
    payoutChain: undefined,
    cosmosCash: { '@noble': usd(2.4) },
    cctpFromNobleMin,
  });
  t.deepEqual(unpaid.steps, []);
  t.is(unpaid.decisions[0].action, 'report-only');
});

test('Agoric USDC goes to Noble by IBC, then on by CCTP with Noble', t => {
  const cctpFromNobleMin = () => usd(1);
  const p = plan({
    balances: { '@Arbitrum': usd(50), '@Base': usd(20) },
    cosmosCash: { '@agoric': usd(3), '@noble': usd(0.5) },
    cctpFromNobleMin,
  });
  t.deepEqual(
    p.steps.map(s => `${s.src}->${s.dest} ${s.amount} ${s.fee}`),
    [
      `@agoric->@noble ${usd(3)} 0`,
      `@Base->@Arbitrum ${usd(20)} ${BLD_PER_STEP_UBLD}`,
      `@noble->@Arbitrum ${usd(3.5)} ${BLD_PER_STEP_UBLD}`,
      `@Arbitrum->-Arbitrum ${usd(73.5)} ${BLD_PER_STEP_UBLD}`,
    ],
  );
  t.deepEqual(p.order, [
    [2, [0]],
    [3, [0, 1, 2]],
  ]);
  t.deepEqual(stepChains(p.steps[0]), []);
  const action = (place: string) =>
    p.decisions.find(d => d.place === place)?.action;
  t.is(action('@agoric'), 'transfer');
  t.is(action('@noble'), 'transfer');

  // Agoric alone, without a Noble balance, still goes through Noble.
  const agoricOnly = plan({
    status: status({ sourceAccountId: undefined }),
    payoutChain: 'Base',
    recoveryAccountId: RECOVERY,
    cosmosCash: { '@agoric': usd(6.11) },
    cctpFromNobleMin,
  });
  t.deepEqual(
    agoricOnly.steps.map(s => `${s.src}->${s.dest} ${s.amount}`),
    [
      `@agoric->@noble ${usd(6.11)}`,
      `@noble->@Base ${usd(6.11)}`,
      `@Base->-Base ${usd(6.11)}`,
    ],
  );
  t.deepEqual(agoricOnly.order, [
    [1, [0]],
    [2, [0, 1]],
  ]);

  // The 1 USDC minimum applies to the two together.
  const small = plan({
    balances: { '@Arbitrum': usd(50) },
    cosmosCash: { '@agoric': usd(0.5), '@noble': usd(0.4) },
    cctpFromNobleMin,
  });
  t.deepEqual(
    small.steps.map(s => s.src),
    ['@Arbitrum'],
  );
  t.is(small.decisions.find(d => d.place === '@agoric')?.action, 'dust');

  // A held-back payout leaves Agoric's cash too.
  const held = plan({
    balances: { '@Arbitrum': usd(50) },
    cosmosCash: { '@agoric': usd(3) },
    chains: { Arbitrum: spikedChain() },
    cctpFromNobleMin,
  });
  t.deepEqual(held.steps, []);
  t.is(held.decisions.find(d => d.place === '@agoric')?.action, 'deferred');
});

test('a running flow makes the portfolio busy', t => {
  const p = plan({
    status: status({ flowsRunning: { flow3: {} } }),
    balances: { '@Arbitrum': usd(50) },
  });
  t.false(p.ready);
  t.true(p.flags.some(f => f.startsWith('flows running')));
});

test('only the latest flow running makes the portfolio busy', t => {
  const balances = { '@Arbitrum': usd(50) };
  const latestRunning = plan({
    status: status({ flowsRunning: { flow5: {}, flow6: {} }, flowCount: 6 }),
    balances,
  });
  t.false(latestRunning.ready);
  t.true(latestRunning.flags.some(f => f.startsWith('flows running')));

  // As startWindDown checks: an older stuck flow does not block, but shows.
  const olderStuck = plan({
    status: status({ flowsRunning: { flow5: {} }, flowCount: 6 }),
    balances,
  });
  t.true(olderStuck.ready);
  t.is(olderStuck.steps.length, 1);
  t.true(
    olderStuck.flags.some(f =>
      f.startsWith('older flows still running: flow5'),
    ),
  );
});

test('--allow-running lets a plan start beside the named flows only', t => {
  const balances = { '@Arbitrum': usd(50) };
  const stuck = status({ flowsRunning: { flow6: {} }, flowCount: 6 });
  const busy = plan({ status: stuck, balances });
  t.false(busy.ready);

  const allowed = allowRunningFlows(busy, stuck, ['flow6']);
  t.true(allowed.ready);
  t.deepEqual(allowed.steps, busy.steps);
  t.regex(allowed.flags[0], /running beside stuck flows .*flow6/);
  t.false(allowed.flags.some(f => f.startsWith('flows running')));

  // Another flow running still holds the plan back.
  const another = status({
    flowsRunning: { flow6: {}, flow7: {} },
    flowCount: 7,
  });
  const stillBusy = allowRunningFlows(
    plan({ status: another, balances }),
    another,
    ['flow6'],
  );
  t.false(stillBusy.ready);
  t.true(
    stillBusy.flags.some(f =>
      f.includes('not allowed by --allow-running: flow7'),
    ),
  );

  // Without a running flow, or with nothing named, the plan is unchanged.
  const idle = plan({ balances });
  t.is(allowRunningFlows(idle, status(), ['flow6']), idle);
  t.is(allowRunningFlows(busy, stuck, []), busy);

  // At submit, a fresh plan allowed the same way compares as ready.
  t.deepEqual(
    compareWithConfirmed(
      allowed,
      allowRunningFlows(plan({ status: stuck, balances }), stuck, ['flow6']),
    ),
    [],
  );
});

test('compareWithConfirmed tells a CCTPv2 transfer from a plain move', t => {
  const balances = { '@Arbitrum': usd(50), '@Base': usd(20) };
  const confirmed = plan({ balances });
  t.deepEqual(
    compareWithConfirmed(
      confirmed,
      plan({ balances: { ...balances, '@Arbitrum': usd(50.1) } }),
    ),
    [],
  );
  const plain = {
    ...confirmed,
    steps: confirmed.steps.map(({ detail: _d, ...s }) => s),
  };
  t.regex(compareWithConfirmed(plain, confirmed).join(), /steps changed/);
  t.regex(
    compareWithConfirmed(
      confirmed,
      plan({ balances: { '@Arbitrum': usd(50) } }),
    ).join(),
    /steps changed/,
  );
});
