/**
 * @file Plans for owner- and agent-initiated flows during the ymax wind-down.
 *
 * No plan moves funds into a position. Deposits are rejected. A rebalance only
 * exits positions, leaving the proceeds on the position's own chain. A
 * withdrawal takes funds from the closest sources first, and is the only flow
 * that moves funds between chains.
 *
 * No plan burns USDC on an EVM chain through CCTP v1: Circle has set the v1
 * burn limits to zero there, so a burn would fail after earlier steps already
 * ran. Without those links, funds on EVM chains can't reach Agoric or Noble.
 *
 * See AGO-1825 and AGO-1482.
 */
import type { AssetPlaceRef } from '@aglocal/portfolio-contract/src/type-guards-steps.js';
import type { TargetAllocation } from '@aglocal/portfolio-contract/src/type-guards.js';
import { planRebalanceFlow } from '@aglocal/portfolio-contract/tools/plan-solve.js';
import { AmountMath } from '@agoric/ertp/src/amountMath.js';
import type { NatAmount, NatValue } from '@agoric/ertp/src/types.js';
import { typedEntries } from '@agoric/internal';
import type { FundsFlowPlan, SupportedChain } from '@agoric/portfolio-api';
import { chainOf, isInstrumentId } from '@agoric/portfolio-api/src/places.js';
import {
  DEFAULT_DELTA_SOFT_MIN,
  getRouteMin,
  TargetBalanceError,
} from '@agoric/portfolio-api/src/target-balances.js';
import type { NetworkSpec } from '@agoric/portfolio-api/src/network/network-spec.js';

import { WITHDRAWAL_LIQUIDITY_LIMIT_BPS } from './instrument-status.ts';
import type { PlannerContext } from './plan-deposit.ts';
import { getOwn } from './utils.js';

type WindDownContext = PlannerContext<
  AssetPlaceRef,
  string & keyof TargetAllocation
>;

/**
 * The network without links that burn USDC on an EVM chain through CCTP v1
 * (`cctpToNoble`). Burns on Noble (`cctpFromNoble`) still work, and are kept so
 * that funds on Agoric and Noble can still leave for EVM chains.
 *
 * Memoized, since route minimums are cached per network object.
 */
const withoutEvmCctpV1 = (() => {
  const cache = new WeakMap<NetworkSpec, NetworkSpec>();
  return (network: NetworkSpec): NetworkSpec => {
    let filtered = cache.get(network);
    if (!filtered) {
      filtered = harden({
        ...network,
        links: network.links.filter(l => l.transfer !== 'cctpToNoble'),
      });
      cache.set(network, filtered);
    }
    return filtered;
  };
})();

const emptyPlan = (): FundsFlowPlan => ({ flow: [], order: undefined });

const bigintMin = (a: bigint, b: bigint) => (a < b ? a : b);
const bigintMax = (a: bigint, b: bigint) => (a > b ? a : b);

/** Compare entries by value descending, then by key, for determinism. */
const byValueDesc = (
  [ka, a]: [string, NatValue],
  [kb, b]: [string, NatValue],
) => (a > b ? -1 : a < b ? 1 : ka < kb ? -1 : ka > kb ? 1 : 0);

const getDeltaSoftMin = (network: NetworkSpec, chainName: SupportedChain) =>
  network.chains.find(c => c.name === chainName)?.deltaSoftMin ??
  DEFAULT_DELTA_SOFT_MIN;

/**
 * How much can be taken out of a place right now: all of a chain account, and
 * for a position, up to the withdrawable share of its liquidity, or nothing if
 * withdrawals from it are blocked.
 */
const makeGetAvailable = (details: WindDownContext) => {
  const { network, instrumentBlocks, instrumentLiquidity } = details;
  return (place: AssetPlaceRef, current: NatValue): NatValue => {
    if (!isInstrumentId(place)) return current;
    const pool = network.pools.find(p => p.pool === place);
    // `network` can force a position to be blocked or unblocked, but otherwise
    // it's based upon dynamic status.
    const blocked =
      pool?.blockWithdrawReason !== undefined
        ? !!pool.blockWithdrawReason
        : !!instrumentBlocks?.noWithdrawInstruments.has(place);
    if (blocked) return 0n;
    const liquidity = getOwn(instrumentLiquidity ?? {}, place);
    if (liquidity === undefined) return current;
    const limit = (liquidity * WITHDRAWAL_LIQUIDITY_LIMIT_BPS) / 10_000n;
    return limit <= 0n ? 0n : bigintMin(current, limit);
  };
};

const currentValues = (details: WindDownContext) =>
  typedEntries(
    details.currentBalances as Record<AssetPlaceRef, NatAmount>,
  ).flatMap(([place, amount]) =>
    amount && amount.value > 0n ? [[place, amount.value] as const] : [],
  );

/** Deposits are no longer accepted. The owner keeps the funds. */
export const planWindDownDeposit = async (
  _details: WindDownContext & { amount: NatAmount; fromChain?: SupportedChain },
): Promise<FundsFlowPlan> => {
  throw new TargetBalanceError(
    'Ymax is winding down and no longer accepts deposits.',
  );
};

/**
 * Exit positions as the new allocation asks, without entering any:
 *
 * - a position missing from the allocation (or with weight 0) is exited fully;
 * - if the allocation's cash share (weight on chain accounts, wherever they
 *   are) is more than the portfolio would hold as cash after those exits,
 *   every remaining position is cut by the same factor to reach it;
 * - changes in relative weight between remaining positions are ignored, so a
 *   position that grew relative to the others is not cut back.
 *
 * Proceeds stay in the account on the position's own chain, and money already
 * in chain accounts doesn't move. The previous allocation is not considered.
 */
export const planWindDownRebalance = async (
  details: WindDownContext,
): Promise<FundsFlowPlan> => {
  const { brand, targetAllocation } = details;
  const network = withoutEvmCctpV1(details.network);
  if (!targetAllocation) return emptyPlan();

  const weights = typedEntries(
    targetAllocation as Record<string, NatValue>,
  ) as [string, NatValue][];
  const totalWeight = weights.reduce((acc, [_k, w]) => acc + w, 0n);
  if (totalWeight <= 0n) {
    throw new TargetBalanceError(
      'Total target allocation weights must be positive.',
    );
  }
  const cashWeight = weights.reduce(
    (acc, [key, w]) => (isInstrumentId(key) ? acc : acc + w),
    0n,
  );

  const entries = currentValues(details);
  const total = entries.reduce((acc, [_p, v]) => acc + v, 0n);
  const positions = entries.filter(([place]) => isInstrumentId(place));
  const isKept = (place: AssetPlaceRef) =>
    (getOwn(targetAllocation as Record<string, NatValue>, place) ?? 0n) > 0n;

  /** Desired position values, before blocks, liquidity and suppression. */
  const desired = new Map<AssetPlaceRef, NatValue>();
  let kept = 0n;
  for (const [place, value] of positions) {
    if (isKept(place)) {
      kept += value;
      desired.set(place, value);
    } else {
      desired.set(place, 0n);
    }
  }
  // Floor division leaves at least the requested cash share.
  const wantKept = (total * (totalWeight - cashWeight)) / totalWeight;
  if (wantKept < kept) {
    for (const [place, value] of positions) {
      if (!isKept(place)) continue;
      desired.set(place, (value * wantKept) / kept);
    }
  }

  const getAvailable = makeGetAvailable(details);
  const target: Partial<Record<AssetPlaceRef, NatAmount>> = {};
  const proceedsByChain = new Map<SupportedChain, NatValue>();
  for (const [place, value] of positions) {
    const want = value - desired.get(place)!;
    const cut = bigintMin(want, getAvailable(place, value));
    const chainName = chainOf(place);
    if (cut <= 0n || cut < getDeltaSoftMin(network, chainName)) continue;
    target[place] = AmountMath.make(brand, value - cut);
    proceedsByChain.set(
      chainName,
      (proceedsByChain.get(chainName) ?? 0n) + cut,
    );
  }
  if (proceedsByChain.size === 0) return emptyPlan();

  for (const [chainName, proceeds] of proceedsByChain) {
    const hub = `@${chainName}` as AssetPlaceRef;
    const current = getOwn(details.currentBalances, hub)?.value ?? 0n;
    target[hub] = AmountMath.make(brand, current + proceeds);
  }

  const { feeBrand, gasEstimator } = details;
  const flowDetail = await planRebalanceFlow({
    network,
    current: details.currentBalances,
    target,
    brand,
    feeBrand,
    gasEstimator,
  });
  return flowDetail.plan;
};

/**
 * Withdraw from the closest sources first, so that only a withdrawal moves
 * funds between chains, and only as needed:
 *
 * 1. the account on the destination chain;
 * 2. positions on the destination chain;
 * 3. other chains, one chain at a time (most available first), account first
 *    and then positions. A chain with less available than the minimum of its
 *    route to the destination is skipped. Otherwise at least that minimum is
 *    moved, and if less than it would be left on the chain, everything
 *    available is moved. What isn't needed stays in the destination chain's
 *    account.
 *
 * No position grows. If less than the requested amount is available, withdraw
 * what is.
 */
export const planWindDownWithdraw = async (
  details: WindDownContext & { amount: NatAmount; toChain?: SupportedChain },
): Promise<FundsFlowPlan> => {
  const { amount, brand, toChain = 'agoric' } = details;
  const network = withoutEvmCctpV1(details.network);
  const getAvailable = makeGetAvailable(details);

  /** Per chain: sources in the order to take from them, with availability. */
  const sourcesByChain = new Map<
    SupportedChain,
    [AssetPlaceRef, current: NatValue, available: NatValue][]
  >();
  for (const [place, value] of currentValues(details)) {
    if (place.startsWith('<') || place.startsWith('+')) continue;
    const available = getAvailable(place, value);
    if (available <= 0n) continue;
    const chainName = chainOf(place);
    const sources = sourcesByChain.get(chainName) ?? [];
    sources.push([place, value, available]);
    sourcesByChain.set(chainName, sources);
  }
  for (const sources of sourcesByChain.values()) {
    sources.sort(([pa, _ca, a], [pb, _cb, b]) => {
      // The chain account comes before positions.
      const ha = isInstrumentId(pa) ? 1 : 0;
      const hb = isInstrumentId(pb) ? 1 : 0;
      return ha - hb || byValueDesc([pa, a], [pb, b]);
    });
  }
  const chainTotal = (chainName: SupportedChain) =>
    (sourcesByChain.get(chainName) ?? []).reduce((acc, s) => acc + s[2], 0n);
  const otherChains = [...sourcesByChain.keys()]
    .filter(chainName => chainName !== toChain)
    .map(chainName => [chainName, chainTotal(chainName)] as [string, NatValue])
    .sort(byValueDesc)
    .map(([chainName]) => chainName as SupportedChain);

  /** place -> [current, amount taken] */
  const takes = new Map<AssetPlaceRef, [NatValue, NatValue]>();
  const takeFrom = (chainName: SupportedChain, want: NatValue) => {
    let taken = 0n;
    for (const [place, current, available] of sourcesByChain.get(chainName) ??
      []) {
      if (taken === want) break;
      const take = bigintMin(want - taken, available);
      takes.set(place, [current, take]);
      taken += take;
    }
    return taken;
  };

  /** Everything currently on a chain, including what can't be taken now. */
  const chainCurrent = (chainName: SupportedChain) =>
    currentValues(details).reduce(
      (acc, [place, value]) =>
        !place.startsWith('<') &&
        !place.startsWith('+') &&
        chainOf(place) === chainName
          ? acc + value
          : acc,
      0n,
    );

  let unsatisfied = amount.value;
  unsatisfied -= takeFrom(toChain, unsatisfied);
  /** Taken from other chains beyond the need, left in the destination account. */
  let excess = 0n;
  /** Whether funds were skipped because their chain can't reach `toChain`. */
  let unreachable = false;
  for (const chainName of otherChains) {
    if (unsatisfied === 0n) break;
    const routeMin = getRouteMin(network, chainName, toChain);
    if (routeMin === undefined) {
      unreachable = true;
      continue;
    }
    const available = chainTotal(chainName);
    if (available < routeMin) continue; // too little to move
    // Move at least the route minimum, and don't leave behind less than the
    // route minimum, which could then never be withdrawn on its own.
    let take = bigintMin(bigintMax(unsatisfied, routeMin), available);
    if (chainCurrent(chainName) - take < routeMin) take = available;
    takeFrom(chainName, take);
    const paid = bigintMin(unsatisfied, take);
    unsatisfied -= paid;
    excess += take - paid;
  }

  const withdrawalValue = amount.value - unsatisfied;
  if (withdrawalValue <= 0n) {
    if (unreachable && toChain === 'agoric') {
      throw new TargetBalanceError(
        'Withdrawals to Agoric accounts have ended. Convert the portfolio to an EVM account to withdraw.',
      );
    }
    // Nothing can be withdrawn right now (e.g., all funds are in blocked or
    // illiquid positions, or are too small to move to the destination).
    throw new TargetBalanceError(
      'No funds are currently available to withdraw.',
    );
  }

  const withdrawTo =
    // TODO(#12309): Remove the `<Cash>` special case in favor of `-agoric`.
    (toChain === 'agoric' ? '<Cash>' : `-${toChain}`) as AssetPlaceRef;
  const target: Partial<Record<AssetPlaceRef, NatAmount>> = {
    [withdrawTo]: AmountMath.make(brand, withdrawalValue),
  };
  for (const [place, [current, take]] of takes) {
    if (take === 0n) continue;
    target[place] = AmountMath.make(brand, current - take);
  }
  if (excess > 0n) {
    const hub = `@${toChain}` as AssetPlaceRef;
    const hubValue =
      target[hub]?.value ?? getOwn(details.currentBalances, hub)?.value ?? 0n;
    target[hub] = AmountMath.make(brand, hubValue + excess);
  }
  const { feeBrand, gasEstimator } = details;
  const flowDetail = await planRebalanceFlow({
    network,
    current: {
      ...details.currentBalances,
      [withdrawTo]: AmountMath.make(brand, 0n),
    },
    target,
    brand,
    feeBrand,
    gasEstimator,
  });
  return flowDetail.plan;
};
