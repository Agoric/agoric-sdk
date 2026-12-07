/** @file tests for wind-down planning (AGO-1825) */
import test from 'ava';
import type { ExecutionContext } from 'ava';

import type {
  AssetPlaceRef,
  FundsFlowPlan,
  MovementDesc,
} from '@agoric/portfolio-api';
import type { TargetAllocation } from '@aglocal/portfolio-contract/src/type-guards.ts';
import { TEST_NETWORK } from '@aglocal/portfolio-contract/tools/network/test-network.js';
import { AmountMath } from '@agoric/ertp';
import type { Brand, NatAmount } from '@agoric/ertp/src/types.js';
import { chainOf, isInstrumentId } from '@agoric/portfolio-api/src/places.js';
import PROD_NETWORK from '@agoric/portfolio-api/src/network/prod-network.js';
import { TargetBalanceError } from '@agoric/portfolio-api/src/target-balances.js';
import { Far } from '@endo/pass-style';

import type { PlannerContext } from '../src/plan-deposit.ts';
import {
  planWindDownDeposit,
  planWindDownRebalance,
  planWindDownWithdraw,
} from '../src/plan-wind-down.ts';
import { mockGasEstimator } from './mocks.ts';

const brand = Far('mock brand') as Brand<'nat'>;
const feeBrand = Far('fee brand (BLD)') as Brand<'nat'>;
const usdc = (x: number) => AmountMath.make(brand, BigInt(Math.round(x * 1e6)));

type Balances = Partial<Record<AssetPlaceRef, number>>;
const balances = (b: Balances) =>
  Object.fromEntries(
    Object.entries(b).map(([place, x]) => [place, usdc(x!)]),
  ) as Partial<Record<AssetPlaceRef, NatAmount>>;

const context = (
  current: Balances,
  targetAllocation?: Partial<Record<string, bigint>>,
  extra: Partial<PlannerContext<AssetPlaceRef, keyof TargetAllocation>> = {},
) => ({
  brand,
  feeBrand,
  network: TEST_NETWORK,
  gasEstimator: mockGasEstimator,
  currentBalances: balances(current),
  targetAllocation: targetAllocation as TargetAllocation | undefined,
  ...extra,
});

const emptyPlan = harden({ flow: [], order: undefined });

/** Net change per place implied by the plan's steps. */
const netChanges = (plan: FundsFlowPlan) => {
  const net: Record<string, bigint> = {};
  for (const { src, dest, amount } of plan.flow as MovementDesc[]) {
    net[src] = (net[src] ?? 0n) - amount.value;
    net[dest] = (net[dest] ?? 0n) + amount.value;
  }
  return Object.fromEntries(Object.entries(net).filter(([_p, v]) => v !== 0n));
};

const assertNoNewPositions = (t: ExecutionContext, plan: FundsFlowPlan) => {
  for (const { dest } of plan.flow as MovementDesc[]) {
    t.false(isInstrumentId(dest), `no step may end in instrument ${dest}`);
  }
};

const assertSameChainSteps = (t: ExecutionContext, plan: FundsFlowPlan) => {
  for (const { src, dest } of plan.flow as MovementDesc[]) {
    t.is(
      chainOf(src),
      chainOf(dest),
      `${src} -> ${dest} must stay on one chain`,
    );
  }
};

test('deposits are rejected', async t => {
  await t.throwsAsync(
    planWindDownDeposit({
      ...context({ Aave_Arbitrum: 100 }, { Aave_Arbitrum: 1n }),
      amount: usdc(50),
      fromChain: 'Arbitrum',
    }),
    { instanceOf: TargetBalanceError, message: /no longer accepts deposits/ },
  );
});

test('rebalance exits a removed instrument into its own chain account', async t => {
  const plan = await planWindDownRebalance(
    context(
      { Aave_Arbitrum: 100, Aave_Base: 100 },
      // Aave_Ethereum is new and must not be entered.
      { Aave_Arbitrum: 1n, Aave_Ethereum: 1n },
    ),
  );
  assertNoNewPositions(t, plan);
  assertSameChainSteps(t, plan);
  t.deepEqual(netChanges(plan), {
    Aave_Base: -usdc(100).value,
    '@Base': usdc(100).value,
  });
});

test('rebalance ignores weight changes among kept instruments', async t => {
  const ctx = (alloc: Record<string, bigint>) =>
    context({ Aave_Arbitrum: 150, Aave_Base: 50 }, alloc);
  // Drifted portfolio, same allocation again.
  t.deepEqual(
    await planWindDownRebalance(ctx({ Aave_Arbitrum: 1n, Aave_Base: 1n })),
    emptyPlan,
  );
  // Reweighting toward the smaller position doesn't top it up.
  t.deepEqual(
    await planWindDownRebalance(ctx({ Aave_Arbitrum: 1n, Aave_Base: 3n })),
    emptyPlan,
  );
  // Removing an instrument exits it, even if the rest of the weight moves to
  // the remaining one.
  const plan = await planWindDownRebalance(ctx({ Aave_Arbitrum: 1n }));
  t.deepEqual(netChanges(plan), {
    Aave_Base: -usdc(50).value,
    '@Base': usdc(50).value,
  });
});

test('rebalance cuts kept positions by the same factor to reach the cash share', async t => {
  const plan = await planWindDownRebalance(
    context(
      { Aave_Arbitrum: 150, Aave_Base: 50 },
      // Half cash, weighted on a chain the portfolio has no funds on.
      { Aave_Arbitrum: 1n, Aave_Base: 1n, '@Ethereum': 2n },
    ),
  );
  assertNoNewPositions(t, plan);
  assertSameChainSteps(t, plan);
  t.deepEqual(netChanges(plan), {
    Aave_Arbitrum: -usdc(75).value,
    '@Arbitrum': usdc(75).value,
    Aave_Base: -usdc(25).value,
    '@Base': usdc(25).value,
  });
});

test('rebalance moves nothing when cash already meets the cash share', async t => {
  const plan = await planWindDownRebalance(
    context(
      { Aave_Arbitrum: 50, '@Base': 50 },
      { Aave_Arbitrum: 1n, '@Arbitrum': 1n },
    ),
  );
  t.deepEqual(plan, emptyPlan);
});

test('rebalance respects withdraw blocks and liquidity limits', async t => {
  const plan = await planWindDownRebalance(
    context(
      { Aave_Arbitrum: 100, Aave_Base: 100, Aave_Ethereum: 100 },
      { '@Arbitrum': 1n },
      {
        instrumentBlocks: {
          noDepositInstruments: new Set(),
          noWithdrawInstruments: new Set(['Aave_Base' as AssetPlaceRef]),
        },
        instrumentLiquidity: { Aave_Ethereum: usdc(10).value },
      },
    ),
  );
  assertNoNewPositions(t, plan);
  t.deepEqual(netChanges(plan), {
    Aave_Arbitrum: -usdc(100).value,
    '@Arbitrum': usdc(100).value,
    // 90% of available liquidity
    Aave_Ethereum: -usdc(9).value,
    '@Ethereum': usdc(9).value,
  });
});

test('rebalance with no allocation is empty', async t => {
  t.deepEqual(
    await planWindDownRebalance(context({ Aave_Arbitrum: 100 })),
    emptyPlan,
  );
});

test('rebalance rejects an allocation without positive weight', async t => {
  await t.throwsAsync(
    planWindDownRebalance(context({ Aave_Arbitrum: 100 }, { Aave_Base: 0n })),
    { instanceOf: TargetBalanceError },
  );
});

test('withdraw takes from the destination chain first and tops up nothing', async t => {
  const plan = await planWindDownWithdraw({
    ...context(
      { '@Arbitrum': 10, Aave_Arbitrum: 100, Aave_Base: 100 },
      // The former planner would have topped up Aave_Base here.
      { Aave_Arbitrum: 1n, Aave_Base: 3n },
    ),
    amount: usdc(50),
    toChain: 'Arbitrum',
  });
  assertNoNewPositions(t, plan);
  assertSameChainSteps(t, plan);
  t.deepEqual(netChanges(plan), {
    '@Arbitrum': -usdc(10).value,
    Aave_Arbitrum: -usdc(40).value,
    '-Arbitrum': usdc(50).value,
  });
});

test('withdraw takes from other chains only as needed, account first', async t => {
  const plan = await planWindDownWithdraw({
    ...context({
      Aave_Arbitrum: 20,
      '@Base': 5,
      Aave_Base: 100,
      Aave_Ethereum: 10,
    }),
    amount: usdc(60),
    toChain: 'Arbitrum',
  });
  assertNoNewPositions(t, plan);
  t.deepEqual(netChanges(plan), {
    Aave_Arbitrum: -usdc(20).value,
    // Base has the most available, so it alone supplies the rest.
    '@Base': -usdc(5).value,
    Aave_Base: -usdc(35).value,
    '-Arbitrum': usdc(60).value,
  });
});

const prodContext = (current: Balances) =>
  context(current, {}, { network: { ...PROD_NETWORK, debug: false } });

test('withdraw moves a route minimum and leaves the excess in the destination account', async t => {
  const plan = await planWindDownWithdraw({
    ...prodContext({ Aave_Ethereum: 1000, '@Base': 100 }),
    amount: usdc(100.5),
    toChain: 'Base',
  });
  assertNoNewPositions(t, plan);
  t.deepEqual(netChanges(plan), {
    // The route minimum is 1 USDC; 0.5 of it isn't needed.
    Aave_Ethereum: -usdc(1).value,
    '@Base': -usdc(99.5).value,
    '-Base': usdc(100.5).value,
  });
});

test('withdraw combines chains when the last need is below a route minimum', async t => {
  const plan = await planWindDownWithdraw({
    ...prodContext({ '@Ethereum': 1.2, '@Arbitrum': 1 }),
    amount: usdc(2),
    toChain: 'Base',
  });
  assertNoNewPositions(t, plan);
  t.deepEqual(netChanges(plan), {
    '@Ethereum': -usdc(1.2).value,
    '@Arbitrum': -usdc(1).value,
    '@Base': usdc(0.2).value,
    '-Base': usdc(2).value,
  });
});

test('withdraw leaves no less than a route minimum on another chain', async t => {
  const plan = await planWindDownWithdraw({
    ...prodContext({ '@Ethereum': 0.3, Aave_Ethereum: 10.2 }),
    amount: usdc(10),
    toChain: 'Base',
  });
  assertNoNewPositions(t, plan);
  t.deepEqual(netChanges(plan), {
    '@Ethereum': -usdc(0.3).value,
    Aave_Ethereum: -usdc(10.2).value,
    '@Base': usdc(0.5).value,
    '-Base': usdc(10).value,
  });
  // But a chain keeping at least the route minimum isn't swept.
  const plan2 = await planWindDownWithdraw({
    ...prodContext({ Aave_Ethereum: 11 }),
    amount: usdc(10),
    toChain: 'Base',
  });
  t.deepEqual(netChanges(plan2), {
    Aave_Ethereum: -usdc(10).value,
    '-Base': usdc(10).value,
  });
});

test('withdraw withdraws what is available', async t => {
  const plan = await planWindDownWithdraw({
    ...context(
      { Aave_Ethereum: 100, Compound_Ethereum: 100 },
      {},
      {
        instrumentLiquidity: {
          Aave_Ethereum: usdc(10).value,
          Compound_Ethereum: usdc(20).value,
        },
      },
    ),
    amount: usdc(50),
    toChain: 'Ethereum',
  });
  t.deepEqual(netChanges(plan), {
    Compound_Ethereum: -usdc(18).value,
    Aave_Ethereum: -usdc(9).value,
    '-Ethereum': usdc(27).value,
  });
});

test('withdraw rejects when nothing is available', async t => {
  await t.throwsAsync(
    planWindDownWithdraw({
      ...context(
        { Aave_Ethereum: 100 },
        {},
        { instrumentLiquidity: { Aave_Ethereum: 0n } },
      ),
      amount: usdc(50),
      toChain: 'Ethereum',
    }),
    { instanceOf: TargetBalanceError, message: /No funds/ },
  );
});

const assertNoEvmCctpV1 = (t: ExecutionContext, plan: FundsFlowPlan) => {
  for (const { src, dest } of plan.flow as MovementDesc[]) {
    const fromEvm = !['agoric', 'noble'].includes(chainOf(src));
    const toCosmos = ['agoric', 'noble'].includes(chainOf(dest));
    t.false(fromEvm && toCosmos, `${src} -> ${dest} would burn on CCTP v1`);
  }
};

test('withdraw to Agoric rejects when all funds are on EVM chains', async t => {
  await t.throwsAsync(
    planWindDownWithdraw({
      ...prodContext({ '@Avalanche': 40, Aave_Arbitrum: 100 }),
      amount: usdc(40),
      toChain: 'agoric',
    }),
    { instanceOf: TargetBalanceError, message: /Convert the portfolio/ },
  );
});

test('withdraw to Agoric takes only from Agoric and Noble', async t => {
  const plan = await planWindDownWithdraw({
    ...prodContext({ '@agoric': 5, USDN: 10, Aave_Arbitrum: 100 }),
    amount: usdc(50),
  });
  assertNoEvmCctpV1(t, plan);
  t.deepEqual(netChanges(plan), {
    '@agoric': -usdc(5).value,
    USDN: -usdc(10).value,
    '<Cash>': usdc(15).value,
  });
});

test('withdraw to an EVM chain still moves funds out of Agoric and Noble', async t => {
  const plan = await planWindDownWithdraw({
    ...prodContext({ '@agoric': 20, USDN: 30, Aave_Base: 100 }),
    amount: usdc(150),
    toChain: 'Arbitrum',
  });
  assertNoEvmCctpV1(t, plan);
  assertNoNewPositions(t, plan);
  const net = netChanges(plan);
  t.is(net['-Arbitrum'], usdc(150).value);
  t.is(net['@agoric'], -usdc(20).value);
  t.is(net.USDN, -usdc(30).value);
  t.is(net.Aave_Base, -usdc(100).value);
});
