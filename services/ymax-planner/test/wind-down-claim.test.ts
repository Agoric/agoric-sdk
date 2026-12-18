/** @file tests for the wind-down tool's Merkl claim phase (AGO-1813) */
import test, { type ExecutionContext } from 'ava';

import {
  planClaimPhase,
  ROOT_AFTER_EXIT_MS,
  type MerklEntitlement,
  type MerklRootState,
} from '../src/wind-down-tool/claim-phase.ts';
import {
  BLD_PER_STEP_UBLD,
  DUST_OVERRIDE_THRESHOLDS,
  type ChainConditions,
  type PositionDecision,
} from '../src/wind-down-tool/exit-phase.ts';
import { checkGas } from '../src/wind-down-tool/gas-gate.ts';
import { compareWithConfirmed } from '../src/wind-down-tool/submission.ts';

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const DISTRIBUTOR = '0x3Ef3D8bA38EBe18DB133cEc108f4D14CE00Dd9Ae';
const ROOT =
  '0x5fd5967b7cf13fc7a46d02aefc1a3ba3d986a90e1c297cd085bc6df006972aa5';
const WRAPPED_USDC = '0x56f018Be3296Ae4c28CFDd2D8B266e7f82895f3A';
const WRAPPED_COMP = '0x53350F755340aAee07277CF69574CF70ac4746dc';
const T0 = Date.parse('2026-12-08T18:00:00Z');

const okChain = (stepGasUsd = 0.05): ChainConditions => ({
  gas: checkGas('Arbitrum', 20_000_000n),
  stepGasUusd: usd(stepGasUsd),
});

const rootState = (over: Partial<MerklRootState> = {}): MerklRootState => ({
  distributor: DISTRIBUTOR,
  activeRoot: ROOT,
  activeRootPostedAt: T0,
  ...over,
});

const usdcReward = (
  claimableUsd: number,
  over: Partial<MerklEntitlement> = {},
): MerklEntitlement => ({
  chain: 'Arbitrum',
  tokenId: WRAPPED_USDC,
  symbol: 'USDC',
  cumulativeAmount: usd(claimableUsd) + 1_000n,
  claimedAmount: 1_000n,
  pendingAmount: 0n,
  proofs: ['0x01', '0x02'],
  root: ROOT,
  payoutSymbol: 'USDC',
  paysUsdc: true,
  claimableUusd: usd(claimableUsd),
  pendingUusd: 0n,
  ...over,
});

const plan = (
  entitlements: MerklEntitlement[],
  over: Partial<Parameters<typeof planClaimPhase>[0]> = {},
) =>
  planClaimPhase({
    portfolioKey: 'portfolio7',
    status: {
      positionKeys: [],
      policyVersion: 3,
      rebalanceCount: 1,
      sourceAccountId:
        'eip155:42161:0x00000000000000000000000000000000000000aa',
    },
    entitlements,
    merklChains: { Arbitrum: rootState() },
    chains: { Arbitrum: okChain() },
    balances: {},
    payoutChain: 'Arbitrum',
    ...over,
  });

/** Each decision has the action, and a reason matching the pattern, if given. */
const decided = (
  t: ExecutionContext,
  decisions: readonly PositionDecision[],
  expected: { action: string; reason?: RegExp }[],
) => {
  t.deepEqual(
    decisions.map(d => d.action),
    expected.map(e => e.action),
  );
  for (const [i, { reason }] of expected.entries()) {
    if (reason) t.regex(decisions[i].reason ?? '', reason);
  }
};

/** Each string matches its pattern. */
const matches = (t: ExecutionContext, actual: string[], patterns: RegExp[]) => {
  t.is(actual.length, patterns.length, actual.join('\n'));
  for (const [i, pattern] of patterns.entries()) t.regex(actual[i], pattern);
};

test('claims every entitlement worth it in one parallel claimRewards flow', t => {
  const p = plan([
    usdcReward(5),
    usdcReward(3, {
      tokenId: WRAPPED_COMP,
      symbol: 'COMP',
      payoutSymbol: 'COMP',
      paysUsdc: false,
    }),
  ]);
  t.is(p.type, 'claimRewards');
  t.deepEqual(p.order, []);
  t.is(p.moveUusd, usd(8));
  t.deepEqual(p.steps, [
    {
      src: '@Arbitrum',
      dest: '@Arbitrum',
      amount: 0n,
      fee: BLD_PER_STEP_UBLD,
      claimRewards: { protocol: 'merkl', index: 0 },
    },
    {
      src: '@Arbitrum',
      dest: '@Arbitrum',
      amount: 0n,
      fee: BLD_PER_STEP_UBLD,
      claimRewards: { protocol: 'merkl', index: 1 },
    },
  ]);
  // Sorted by token address: the COMP wrapper comes first.
  t.like(p.merklClaims, [
    {
      accountPlace: '@Arbitrum',
      distributor: DISTRIBUTOR,
      tokenId: WRAPPED_COMP,
    },
    {
      accountPlace: '@Arbitrum',
      distributor: DISTRIBUTOR,
      tokenId: WRAPPED_USDC,
      cumulativeAmount: usd(5) + 1_000n,
      claimedAmount: 1_000n,
      proofs: ['0x01', '0x02'],
    },
  ]);
  t.deepEqual(p.flags, []);
});

test('dust: 10x the gas of the claim, and of the swap unless it pays USDC', t => {
  // $0.05 of gas per step: $0.50 for USDC, $1.00 for a token to swap
  decided(t, plan([usdcReward(0.49)]).decisions, [{ action: 'dust' }]);
  decided(t, plan([usdcReward(0.5)]).decisions, [{ action: 'claim' }]);
  const comp = (x: number) =>
    usdcReward(x, { tokenId: WRAPPED_COMP, paysUsdc: false });
  decided(t, plan([comp(0.99)]).decisions, [{ action: 'dust' }]);
  decided(t, plan([comp(1)]).decisions, [{ action: 'claim' }]);
});

test('off the payout chain, a chain under $1 in all is left alone', t => {
  const offPayout = { payoutChain: 'Base' };
  decided(t, plan([usdcReward(0.9)], offPayout).decisions, [
    { action: 'dust', reason: /not the payout chain/ },
  ]);
  // The account's USDC counts toward the chain total.
  decided(
    t,
    plan([usdcReward(0.9)], {
      ...offPayout,
      balances: { '@Arbitrum': usd(0.2) },
    }).decisions,
    [{ action: 'claim' }],
  );
  // Cosmos-owned: every chain is off the payout chain.
  decided(t, plan([usdcReward(0.9)], { payoutChain: undefined }).decisions, [
    { action: 'dust' },
  ]);
});

test('unpriced, unconfigured and overclaimed entitlements are only reported', t => {
  const p = plan([
    usdcReward(5, {
      paysUsdc: false,
      claimableUusd: undefined,
      priceError: '1inch quote: HTTP 400',
    }),
  ]);
  decided(t, p.decisions, [
    {
      action: 'report-only',
      reason: /can't price USDC: 1inch quote: HTTP 400/,
    },
  ]);
  t.is(p.steps.length, 0);
  decided(
    t,
    plan([usdcReward(5)], { merklChains: { Arbitrum: {} } }).decisions,
    [{ action: 'report-only', reason: /no Merkl distributor/ }],
  );
  decided(
    t,
    plan([usdcReward(5, { claimedAmount: usd(10), cumulativeAmount: usd(5) })])
      .decisions,
    [{ action: 'report-only', reason: /more than the/ }],
  );
});

test('an entitlement whose claim reverts is only reported', t => {
  const p = plan([
    usdcReward(5, {
      claimRevert:
        'execution reverted: "ERC20: transfer amount exceeds balance"',
    }),
  ]);
  decided(t, p.decisions, [
    {
      action: 'report-only',
      reason:
        /the claim reverts: execution reverted: "ERC20: transfer amount exceeds balance"/,
    },
  ]);
  t.is(p.steps.length, 0);
});

test('claims wait for a root that includes rewards until the last exit', t => {
  // Proofs for another root than the distributor's would revert.
  decided(t, plan([usdcReward(5, { root: '0xdead' })]).decisions, [
    { action: 'deferred', reason: /proofs are for root/ },
  ]);
  // The root was posted less than an hour after the last exit.
  const lastExitAt = T0 - ROOT_AFTER_EXIT_MS + 1;
  decided(t, plan([usdcReward(5)], { lastExitAt }).decisions, [
    { action: 'deferred', reason: /waiting for a root posted after/ },
  ]);
  decided(t, plan([usdcReward(5)], { lastExitAt: lastExitAt - 1 }).decisions, [
    { action: 'claim' },
  ]);
  // While a new root is in dispute, when the active one was posted is unknown.
  const nextRootActiveAt = T0 + 3_600_000;
  decided(
    t,
    plan([usdcReward(5)], {
      lastExitAt: T0 - 10 * ROOT_AFTER_EXIT_MS,
      merklChains: {
        Arbitrum: rootState({
          activeRootPostedAt: undefined,
          nextRootActiveAt,
        }),
      },
    }).decisions,
    [{ action: 'deferred', reason: /next root active 2026-12-08T19:00:00/ }],
  );
  // Claimed up to a root from before the exit: more may come.
  const claimed = usdcReward(0, {
    claimedAmount: 1_000n,
    cumulativeAmount: 1_000n,
  });
  decided(t, plan([claimed], { lastExitAt }).decisions, [
    { action: 'deferred', reason: /waiting for a root posted after/ },
  ]);
  decided(t, plan([claimed], { lastExitAt: lastExitAt - 1 }).decisions, [
    { action: 'empty' },
  ]);
  // Without an exit by the tool, any root the proofs match will do.
  decided(
    t,
    plan([usdcReward(5)], {
      merklChains: {
        Arbitrum: rootState({
          activeRootPostedAt: undefined,
          nextRootActiveAt,
        }),
      },
    }).decisions,
    [{ action: 'claim' }],
  );
});

test('much more pending waits for the next root; a little is left for later', t => {
  decided(
    t,
    plan([usdcReward(5, { pendingAmount: usd(1), pendingUusd: usd(1) })])
      .decisions,
    [{ action: 'deferred', reason: /more pending for the next root/ }],
  );
  const p = plan([
    usdcReward(5, { pendingAmount: usd(0.1), pendingUusd: usd(0.1) }),
  ]);
  decided(t, p.decisions, [{ action: 'claim' }]);
  matches(t, p.flags, [/more pending is left for later/]);
  // Nothing claimable yet: pending only.
  decided(
    t,
    plan([
      usdcReward(0, {
        cumulativeAmount: 0n,
        claimedAmount: 0n,
        pendingAmount: usd(3),
        pendingUusd: usd(3),
      }),
    ]).decisions,
    [{ action: 'deferred', reason: /pending, not in a root yet/ }],
  );
});

test('gas above the limit defers; busy and cosmos-owned portfolios are flagged', t => {
  decided(
    t,
    plan([usdcReward(5)], {
      chains: {
        Arbitrum: { ...okChain(), gas: checkGas('Arbitrum', 10n ** 12n) },
      },
    }).decisions,
    [{ action: 'deferred', reason: /gas above/ }],
  );
  const busy = plan([usdcReward(5)], {
    payoutChain: undefined,
    status: {
      positionKeys: [],
      policyVersion: 3,
      rebalanceCount: 1,
      flowsRunning: { flow2: {} },
    },
    balances: { '@Arbitrum': usd(2) },
  });
  t.false(busy.ready);
  matches(t, busy.flags, [/flows running: flow2/, /cosmos-owned/]);
});

test('compareWithConfirmed: claims must name the same tokens and owe about the same', t => {
  const before = plan([usdcReward(5)]);
  t.deepEqual(compareWithConfirmed(before, plan([usdcReward(5.04)])), []);
  matches(t, compareWithConfirmed(before, plan([usdcReward(6)])), [
    /claimable moved by more than 100 bps/,
  ]);
  matches(
    t,
    compareWithConfirmed(
      before,
      plan([usdcReward(5, { tokenId: WRAPPED_COMP })]),
    ),
    [/steps changed/],
  );
});

test('the dust override claims anything above the dust epsilon, on any chain', t => {
  const tiny = usdcReward(0.0014, {
    tokenId: WRAPPED_COMP,
    paysUsdc: false,
  });
  const offPayout = { payoutChain: 'Base' };
  decided(t, plan([tiny], offPayout).decisions, [{ action: 'dust' }]);
  decided(
    t,
    plan([tiny], { ...offPayout, thresholds: DUST_OVERRIDE_THRESHOLDS })
      .decisions,
    [{ action: 'claim' }],
  );
  decided(
    t,
    plan([usdcReward(0.00009)], { thresholds: DUST_OVERRIDE_THRESHOLDS })
      .decisions,
    [{ action: 'dust' }],
  );
});
