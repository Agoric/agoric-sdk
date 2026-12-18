/**
 * @file Wind-down exits: take every exitable position, principal (Aave,
 * Compound) and shares (Morpho vaults), into the account on the position's
 * own chain, all in one plan (AGO-1813).
 *
 * Pure planning: every input is an observation passed in, so the same inputs
 * always give the same plan. Each portfolio gets at most one `rebalance` flow
 * per round:
 *
 * - a position that fits the withdrawal cap is exited with `withdraw.max`, so
 *   interest accrued until execution doesn't leave dust behind;
 * - a larger position is cut by a chunk, and exited in later rounds: an exact
 *   USDC amount for principal, a number of shares (`withdraw.amountOfShares`)
 *   for shares;
 * - exits and share chunks state their current value less 1 bp as the
 *   minimum the contract enforces, which is also the amount YDS shows;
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

/**
 * For testing on small portfolios (`--dust-override`): act on anything above
 * the dust epsilon, whatever the gas and the chain total. Only where one
 * step's gas costs at most MAX_OVERRIDE_STEP_GAS_UUSD, so that the test stays
 * cheap.
 */
export const DUST_OVERRIDE_THRESHOLDS: WindDownThresholds = harden({
  ...DEFAULT_THRESHOLDS,
  minUusd: ACCOUNT_DUST_EPSILON,
  gasMultiple: 0n,
  minChainUusd: 0n,
});

/** $0.05: cheap L2s pass, Ethereum does not. */
export const MAX_OVERRIDE_STEP_GAS_UUSD = 50_000n;

/**
 * The most `--max-step-gas` can raise MAX_OVERRIDE_STEP_GAS_UUSD to, for a
 * test on Ethereum. The base fee gate still applies on top.
 */
export const MAX_OVERRIDE_STEP_GAS_CEILING_UUSD = 1_000_000n;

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

/**
 * A step's gas cost, for dust thresholds: while gas is above the spike gate,
 * what the step would cost at the gate's limit (scaling the whole estimate
 * by the base fee, roughly). A spike then defers a step that is worth taking
 * at normal prices, rather than making it dust.
 */
export const dustStepGasUusd = ({ gas, stepGasUusd }: ChainConditions) =>
  gas.ok || gas.currentWei <= 0n
    ? stepGasUusd
    : (stepGasUusd * gas.limitWei) / gas.currentWei;

/**
 * The chain's conditions at the gas we expect to exit at: the base fee now,
 * or a low base fee a wind-down can wait for (`usualWei`, e.g. the 30-day
 * 25th percentile) if it is higher now than that, scaling the whole step
 * estimate by the base fee, roughly. For judging which positions are dust for
 * good: one that is dust now but not at low gas waits for cheaper gas rather
 * than being left behind, and a spike can't make real holdings look like
 * dust.
 */
export const atExpectedGas = (
  conditions: ChainConditions,
  usualWei: bigint,
): ChainConditions => {
  const { gas, stepGasUusd } = conditions;
  const expectedWei = gas.currentWei < usualWei ? gas.currentWei : usualWei;
  return harden({
    ...conditions,
    gas: { ...gas, currentWei: expectedWei, ok: true },
    stepGasUusd:
      gas.currentWei > expectedWei
        ? (stepGasUusd * expectedWei) / gas.currentWei
        : stepGasUusd,
  });
};

/** What the contract publishes about a portfolio, as far as planning needs. */
export type PortfolioStatusView = {
  positionKeys: string[];
  policyVersion: number;
  rebalanceCount: number;
  sourceAccountId?: string;
  flowsRunning?: Record<string, unknown>;
  /** The id of the latest flow, as `flow${flowCount}`. */
  flowCount?: number;
  /** An owner transfer to EVM, while it awaits the new owner's acceptance. */
  pendingOwnerTransfer?: { evmAddress: string };
};

/**
 * What a reviewer should know about who the portfolio's payout goes to, when
 * it isn't simply its EVM owner. Without an EVM owner (`sourceAccountId`), the
 * contract pays the wind-down recovery account, if it has one, on that
 * account's chain: then `payoutChain` is that chain.
 */
export const payeeFlag = (
  status: Pick<PortfolioStatusView, 'sourceAccountId'>,
  payoutChain: string | undefined,
): string | undefined => {
  if (status.sourceAccountId) {
    return payoutChain
      ? undefined
      : `unknown payout chain for ${status.sourceAccountId}`;
  }
  return payoutChain
    ? `cosmos-owned portfolio: paid to the recovery account on ${payoutChain}`
    : 'cosmos-owned portfolio (no EVM owner)';
};

/**
 * The tool waits while the portfolio's latest flow is running, so as not to
 * compete with it for funds, as `startWindDown` itself did before it let
 * wind-down flows start beside running flows. An older flow left running
 * (stuck) does not hold it back, so it is flagged instead. Without
 * `flowCount`, any running flow holds it back. `allowRunningFlows` lets the
 * operator go ahead beside flows known to be stuck.
 */
export const runningFlows = (
  status: Pick<PortfolioStatusView, 'flowsRunning' | 'flowCount'>,
): { ready: boolean; flag?: string } => {
  const running = Object.keys(status.flowsRunning ?? {});
  if (!running.length) return { ready: true };
  const latest =
    status.flowCount === undefined ? undefined : `flow${status.flowCount}`;
  const ready = latest !== undefined && !running.includes(latest);
  return {
    ready,
    flag: ready
      ? `older flows still running: ${running.join(', ')}; only the latest flow holds a plan back`
      : `flows running: ${running.join(', ')}`,
  };
};

/**
 * Let a plan that a running flow holds back go ahead beside flows the
 * operator named as stuck. The contract lets wind-down flows start beside
 * running flows; the tool refuses unless told, since two flows could compete
 * for the same funds. A running flow not named still holds the plan back.
 */
export const allowRunningFlows = <P extends PortfolioPhasePlan>(
  plan: P,
  status: Pick<PortfolioStatusView, 'flowsRunning'>,
  allowed: readonly string[],
): P => {
  const running = Object.keys(status.flowsRunning ?? {});
  if (plan.ready || !running.length || !allowed.length) return plan;
  const others = running.filter(f => !allowed.includes(f));
  if (others.length) {
    return harden({
      ...plan,
      flags: [
        ...plan.flags,
        `not allowed by --allow-running: ${others.join(', ')}`,
      ],
    });
  }
  return harden({
    ...plan,
    ready: true,
    flags: [
      `running beside stuck flows (--allow-running): ${running.join(', ')}`,
      ...plan.flags.filter(f => !f.startsWith('flows running')),
    ],
  });
};

export type PositionAction =
  | 'exit'
  | 'chunk'
  | 'claim'
  | 'swap'
  | 'transfer'
  | 'payout'
  | 'dust'
  | 'deferred'
  | 'report-only'
  | 'empty';

export type PositionDecision = {
  place: string;
  /** For a reward: the token it is paid in, as a label. */
  token?: string;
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
  /**
   * micro-USDC: a minimum when `withdraw.max` or `withdraw.amountOfShares`,
   * otherwise exact
   */
  amount: bigint;
  /** ubld */
  fee: bigint;
  withdraw?: { max: true } | { amountOfShares: bigint };
  /** A Merkl claim, selecting `merklClaims[index]` of the plan. */
  claimRewards?: { protocol: 'merkl'; index: number };
  /**
   * A 1inch swap, selecting `oneInchSwaps[index]` of the plan; `amount` is
   * its `minAmountOut`.
   */
  swap?: { provider: '1inch'; index: number };
  /** `{ cctpVersion: 2n }` marks a CCTPv2 transfer between EVM chains. */
  detail?: { cctpVersion: bigint };
};

/**
 * Evidence of a Merkl entitlement, as `startWindDown` takes it in
 * `observations.merklClaims`: the contract derives the claim from it.
 */
export type PlainMerklClaim = {
  accountPlace: `@${string}`;
  distributor: `0x${string}`;
  tokenId: `0x${string}`;
  cumulativeAmount: bigint;
  claimedAmount: bigint;
  proofs: `0x${string}`[];
};

/**
 * 1inch swap instructions, as `startWindDown` takes them in
 * `observations.oneInchSwaps`: the contract derives the swap from them.
 */
export type PlainOneInchSwap = {
  accountPlace: `@${string}`;
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  amountIn: bigint;
  quotedAmountOut: bigint;
  minAmountOut: bigint;
  slippageBps: number;
  /** seconds since the epoch */
  expiresAt: bigint;
  flags: bigint;
  executor: `0x${string}`;
  srcReceiver: `0x${string}`;
  data: `0x${string}`;
  calldataSuffix: `0x${string}`;
};

/**
 * How a position is exited: by USDC amount (principal: Aave, Compound) or by
 * shares (Morpho vaults). Other positions are only reported.
 */
export type ExitKind = 'principal' | 'shares' | 'report-only';

/** An observed share position (Morpho vault). */
export type ShareHolding = {
  shares: bigint;
  /** What redeeming all the shares would pay now (`previewRedeem`). */
  valueUusd: Uusd;
  /** The vault (share token) address. */
  tokenId: string;
};

/** The contract enforces a minimum only up to this many shares. */
export const MAX_MINIMUM_BEARING_SHARES = 10n ** 27n;

export type PortfolioPhasePlan = {
  portfolioKey: `portfolio${number}`;
  portfolioId: number;
  type: 'rebalance' | 'claimRewards' | 'withdraw';
  syncState: { policyVersion: number; rebalanceCount: number };
  /**
   * The chain the portfolio is paid out on, if known: that of its EVM owner,
   * or of the recovery account for a cosmos-owned portfolio.
   */
  payoutChain?: string;
  /**
   * The account a `withdraw` plan pays: the EVM owner (`sourceAccountId`), or
   * the wind-down recovery account. Covered by the digest, so that a reviewer
   * confirms it.
   */
  payee?: string;
  /** False while a flow of this portfolio is running. */
  ready: boolean;
  steps: PlainStep[];
  /**
   * The plan's partial order: present (and empty) when there are several
   * steps, so that they all start at once. Each exit draws only on its own
   * position, so none waits for another. Absent, the contract would run them
   * one after the other.
   */
  order?: [stepIndex: number, prerequisiteIndexes: number[]][];
  holdings: TypedHoldingDetail[];
  /** Evidence the claim steps select, for a `claimRewards` plan. */
  merklClaims?: PlainMerklClaim[];
  /** Instructions the swap steps select, for a `claimRewards` plan. */
  oneInchSwaps?: PlainOneInchSwap[];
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

/** How a position is exited, and on which chain. */
export const classifyPosition = (
  place: string,
): { chain: string; exit: ExitKind } | undefined => {
  if (!Object.hasOwn(PoolPlaces, place)) return undefined;
  const { protocol, chainName } = PoolPlaces[place as keyof typeof PoolPlaces];
  if (protocol === 'Aave' || protocol === 'Compound') {
    return { chain: chainName, exit: 'principal' };
  }
  if (isERC4626MorphoInstrumentId(place as any)) {
    return { chain: chainName, exit: 'shares' };
  }
  return { chain: chainName, exit: 'report-only' };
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
    thresholds.gasMultiple * dustStepGasUusd(conditions),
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
 * Plan one portfolio's exits for this round, in one flow: principal positions
 * (Aave, Compound) by USDC amount, share positions (Morpho vaults) by shares.
 */
export const planExitPhase = ({
  portfolioKey,
  status,
  balances,
  markets,
  chains,
  usdcTokenIds,
  payoutChain,
  shareHoldings = {},
  thresholds = DEFAULT_THRESHOLDS,
}: {
  portfolioKey: `portfolio${number}`;
  status: PortfolioStatusView;
  /**
   * Observed balances of positions and of chain accounts (`@Chain`). For a
   * share position, what redeeming it would pay.
   */
  balances: Partial<Record<string, Uusd>>;
  /** Observed share positions (Morpho vaults). */
  shareHoldings?: Partial<Record<string, ShareHolding>>;
  /**
   * The chain the portfolio is paid out on: that of `sourceAccountId`, or of
   * the recovery account for a cosmos-owned portfolio; undefined if neither.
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
    const { chain } = kind;
    if (kind.exit === 'report-only') {
      if (balanceUusd !== 0n) {
        decisions.push({ place, chain, balanceUusd, action: 'report-only' });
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
    if (decision.action !== 'exit' && decision.action !== 'chunk') continue;
    const defer = (reason: string) => {
      decision.action = 'deferred';
      decision.reason = reason;
      delete decision.takeUusd;
    };
    const take = decision.takeUusd!;
    if (kind.exit === 'shares') {
      const holding = shareHoldings[place];
      if (!holding || holding.shares <= 0n || holding.valueUusd <= 0n) {
        defer('share holding not observed');
        continue;
      }
      // Shares in proportion to the dollars taken, rounded down.
      const shares =
        decision.action === 'exit'
          ? holding.shares
          : (holding.shares * take) / holding.valueUusd;
      if (shares <= 0n) {
        defer('chunk rounds to 0 shares');
        continue;
      }
      if (shares > MAX_MINIMUM_BEARING_SHARES) {
        defer('too many shares for the contract to enforce a minimum');
        continue;
      }
      // What redeeming them pays now, less 1 bp: the minimum the contract
      // enforces, and the amount YDS shows.
      const value = (holding.valueUusd * shares) / holding.shares;
      steps.push({
        src: place,
        dest,
        amount: exitMinimum(value),
        fee: BLD_PER_STEP_UBLD,
        withdraw:
          decision.action === 'exit'
            ? { max: true }
            : { amountOfShares: shares },
      });
      holdings.push({
        place: place as any,
        kind: 'shares',
        tokenId: holding.tokenId.toLowerCase() as `0x${string}`,
        amount: holding.shares,
        valueUusd: holding.valueUusd,
      });
    } else if (decision.action === 'exit') {
      const tokenId = usdcTokenIds[chain];
      if (!tokenId) {
        defer(`no USDC token configured for ${chain}`);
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
    } else {
      steps.push({ src: place, dest, amount: take, fee: BLD_PER_STEP_UBLD });
    }
    moveUusd += take;
    if (decision.action === 'chunk') {
      flags.push(
        `partial exit of ${place}: ${formatUsd(take)} of ${formatUsd(balanceUsdOrZero(decision))} (${decision.reason})`,
      );
    }
  }

  const { ready, flag: flowFlag } = runningFlows(status);
  if (steps.length) {
    if (flowFlag) flags.push(flowFlag);
    const payee = payeeFlag(status, payoutChain);
    if (payee) flags.push(payee);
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
    ...(steps.length > 1 && { order: [] }),
    holdings,
    decisions,
    moveUusd,
    flags,
  });
};

const balanceUsdOrZero = (d: PositionDecision) => d.balanceUusd ?? 0n;
