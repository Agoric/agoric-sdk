/**
 * @file Wind-down reward swaps: swap the reward tokens that claims left in a
 * portfolio's EVM accounts to the chain's USDC through 1inch, in one
 * `claimRewards` flow per portfolio (AGO-1813).
 *
 * Pure planning, like the other phases: every input is an observation passed
 * in. A token is swapped only when:
 *
 * - it has a reference price (CoinGecko), independent of 1inch;
 * - its value is not dust: at least `gasMultiple` times the gas of the swap;
 * - on a chain other than the payout chain, everything there comes to at least
 *   `minChainUusd`;
 * - the 1inch quote is within `maxPriceGapBps` of the reference value, and
 *   its instructions are the plain V6 `swap()` the contract rebuilds.
 *
 * The enforced minimum output is the higher of the quote less the contract's
 * maximum slippage (2%) and the reference value less `maxPriceGapBps`, so the
 * swap reverts rather than sell for less than either allows.
 */
import { ACCOUNT_DUST_EPSILON } from '@agoric/portfolio-api';
import {
  getMinAmountOutForSlippage,
  MAX_ONE_INCH_CALLDATA_SUFFIX_BYTES,
  MAX_REWARD_SWAP_SLIPPAGE_BPS,
} from '@agoric/portfolio-api/src/reward-swaps.js';
import { oneInchRouterABI } from '@aglocal/portfolio-contract/src/interfaces/one-inch.js';
import { decodeFunctionData, encodeFunctionData, type Hex } from 'viem';

import {
  BLD_PER_STEP_UBLD,
  classifyPosition,
  DEFAULT_THRESHOLDS,
  dustStepGasUusd,
  formatUsd,
  type ChainConditions,
  type PlainOneInchSwap,
  type PlainStep,
  type PortfolioPhasePlan,
  type PortfolioStatusView,
  type PositionDecision,
  type WindDownThresholds,
} from './exit-phase.ts';

/** micro-USD (or micro-USDC, treated at parity) */
type Uusd = bigint;

/** The default tolerance between the 1inch quote and the reference value. */
export const MAX_PRICE_GAP_BPS = 200;
/**
 * The most `--slippage-override` may allow, for tests on amounts so small
 * that the route's fixed costs dominate the quote.
 */
export const MAX_PRICE_GAP_OVERRIDE_BPS = 9_000;
/** How long swap instructions stay valid for the contract. */
export const SWAP_INSTRUCTIONS_TTL_S = 30n * 60n;
/** A reference price older than this is not used. */
export const MAX_PRICE_AGE_MS = 60 * 60 * 1000;

/** A reward token held by a portfolio's account, as observed. */
export type RewardTokenBalance = {
  chain: string;
  tokenId: `0x${string}`;
  symbol?: string;
  decimals?: number;
  /** `balanceOf` the account, read on chain. */
  amount: bigint;
  /** Value of `amount` at the reference price; undefined if unpriced. */
  referenceUusd?: Uusd;
  /** Why it has no reference value. */
  priceError?: string;
};

/** The 1inch swap instructions for a token, or why there are none. */
export type SwapQuote =
  | { instructions: PlainOneInchSwap }
  | { error: string; quotedAmountOut?: bigint };

export const swapKey = (chain: string, tokenId: string) =>
  `${chain}:${tokenId.toLowerCase()}`;

const bigintMax = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The 1inch `/swap` response fields the instructions come from. */
export type OneInchSwapResponse = {
  dstAmount: string;
  tx: { from: string; to: string; data: string; value: string };
};

const sameAddress = (a: string | undefined, b: string | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Check a 1inch `/swap` response against what was asked, and against the
 * reference value, and turn it into the instructions the contract takes.
 *
 * @throws {Error} if the response is not a plain V6 `swap()` of exactly
 *   `amountIn` of `tokenIn` for `tokenOut`, paid to `account`, or if its
 *   quote is too far below the reference value
 */
export const makeSwapInstructions = ({
  accountPlace,
  account,
  router,
  tokenIn,
  tokenOut,
  amountIn,
  referenceUusd,
  maxPriceGapBps,
  response,
  nowS,
}: {
  accountPlace: `@${string}`;
  account: `0x${string}`;
  router: `0x${string}`;
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  amountIn: bigint;
  /** The reference value of `amountIn`, in `tokenOut` (USDC) units. */
  referenceUusd: bigint;
  maxPriceGapBps: number;
  response: OneInchSwapResponse;
  /** seconds since the epoch */
  nowS: bigint;
}): PlainOneInchSwap => {
  const { tx } = response;
  const problems = [
    !sameAddress(tx.to, router) && `tx.to ${tx.to} is not the router`,
    !sameAddress(tx.from, account) && `tx.from ${tx.from} is not the account`,
    BigInt(tx.value || 0) !== 0n && `tx.value is ${tx.value}`,
  ].filter(p => !!p);
  if (problems.length) throw Error(`1inch swap: ${problems.join('; ')}`);
  const data = tx.data.toLowerCase() as Hex;
  const { functionName, args } = decodeFunctionData({
    abi: oneInchRouterABI,
    data,
  });
  if (functionName !== 'swap') {
    throw Error(`1inch swap: calls ${functionName}, not swap`);
  }
  // 1inch appends a few bytes after the arguments: keep them apart.
  const encoded = encodeFunctionData({
    abi: oneInchRouterABI,
    functionName,
    args,
  }).toLowerCase();
  if (!data.startsWith(encoded)) {
    throw Error('1inch swap: calldata does not re-encode to itself');
  }
  const calldataSuffix = `0x${data.slice(encoded.length)}` as const;
  const [executor, desc, routeData] = args;
  const suffixBytes = (calldataSuffix.length - 2) / 2;
  const descProblems = [
    !sameAddress(desc.srcToken, tokenIn) && `srcToken ${desc.srcToken}`,
    !sameAddress(desc.dstToken, tokenOut) && `dstToken ${desc.dstToken}`,
    !sameAddress(desc.dstReceiver, account) &&
      `dstReceiver ${desc.dstReceiver}`,
    desc.amount !== amountIn && `amount ${desc.amount}, not ${amountIn}`,
    desc.flags !== 0n && `flags ${desc.flags}`,
    suffixBytes > MAX_ONE_INCH_CALLDATA_SUFFIX_BYTES &&
      `${suffixBytes} bytes after the arguments`,
  ].filter(p => !!p);
  if (descProblems.length) {
    throw Error(`1inch swap: unexpected ${descProblems.join('; ')}`);
  }
  const quotedAmountOut = BigInt(response.dstAmount);
  const floor = ceilDiv(
    referenceUusd * BigInt(10_000 - maxPriceGapBps),
    10_000n,
  );
  if (quotedAmountOut < floor) {
    const gapBps =
      referenceUusd > 0n
        ? ((referenceUusd - quotedAmountOut) * 10_000n) / referenceUusd
        : 0n;
    throw Error(
      `1inch quotes ${formatUsd(quotedAmountOut)}, ${gapBps} bps below the reference ${formatUsd(referenceUusd)} (at most ${maxPriceGapBps} allowed)`,
    );
  }
  const minAmountOut = bigintMax(
    getMinAmountOutForSlippage(quotedAmountOut, MAX_REWARD_SWAP_SLIPPAGE_BPS),
    floor,
  );
  return harden({
    accountPlace,
    tokenIn,
    tokenOut,
    amountIn,
    quotedAmountOut,
    minAmountOut,
    slippageBps: MAX_REWARD_SWAP_SLIPPAGE_BPS,
    expiresAt: nowS + SWAP_INSTRUCTIONS_TTL_S,
    flags: 0n,
    executor: executor.toLowerCase() as `0x${string}`,
    srcReceiver: desc.srcReceiver.toLowerCase() as `0x${string}`,
    data: routeData.toLowerCase() as `0x${string}`,
    calldataSuffix,
  });
};

export type SwapPlanArgs = {
  portfolioKey: `portfolio${number}`;
  status: PortfolioStatusView;
  tokens: RewardTokenBalance[];
  chains: Partial<Record<string, ChainConditions>>;
  /** Observed balances of positions and accounts, for chain totals. */
  balances: Partial<Record<string, Uusd>>;
  /** The chain the owner is paid on; undefined for a cosmos-owned portfolio. */
  payoutChain?: string;
  thresholds?: WindDownThresholds;
};

const tokenLabel = (t: RewardTokenBalance) => t.symbol ?? t.tokenId;

/**
 * Every check that needs no quote: what is left should be quoted. Returns a
 * decision for the tokens that won't be swapped, by token.
 */
const precheck = ({
  tokens,
  chains,
  balances,
  payoutChain,
  thresholds = DEFAULT_THRESHOLDS,
}: SwapPlanArgs) => {
  const chainTotals = new Map<string, Uusd>();
  const addToChain = (chain: string, uusd: Uusd | undefined) =>
    chainTotals.set(chain, (chainTotals.get(chain) ?? 0n) + (uusd ?? 0n));
  for (const [place, uusd] of Object.entries(balances)) {
    const chain = place.startsWith('@')
      ? place.slice(1)
      : classifyPosition(place)?.chain;
    if (chain) addToChain(chain, uusd);
  }
  for (const t of tokens) addToChain(t.chain, t.referenceUusd);

  const outcomes = new Map<
    RewardTokenBalance,
    { action: PositionDecision['action']; reason?: string } | undefined
  >();
  for (const t of tokens) {
    const conditions = chains[t.chain];
    const outcome = (() => {
      if (t.amount === 0n) return { action: 'empty' as const };
      if (t.referenceUusd === undefined) {
        return {
          action: 'report-only' as const,
          reason: `no reference price${t.priceError ? `: ${t.priceError}` : ''}`,
        };
      }
      if (!conditions) {
        return { action: 'deferred' as const, reason: 'no gas data for chain' };
      }
      const minUusd = bigintMax(
        thresholds.minUusd,
        ACCOUNT_DUST_EPSILON,
        thresholds.gasMultiple * dustStepGasUusd(conditions),
      );
      if (t.referenceUusd < minUusd) {
        return {
          action: 'dust' as const,
          reason: `below ${formatUsd(minUusd)} (${thresholds.gasMultiple}x the gas of the swap)`,
        };
      }
      const chainTotal = chainTotals.get(t.chain) ?? 0n;
      if (t.chain !== payoutChain && chainTotal < thresholds.minChainUusd) {
        return {
          action: 'dust' as const,
          reason: `${t.chain} holds ${formatUsd(chainTotal)} in all, below ${formatUsd(thresholds.minChainUusd)}, and is not the payout chain`,
        };
      }
      if (!conditions.gas.ok) {
        return {
          action: 'deferred' as const,
          reason: 'gas above 150% of 30-day median',
        };
      }
      return undefined;
    })();
    outcomes.set(t, outcome);
  }
  return outcomes;
};

/** The tokens worth quoting: those that pass every check but the quote's. */
export const swapCandidates = (args: SwapPlanArgs): RewardTokenBalance[] => {
  const outcomes = precheck(args);
  return args.tokens.filter(t => outcomes.get(t) === undefined);
};

/** The tokens this phase leaves as dust: never worth swapping. */
export const swapDust = (args: SwapPlanArgs): RewardTokenBalance[] => {
  const outcomes = precheck(args);
  return args.tokens.filter(t => outcomes.get(t)?.action === 'dust');
};

/**
 * Plan one portfolio's reward swaps, in one flow, from the quotes obtained
 * for its {@link swapCandidates}.
 */
export const planSwapPhase = (
  args: SwapPlanArgs & { quotes: Partial<Record<string, SwapQuote>> },
): PortfolioPhasePlan => {
  const { portfolioKey, status, tokens, payoutChain, quotes } = args;
  const thresholds = args.thresholds ?? DEFAULT_THRESHOLDS;
  const portfolioId = Number(portfolioKey.replace(/^portfolio/, ''));
  const outcomes = precheck(args);
  const decisions: PositionDecision[] = [];
  const steps: PlainStep[] = [];
  const oneInchSwaps: PlainOneInchSwap[] = [];
  const flags: string[] = [];
  let moveUusd = 0n;

  const sorted = [...tokens].sort((a, b) =>
    swapKey(a.chain, a.tokenId) < swapKey(b.chain, b.tokenId) ? -1 : 1,
  );
  for (const t of sorted) {
    const place = `@${t.chain}` as const;
    const decide = (
      action: PositionDecision['action'],
      reason?: string,
    ): PositionDecision => {
      const d: PositionDecision = {
        place,
        chain: t.chain,
        token: tokenLabel(t),
        balanceUusd: t.referenceUusd,
        action,
        ...(reason && { reason }),
      };
      decisions.push(d);
      return d;
    };
    const pre = outcomes.get(t);
    if (pre) {
      decide(pre.action, pre.reason);
      continue;
    }
    const quote = quotes[swapKey(t.chain, t.tokenId)];
    if (!quote) {
      decide('deferred', 'not quoted');
      continue;
    }
    if ('error' in quote) {
      // Failed or refused quotes (an outage, or a poor route that may come
      // back) leave work to do: retry later, or override for a test.
      decide('deferred', `1inch: ${quote.error}`);
      continue;
    }
    const { instructions } = quote;
    const d = decide('swap');
    d.takeUusd = instructions.quotedAmountOut;
    steps.push({
      src: place,
      dest: place,
      amount: instructions.minAmountOut,
      fee: BLD_PER_STEP_UBLD,
      swap: { provider: '1inch', index: oneInchSwaps.length },
    });
    oneInchSwaps.push(instructions);
    moveUusd += instructions.quotedAmountOut;
  }

  const ready = Object.keys(status.flowsRunning ?? {}).length === 0;
  if (steps.length) {
    if (!ready) {
      flags.push(
        `flows running: ${Object.keys(status.flowsRunning!).join(', ')}`,
      );
    }
    if (!status.sourceAccountId) {
      flags.push('cosmos-owned portfolio (no EVM owner)');
    } else if (!payoutChain) {
      flags.push(`unknown payout chain for ${status.sourceAccountId}`);
    }
    if (moveUusd >= thresholds.largeFlowUusd) {
      flags.push(`large swap: ${formatUsd(moveUusd)}`);
    }
    for (const d of decisions) {
      if (d.action === 'deferred') {
        flags.push(`${d.place} ${d.token} deferred: ${d.reason}`);
      }
      if (d.action === 'report-only' && d.balanceUusd !== 0n) {
        flags.push(`${d.place} ${d.token} not swapped: ${d.reason}`);
      }
    }
  }

  return harden({
    portfolioKey,
    portfolioId,
    type: 'claimRewards' as const,
    syncState: {
      policyVersion: status.policyVersion,
      rebalanceCount: status.rebalanceCount,
    },
    ...(payoutChain && { payoutChain }),
    ready,
    steps,
    ...(steps.length > 1 && { order: [] }),
    holdings: [],
    ...(oneInchSwaps.length && { oneInchSwaps }),
    decisions,
    moveUusd,
    flags,
  });
};
