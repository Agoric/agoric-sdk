/**
 * @file Wind-down phase 1: exit principal positions (Aave, Compound) into the
 * account on the position's own chain (AGO-1813).
 *
 * Pure planning: every input is an observation passed in, so the same inputs
 * always give the same plan. Each portfolio gets at most one `rebalance` flow
 * per round:
 *
 * - a position that fits the withdrawal cap is exited with `withdraw.max`, so
 *   interest accrued until execution doesn't leave dust behind;
 * - a larger position is cut by an exact amount (a chunk), and exited in later
 *   rounds;
 * - dust, positions on chains with elevated gas, and positions without
 *   liquidity data are left for later, with a reason.
 */
import type { TypedHoldingDetail } from '@agoric/portfolio-api';
import { PoolPlaces } from '@agoric/portfolio-api/src/places.js';
import {
  ACCOUNT_DUST_EPSILON,
  isERC4626MorphoInstrumentId,
} from '@agoric/portfolio-api';

import type { GasCheck } from './gas-gate.ts';

/** micro-USD (or micro-USDC, treated at parity) */
type Uusd = bigint;

export const BLD_PER_STEP_UBLD = 5_000_000n;

/**
 * The minimum a full exit (`withdraw.max`) states: the observed balance, less
 * 1 bp (at least 1 uusdc) for rounding in `balanceOf`. Principal only grows,
 * so the onchain check (the position holds at least this before withdrawing)
 * passes, and YDS shows about the amount moved instead of 0.
 */
export const exitMinimum = (observed: bigint): bigint => {
  const slack = observed / 10_000n > 1n ? observed / 10_000n : 1n;
  return observed > slack ? observed - slack : 0n;
};

export type WindDownThresholds = {
  /**
   * Never act on less than this, whatever the gas. Defaults to the dust
   * epsilon below which the planner and UI ignore balances.
   */
  minUusd: Uusd;
  /** Never act on less than this multiple of the step's estimated gas cost. */
  gasMultiple: bigint;
  /** Share of available liquidity one step may take. */
  liquidityBps: bigint;
  /** Share of the instrument's TVL one step may take. */
  tvlBps: bigint;
  /** Largest amount one step may take. */
  maxStepUusd: Uusd;
  /** Flag portfolios moving more than this in one flow. */
  largeFlowUusd: Uusd;
  /**
   * Leave a chain alone when everything the portfolio holds there (positions
   * and account) is less than this, unless it's the chain the owner is paid
   * on: its proceeds would not be worth moving to the payout chain.
   */
  minChainUusd: Uusd;
};

export const DEFAULT_THRESHOLDS: WindDownThresholds = harden({
  minUusd: ACCOUNT_DUST_EPSILON,
  gasMultiple: 10n,
  liquidityBps: 9_000n,
  tvlBps: 2_500n,
  maxStepUusd: 1_000_000_000_000n,
  largeFlowUusd: 100_000_000_000n,
  minChainUusd: 1_000_000n,
});

export type InstrumentMarket = {
  /** Available liquidity, if observed. */
  liquidityUusd?: Uusd;
  tvlUusd?: Uusd;
};

export type ChainConditions = {
  /** The spike gate, on the base fee alone. */
  gas: GasCheck;
  /** Current median priority fee (tip), in wei per gas unit. */
  priorityFeeWei?: bigint;
  /**
   * Estimated cost of one step's EVM gas at current prices: base fee plus
   * tip, and on OP-stack chains the L1 data fee.
   */
  stepGasUusd: Uusd;
};

/** What the contract publishes about a portfolio, as far as planning needs. */
export type PortfolioStatusView = {
  positionKeys: string[];
  policyVersion: number;
  rebalanceCount: number;
  sourceAccountId?: string;
  flowsRunning?: Record<string, unknown>;
};

export type PositionAction =
  | 'exit'
  | 'chunk'
  | 'dust'
  | 'deferred'
  | 'later-phase'
  | 'report-only'
  | 'empty';

export type PositionDecision = {
  place: string;
  chain?: string;
  /** Observed balance; undefined if it couldn't be read. */
  balanceUusd?: Uusd;
  action: PositionAction;
  /** What the step takes: exact for a chunk, the observed balance for an exit. */
  takeUusd?: Uusd;
  reason?: string;
};

/** A plan step, without brands, so that it can be stored as JSON. */
export type PlainStep = {
  src: string;
  dest: string;
  /** micro-USDC; a minimum when `withdraw.max`, otherwise exact */
  amount: bigint;
  /** ubld */
  fee: bigint;
  withdraw?: { max: true };
};

export type PortfolioPhasePlan = {
  portfolioKey: `portfolio${number}`;
  portfolioId: number;
  type: 'rebalance';
  syncState: { policyVersion: number; rebalanceCount: number };
  /** The chain the owner is paid on, if known. */
  payoutChain?: string;
  /** False while a flow of this portfolio is running. */
  ready: boolean;
  steps: PlainStep[];
  holdings: TypedHoldingDetail[];
  decisions: PositionDecision[];
  /** Value the steps move, counting exits at their observed balance. */
  moveUusd: Uusd;
  /** Things a reviewer should look at before confirming. */
  flags: string[];
};

const bigintMin = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const bigintMax = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));

/** `$1,234.56`, rounded down to the cent; SES has no locale formatting. */
export const formatUsd = (uusd: bigint) => {
  const sign = uusd < 0n ? '-' : '';
  const abs = uusd < 0n ? -uusd : uusd;
  if (abs < 1_000_000n) {
    // Below $1, show hundredths of a cent: dust limits can be that small.
    return `${sign}$0.${`${abs / 100n}`.padStart(4, '0')}`;
  }
  const cents = abs / 10_000n;
  const dollars = `${cents / 100n}`.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${dollars}.${`${cents % 100n}`.padStart(2, '0')}`;
};

/** The phase a position belongs to; positions of other kinds are only reported. */
export const classifyPosition = (
  place: string,
):
  | { chain: string; phase: 'principal' | 'shares' | 'report-only' }
  | undefined => {
  if (!Object.hasOwn(PoolPlaces, place)) return undefined;
  const { protocol, chainName } = PoolPlaces[place as keyof typeof PoolPlaces];
  if (protocol === 'Aave' || protocol === 'Compound') {
    return { chain: chainName, phase: 'principal' };
  }
  if (isERC4626MorphoInstrumentId(place as any)) {
    return { chain: chainName, phase: 'shares' };
  }
  return { chain: chainName, phase: 'report-only' };
};

/**
 * Decide what to take from one principal position this round.
 */
export const decidePrincipalPosition = ({
  place,
  chain,
  balanceUusd,
  market,
  conditions,
  thresholds,
}: {
  place: string;
  chain: string;
  balanceUusd: Uusd | undefined;
  market: InstrumentMarket | undefined;
  conditions: ChainConditions | undefined;
  thresholds: WindDownThresholds;
}): PositionDecision => {
  const base = { place, chain, balanceUusd };
  if (balanceUusd === undefined) {
    return { ...base, action: 'deferred', reason: 'balance not observed' };
  }
  if (balanceUusd === 0n) return { ...base, action: 'empty' };
  if (!conditions) {
    return { ...base, action: 'deferred', reason: 'no gas data for chain' };
  }
  const minUusd = bigintMax(
    thresholds.minUusd,
    thresholds.gasMultiple * conditions.stepGasUusd,
  );
  if (balanceUusd < minUusd) {
    return {
      ...base,
      action: 'dust',
      reason: `below ${formatUsd(minUusd)} (${thresholds.gasMultiple}x step gas, or the dust epsilon)`,
    };
  }
  if (!conditions.gas.ok) {
    return {
      ...base,
      action: 'deferred',
      reason: 'gas above 150% of 30-day median',
    };
  }
  if (market?.liquidityUusd === undefined) {
    return { ...base, action: 'deferred', reason: 'no liquidity data' };
  }
  const caps = [
    (market.liquidityUusd * thresholds.liquidityBps) / 10_000n,
    thresholds.maxStepUusd,
  ];
  if (market.tvlUusd !== undefined) {
    caps.push((market.tvlUusd * thresholds.tvlBps) / 10_000n);
  }
  const cap = bigintMin(...caps);
  if (balanceUusd <= cap) {
    return { ...base, action: 'exit', takeUusd: balanceUusd };
  }
  // Don't leave behind less than could be withdrawn on its own.
  let take = cap;
  if (balanceUusd - take < minUusd) take = balanceUusd - minUusd;
  // Whole dollars, so that amounts are easy to check.
  take -= take % 1_000_000n;
  if (take < minUusd) {
    return {
      ...base,
      action: 'deferred',
      reason: `withdrawal cap ${formatUsd(cap)} too low`,
    };
  }
  const rounds = (balanceUusd + take - 1n) / take;
  return {
    ...base,
    action: 'chunk',
    takeUusd: take,
    reason: `cap ${formatUsd(cap)}; about ${rounds} rounds`,
  };
};

/**
 * Plan one portfolio's principal exits for this round.
 */
export const planPrincipalPhase = ({
  portfolioKey,
  status,
  balances,
  markets,
  chains,
  usdcTokenIds,
  payoutChain,
  thresholds = DEFAULT_THRESHOLDS,
}: {
  portfolioKey: `portfolio${number}`;
  status: PortfolioStatusView;
  /** Observed balances of positions and of chain accounts (`@Chain`). */
  balances: Partial<Record<string, Uusd>>;
  /**
   * The chain the owner is paid on (that of `sourceAccountId`); undefined for
   * a cosmos-owned portfolio, which has none yet.
   */
  payoutChain?: string;
  markets: Partial<Record<string, InstrumentMarket>>;
  chains: Partial<Record<string, ChainConditions>>;
  usdcTokenIds: Partial<Record<string, string>>;
  thresholds?: WindDownThresholds;
}): PortfolioPhasePlan => {
  const portfolioId = Number(portfolioKey.replace(/^portfolio/, ''));
  const decisions: PositionDecision[] = [];
  const steps: PlainStep[] = [];
  const holdings: TypedHoldingDetail[] = [];
  const flags: string[] = [];
  let moveUusd = 0n;

  /** Per chain: total observed, or undefined if any of it wasn't observed. */
  const chainTotals = new Map<string, Uusd | undefined>();
  for (const place of status.positionKeys) {
    const chain = classifyPosition(place)?.chain;
    if (!chain) continue;
    if (!chainTotals.has(chain)) chainTotals.set(chain, balances[`@${chain}`]);
    const total = chainTotals.get(chain);
    const balance = balances[place];
    chainTotals.set(
      chain,
      total === undefined || balance === undefined
        ? undefined
        : total + balance,
    );
  }

  for (const place of [...status.positionKeys].sort()) {
    const kind = classifyPosition(place);
    const balanceUusd = balances[place];
    if (!kind) {
      decisions.push({
        place,
        balanceUusd,
        action: 'report-only',
        reason: 'unknown instrument',
      });
      continue;
    }
    const { chain, phase } = kind;
    if (phase !== 'principal') {
      if (balanceUusd !== 0n) {
        decisions.push({
          place,
          chain,
          balanceUusd,
          action: phase === 'shares' ? 'later-phase' : 'report-only',
        });
      }
      continue;
    }
    const chainTotal = chainTotals.get(chain);
    let decision: PositionDecision;
    // Unobserved and empty positions are handled by decidePrincipalPosition.
    const offPayout = !!balanceUusd && chain !== payoutChain;
    if (offPayout && chainTotal === undefined) {
      decision = {
        place,
        chain,
        balanceUusd,
        action: 'deferred',
        reason: `${chain} total not observed`,
      };
    } else if (offPayout && chainTotal! < thresholds.minChainUusd) {
      decision = {
        place,
        chain,
        balanceUusd,
        action: 'dust',
        reason: `${chain} holds ${formatUsd(chainTotal!)} in all, below ${formatUsd(thresholds.minChainUusd)}, and is not the payout chain`,
      };
    } else {
      decision = decidePrincipalPosition({
        place,
        chain,
        balanceUusd,
        market: markets[place],
        conditions: chains[chain],
        thresholds,
      });
    }
    decisions.push(decision);
    const dest = `@${chain}`;
    if (decision.action === 'exit') {
      const tokenId = usdcTokenIds[chain];
      if (!tokenId) {
        decision.action = 'deferred';
        decision.reason = `no USDC token configured for ${chain}`;
        continue;
      }
      steps.push({
        src: place,
        dest,
        amount: exitMinimum(balanceUusd!),
        fee: BLD_PER_STEP_UBLD,
        withdraw: { max: true },
      });
      holdings.push({
        place: place as any,
        kind: 'principal',
        tokenId: tokenId.toLowerCase() as `0x${string}`,
        amount: balanceUusd!,
        valueUusd: balanceUusd!,
      });
      moveUusd += balanceUusd!;
    } else if (decision.action === 'chunk') {
      steps.push({
        src: place,
        dest,
        amount: decision.takeUusd!,
        fee: BLD_PER_STEP_UBLD,
      });
      moveUusd += decision.takeUusd!;
      flags.push(
        `partial exit of ${place}: ${formatUsd(decision.takeUusd!)} of ${formatUsd(balanceUsdOrZero(decision))} (${decision.reason})`,
      );
    }
  }

  const ready = Object.keys(status.flowsRunning ?? {}).length === 0;
  if (steps.length) {
    if (!ready)
      flags.push(
        `flows running: ${Object.keys(status.flowsRunning!).join(', ')}`,
      );
    if (!status.sourceAccountId) {
      flags.push('cosmos-owned portfolio (no EVM owner)');
    } else if (!payoutChain) {
      flags.push(`unknown payout chain for ${status.sourceAccountId}`);
    }
    if (moveUusd >= thresholds.largeFlowUusd)
      flags.push(`large flow: ${formatUsd(moveUusd)}`);
    for (const d of decisions) {
      if (d.action === 'deferred')
        flags.push(`${d.place} deferred: ${d.reason}`);
      if (d.action === 'report-only' && d.balanceUusd) {
        flags.push(
          `${d.place} not handled by the tool yet (${formatUsd(d.balanceUusd)})`,
        );
      }
    }
  }

  return harden({
    portfolioKey,
    portfolioId,
    type: 'rebalance' as const,
    syncState: {
      policyVersion: status.policyVersion,
      rebalanceCount: status.rebalanceCount,
    },
    ...(payoutChain && { payoutChain }),
    ready,
    steps,
    holdings,
    decisions,
    moveUusd,
    flags,
  });
};

const balanceUsdOrZero = (d: PositionDecision) => d.balanceUusd ?? 0n;
