/** @file tests for the wind-down submission tool (AGO-1813) */
import test from 'ava';

import { checkGas, medianBigint } from '../src/wind-down-tool/gas-gate.ts';
import {
  BLD_PER_STEP_UBLD,
  DEFAULT_THRESHOLDS,
  decidePrincipalPosition,
  exitMinimum,
  formatUsd,
  planPrincipalPhase,
  type ChainConditions,
} from '../src/wind-down-tool/principal-phase.ts';
import {
  compareWithConfirmed,
  digestOf,
  parseWithBigints,
  stringifyCanonical,
  type Submission,
} from '../src/wind-down-tool/submission.ts';

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const USDC_ARB = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';

const okChain = (stepGasUsd = 0.05): ChainConditions => ({
  gas: checkGas('Arbitrum', 20_000_000n),
  stepGasUusd: usd(stepGasUsd),
});

const decide = (
  balance: number | undefined,
  market: { liquidity?: number; tvl?: number } = { liquidity: 1e9, tvl: 1e10 },
  conditions: ChainConditions | undefined = okChain(),
) =>
  decidePrincipalPosition({
    place: 'Aave_Arbitrum',
    chain: 'Arbitrum',
    balanceUusd: balance === undefined ? undefined : usd(balance),
    market: {
      liquidityUusd:
        market.liquidity === undefined ? undefined : usd(market.liquidity),
      tvlUusd: market.tvl === undefined ? undefined : usd(market.tvl),
    },
    conditions,
    thresholds: DEFAULT_THRESHOLDS,
  });

test('exitMinimum: observed balance less 1 bp, at least 1 uusdc', t => {
  t.is(exitMinimum(usd(1_000)), usd(1_000) - 100_000n);
  t.is(exitMinimum(5_000n), 4_999n);
  t.is(exitMinimum(1n), 0n);
  t.is(exitMinimum(0n), 0n);
});

test('formatUsd', t => {
  t.is(formatUsd(1_234_567_891n), '$1,234.56');
  t.is(formatUsd(1_300n), '$0.0013');
  t.is(formatUsd(100n), '$0.0001');
});

test('gas gate: 150% of the median passes, above it fails', t => {
  t.true(checkGas('Ethereum', 198_900_000n).ok);
  t.false(checkGas('Ethereum', 198_900_001n).ok);
  // Floor chains get headroom: Arbitrum at 0.025 gwei is under 0.03003.
  t.true(checkGas('Arbitrum', 25_000_000n).ok);
  t.is(medianBigint([5n, 1n, 9n, 7n]), 5n);
});

test('small positions exit fully with withdraw max', t => {
  t.like(decide(500), { action: 'exit', takeUusd: usd(500) });
});

test('dust: below 10x the gas of a step, or the dust epsilon', t => {
  // $0.05 of gas per step: $0.50 minimum
  t.like(decide(0.49), { action: 'dust' });
  t.like(decide(0.5), { action: 'exit' });
  t.like(decide(4.99, undefined, okChain(0.5)), { action: 'dust' });
  t.like(decide(5, undefined, okChain(0.5)), { action: 'exit' });
  // No measurable gas: only ACCOUNT_DUST_EPSILON (100 uusdc) applies.
  t.like(decide(0.0001, undefined, okChain(0)), { action: 'exit' });
  t.like(decide(0.00009, undefined, okChain(0)), { action: 'dust' });
  t.like(decide(0), { action: 'empty' });
});

test('dust is reported as dust even when gas is high', t => {
  const highGas = {
    gas: checkGas('Arbitrum', 40_000_000n),
    stepGasUusd: usd(0.05),
  };
  t.like(decide(0.4, undefined, highGas), { action: 'dust' });
  t.like(decide(500, undefined, highGas), {
    action: 'deferred',
    reason: 'gas above 150% of 30-day median',
  });
});

test('missing data defers', t => {
  t.like(decide(undefined), {
    action: 'deferred',
    reason: 'balance not observed',
  });
  t.like(decide(500, {}), { action: 'deferred', reason: 'no liquidity data' });
  t.like(decide(500, undefined, null as any), { action: 'deferred' });
});

test('chunking: capped by liquidity, TVL and the per-step maximum', t => {
  // 90% of $100k liquidity
  t.like(decide(200_000, { liquidity: 100_000, tvl: 1e9 }), {
    action: 'chunk',
    takeUusd: usd(90_000),
  });
  // 25% of $200k TVL
  t.like(decide(200_000, { liquidity: 1e9, tvl: 200_000 }), {
    action: 'chunk',
    takeUusd: usd(50_000),
  });
  // $1M per step
  t.like(decide(3_500_000, { liquidity: 1e9, tvl: 1e10 }), {
    action: 'chunk',
    takeUusd: usd(1_000_000),
    reason: 'cap $1,000,000.00; about 4 rounds',
  });
  // no TVL: liquidity only
  t.like(decide(200_000, { liquidity: 100_000 }), { takeUusd: usd(90_000) });
});

test('chunking never leaves a remainder too small to withdraw', t => {
  // cap $90k on $90,000.30: taking the cap would leave $0.30 < $0.50
  t.like(decide(90_000.3, { liquidity: 100_000, tvl: 1e9 }), {
    action: 'chunk',
    takeUusd: usd(89_999),
  });
});

test('liquidity too low to take even the minimum defers', t => {
  t.like(decide(500, { liquidity: 0.5, tvl: 1e9 }), {
    action: 'deferred',
  });
});

const status = {
  positionKeys: [
    'Aave_Arbitrum',
    'Compound_Arbitrum',
    'ERC4626_morphoClearstarUsdcCore_Ethereum',
    'Beefy_re7_Avalanche',
  ],
  policyVersion: 4,
  rebalanceCount: 7,
  sourceAccountId: 'eip155:42161:0x1111111111111111111111111111111111111111',
  flowsRunning: {},
};

test('planPrincipalPhase: one rebalance flow of exits and chunks', t => {
  const plan = planPrincipalPhase({
    portfolioKey: 'portfolio12',
    status,
    balances: {
      Aave_Arbitrum: usd(1_234.5),
      Compound_Arbitrum: usd(2_000_000),
      ERC4626_morphoClearstarUsdcCore_Ethereum: usd(10),
      Beefy_re7_Avalanche: usd(3),
    },
    markets: {
      Aave_Arbitrum: { liquidityUusd: usd(1e7), tvlUusd: usd(1e8) },
      Compound_Arbitrum: { liquidityUusd: usd(1e6), tvlUusd: usd(1e8) },
    },
    chains: { Arbitrum: okChain() },
    usdcTokenIds: { Arbitrum: USDC_ARB },
    payoutChain: 'Arbitrum',
  });
  t.is(plan.portfolioId, 12);
  t.is(plan.type, 'rebalance');
  t.deepEqual(plan.syncState, { policyVersion: 4, rebalanceCount: 7 });
  t.true(plan.ready);
  t.deepEqual(plan.steps, [
    {
      src: 'Aave_Arbitrum',
      dest: '@Arbitrum',
      // $1,234.50 less 1 bp
      amount: usd(1_234.5) - 123_450n,
      fee: BLD_PER_STEP_UBLD,
      withdraw: { max: true },
    },
    {
      src: 'Compound_Arbitrum',
      dest: '@Arbitrum',
      amount: usd(900_000),
      fee: BLD_PER_STEP_UBLD,
    },
  ]);
  t.deepEqual(plan.holdings, [
    {
      place: 'Aave_Arbitrum',
      kind: 'principal',
      tokenId: USDC_ARB.toLowerCase(),
      amount: usd(1_234.5),
      valueUusd: usd(1_234.5),
    },
  ]);
  t.is(plan.moveUusd, usd(901_234.5));
  t.deepEqual(
    plan.decisions.map(d => [d.place, d.action]),
    [
      ['Aave_Arbitrum', 'exit'],
      ['Beefy_re7_Avalanche', 'report-only'],
      ['Compound_Arbitrum', 'chunk'],
      ['ERC4626_morphoClearstarUsdcCore_Ethereum', 'later-phase'],
    ],
  );
  t.true(
    plan.flags.some(f => f.startsWith('partial exit of Compound_Arbitrum')),
  );
  t.true(plan.flags.some(f => f.startsWith('large flow')));
  t.true(plan.flags.some(f => f.startsWith('Beefy_re7_Avalanche not handled')));
});

test('planPrincipalPhase: busy and cosmos-owned portfolios are flagged', t => {
  const plan = planPrincipalPhase({
    portfolioKey: 'portfolio3',
    status: {
      ...status,
      positionKeys: ['Aave_Arbitrum'],
      sourceAccountId: undefined,
      flowsRunning: { flow2: {} },
    },
    balances: { Aave_Arbitrum: usd(50), '@Arbitrum': 0n },
    markets: { Aave_Arbitrum: { liquidityUusd: usd(1e7) } },
    chains: { Arbitrum: okChain() },
    usdcTokenIds: { Arbitrum: USDC_ARB },
  });
  t.false(plan.ready);
  t.true(plan.flags.includes('flows running: flow2'));
  t.true(plan.flags.includes('cosmos-owned portfolio (no EVM owner)'));
});

test('planPrincipalPhase: chains under $1 in all are left alone, except the payout chain', t => {
  const plan = planPrincipalPhase({
    portfolioKey: 'portfolio5',
    status: {
      ...status,
      positionKeys: [
        'Aave_Arbitrum',
        'Aave_Base',
        'Compound_Base',
        'Aave_Optimism',
      ],
    },
    balances: {
      // Arbitrum, the payout chain: $0.60 in all, still exited
      Aave_Arbitrum: usd(0.5),
      '@Arbitrum': usd(0.1),
      // Base: $0.90 in all, left alone
      Aave_Base: usd(0.4),
      Compound_Base: usd(0.3),
      '@Base': usd(0.2),
      // Optimism: $1.10 in all, exited
      Aave_Optimism: usd(0.6),
      '@Optimism': usd(0.5),
    },
    markets: {
      Aave_Arbitrum: { liquidityUusd: usd(1e7) },
      Aave_Base: { liquidityUusd: usd(1e7) },
      Compound_Base: { liquidityUusd: usd(1e7) },
      Aave_Optimism: { liquidityUusd: usd(1e7) },
    },
    chains: { Arbitrum: okChain(0), Base: okChain(0), Optimism: okChain(0) },
    usdcTokenIds: { Arbitrum: USDC_ARB, Base: USDC_ARB, Optimism: USDC_ARB },
    payoutChain: 'Arbitrum',
  });
  t.is(plan.payoutChain, 'Arbitrum');
  t.deepEqual(
    plan.decisions.map(d => [d.place, d.action]),
    [
      ['Aave_Arbitrum', 'exit'],
      ['Aave_Base', 'dust'],
      ['Aave_Optimism', 'exit'],
      ['Compound_Base', 'dust'],
    ],
  );
  t.regex(plan.decisions[1].reason!, /Base holds \$0\.9000 in all/);
});

test('planPrincipalPhase: off the payout chain, an unobserved account defers', t => {
  const plan = planPrincipalPhase({
    portfolioKey: 'portfolio5',
    status: { ...status, positionKeys: ['Aave_Base'] },
    balances: { Aave_Base: usd(100) },
    markets: { Aave_Base: { liquidityUusd: usd(1e7) } },
    chains: { Base: okChain(0) },
    usdcTokenIds: { Base: USDC_ARB },
    payoutChain: 'Arbitrum',
  });
  t.like(plan.decisions[0], {
    action: 'deferred',
    reason: 'Base total not observed',
  });
});

const basePlan = () =>
  planPrincipalPhase({
    portfolioKey: 'portfolio12',
    status,
    balances: { Aave_Arbitrum: usd(1_000) },
    markets: { Aave_Arbitrum: { liquidityUusd: usd(1e7) } },
    chains: { Arbitrum: okChain() },
    usdcTokenIds: { Arbitrum: USDC_ARB },
    payoutChain: 'Arbitrum',
  });

test('submission digest is stable across a JSON round trip', t => {
  const submission: Submission = {
    version: 1,
    contract: 'ymax0',
    phase: 'principal',
    createdAt: '2026-12-07T00:00:00.000Z',
    plan: basePlan(),
    gas: { Arbitrum: { currentWei: 1n, limitWei: 2n } },
  };
  const text = stringifyCanonical(submission, 2);
  const parsed = parseWithBigints<Submission>(text);
  t.is(parsed.plan.moveUusd, usd(1_000));
  t.is(digestOf(parsed), digestOf(submission));
  t.not(
    digestOf({ ...submission, createdAt: '2026-12-07T00:00:01.000Z' }),
    digestOf(submission),
  );
});

test('compareWithConfirmed tolerates interest but not other changes', t => {
  const confirmed = basePlan();
  const withBalance = (b: number, extra: Partial<typeof status> = {}) =>
    planPrincipalPhase({
      portfolioKey: 'portfolio12',
      status: { ...status, ...extra },
      balances: { Aave_Arbitrum: usd(b) },
      markets: { Aave_Arbitrum: { liquidityUusd: usd(1e7) } },
      chains: { Arbitrum: okChain() },
      usdcTokenIds: { Arbitrum: USDC_ARB },
      payoutChain: 'Arbitrum',
    });
  t.deepEqual(compareWithConfirmed(confirmed, withBalance(1_000.5)), []);
  t.is(compareWithConfirmed(confirmed, withBalance(1_020)).length, 1);
  t.regex(
    compareWithConfirmed(
      confirmed,
      withBalance(1_000, { rebalanceCount: 8 }),
    )[0],
    /syncState changed/,
  );
  t.regex(
    compareWithConfirmed(
      confirmed,
      withBalance(1_000, { flowsRunning: { flow9: {} } }),
    )[0],
    /flow is running/,
  );
  t.regex(
    compareWithConfirmed(confirmed, withBalance(0.04))[0],
    /steps changed/,
  );
});
