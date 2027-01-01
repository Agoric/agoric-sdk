/**
 * @file Wind-down Merkl claims: claim every Merkl entitlement of a
 * portfolio's EVM accounts that is worth claiming, in one `claimRewards` flow
 * per portfolio (AGO-1813).
 *
 * Merkl entitlements belong to an account, not to a position: the tool takes
 * them all, whichever campaign paid them. A claim pays into the account on the
 * same chain; reward tokens other than USDC are swapped in a later phase.
 *
 * Pure planning, like the exit phase: every input is an observation passed in.
 * An entitlement is claimed only when:
 *
 * - it can be priced (1inch, or USDC at par), since an unpriced token couldn't
 *   be swapped either;
 * - its value is not dust: at least `gasMultiple` times the gas of the claim,
 *   and of the swap after it unless it pays USDC;
 * - on a chain other than the payout chain, everything there comes to at least
 *   `minChainUusd`;
 * - the distributor's active root is the one the proofs are for, and was
 *   posted after the portfolio's last exit, so that it includes rewards earned
 *   until then;
 * - not much more is pending for the next root: claiming twice costs twice.
 */
import { ACCOUNT_DUST_EPSILON } from '@agoric/portfolio-api';

import {
  BLD_PER_STEP_UBLD,
  classifyPosition,
  DEFAULT_THRESHOLDS,
  dustStepGasUusd,
  formatUsd,
  type ChainConditions,
  type PlainMerklClaim,
  type PlainStep,
  type PortfolioPhasePlan,
  type PortfolioStatusView,
  type PositionDecision,
  payeeFlag,
  runningFlows,
  type WindDownThresholds,
} from './exit-phase.ts';

/** micro-USD (or micro-USDC, treated at parity) */
type Uusd = bigint;

/**
 * How long after an exit a root must have been posted to include the rewards
 * earned until the exit: the flow takes a few minutes to settle, and Merkl
 * computes roots from data that lags a little.
 */
export const ROOT_AFTER_EXIT_MS = 60 * 60 * 1000;

/** One Merkl entitlement of a portfolio's account, as observed. */
export type MerklEntitlement = {
  chain: string;
  /** The token the distributor pays (a Merkl wrapper, sometimes). */
  tokenId: `0x${string}`;
  symbol?: string;
  /** Total entitlement in the root the proofs are for, claimed or not. */
  cumulativeAmount: bigint;
  /** What the distributor has paid out already (read on chain). */
  claimedAmount: bigint;
  /** Earned but not in a root yet (Merkl API). */
  pendingAmount: bigint;
  proofs: `0x${string}`[];
  /** The root the proofs are for. */
  root?: string;
  /** What a claim leaves in the account: the wrapper's underlying, if any. */
  payoutSymbol?: string;
  /** Whether the payout is the chain's USDC, which needs no swap. */
  paysUsdc: boolean;
  /** Value of what is claimable now; undefined if it couldn't be priced. */
  claimableUusd?: Uusd;
  /** Value of what is pending, at the same price. */
  pendingUusd?: Uusd;
  /** Why it couldn't be priced. */
  priceError?: string;
  /** Why a claim of it reverts now, if a simulation says it does. */
  claimRevert?: string;
};

/** The Merkl distributor of a chain, as observed. */
export type MerklRootState = {
  /** The distributor the contract is configured with, if any. */
  distributor?: `0x${string}`;
  /** `getMerkleRoot()`: the root claims are checked against now. */
  activeRoot?: string;
  /**
   * When the active root was posted; undefined while a newer one is in its
   * dispute period, since the active one is then the previous root.
   */
  activeRootPostedAt?: number;
  /** When a root in its dispute period becomes active. */
  nextRootActiveAt?: number;
};

const bigintMax = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));

const tokenLabel = (e: MerklEntitlement) =>
  e.payoutSymbol && e.payoutSymbol !== e.symbol
    ? `${e.symbol ?? e.tokenId} (pays ${e.payoutSymbol})`
    : (e.symbol ?? e.tokenId);

/**
 * Plan one portfolio's Merkl claims, in one flow.
 */
export const planClaimPhase = ({
  portfolioKey,
  status,
  entitlements,
  merklChains,
  chains,
  balances,
  payoutChain,
  lastExitAt,
  thresholds = DEFAULT_THRESHOLDS,
}: {
  portfolioKey: `portfolio${number}`;
  status: PortfolioStatusView;
  entitlements: MerklEntitlement[];
  merklChains: Partial<Record<string, MerklRootState>>;
  chains: Partial<Record<string, ChainConditions>>;
  /** Observed balances of positions and accounts, for chain totals. */
  balances: Partial<Record<string, Uusd>>;
  /**
   * The chain the portfolio is paid out on: that of its EVM owner, or of the
   * recovery account for a cosmos-owned portfolio; undefined if neither.
   */
  payoutChain?: string;
  /** When the portfolio's last exit was sent, in ms, if the tool sent one. */
  lastExitAt?: number;
  thresholds?: WindDownThresholds;
}): PortfolioPhasePlan => {
  const portfolioId = Number(portfolioKey.replace(/^portfolio/, ''));
  const decisions: PositionDecision[] = [];
  const steps: PlainStep[] = [];
  const merklClaims: PlainMerklClaim[] = [];
  const flags: string[] = [];
  let moveUusd = 0n;

  // Everything the portfolio holds on each chain, rewards included.
  const chainTotals = new Map<string, Uusd>();
  const addToChain = (chain: string, uusd: Uusd | undefined) =>
    chainTotals.set(chain, (chainTotals.get(chain) ?? 0n) + (uusd ?? 0n));
  for (const [place, uusd] of Object.entries(balances)) {
    const chain = place.startsWith('@')
      ? place.slice(1)
      : classifyPosition(place)?.chain;
    if (chain) addToChain(chain, uusd);
  }
  for (const e of entitlements) {
    if (e.cumulativeAmount > e.claimedAmount) {
      addToChain(e.chain, e.claimableUusd);
    }
  }

  const sorted = [...entitlements].sort((a, b) =>
    a.chain === b.chain
      ? a.tokenId.toLowerCase() < b.tokenId.toLowerCase()
        ? -1
        : 1
      : a.chain < b.chain
        ? -1
        : 1,
  );
  for (const e of sorted) {
    const { chain } = e;
    const place = `@${chain}` as const;
    const base = {
      place,
      chain,
      token: tokenLabel(e),
      balanceUusd: e.claimableUusd,
    };
    const decide = (
      action: PositionDecision['action'],
      reason?: string,
    ): PositionDecision => {
      const d = { ...base, action, ...(reason && { reason }) };
      decisions.push(d);
      return d;
    };
    if (e.claimedAmount > e.cumulativeAmount) {
      decide(
        'report-only',
        `distributor paid ${e.claimedAmount}, more than the ${e.cumulativeAmount} entitled`,
      );
      continue;
    }
    const claimable = e.cumulativeAmount - e.claimedAmount;
    const conditions = chains[chain];
    const stepCount = e.paysUsdc ? 1n : 2n;
    const minUusd = conditions
      ? bigintMax(
          thresholds.minUusd,
          ACCOUNT_DUST_EPSILON,
          thresholds.gasMultiple * dustStepGasUusd(conditions) * stepCount,
        )
      : undefined;
    const why = `${thresholds.gasMultiple}x the gas of ${e.paysUsdc ? 'the claim' : 'the claim and swap'}`;
    /** Why the active root may not include rewards up to the last exit. */
    const staleRoot = () => {
      const merkl = merklChains[chain];
      if (lastExitAt === undefined || !merkl?.distributor) return undefined;
      const needed = lastExitAt + ROOT_AFTER_EXIT_MS;
      if (
        merkl.activeRootPostedAt !== undefined &&
        merkl.activeRootPostedAt >= needed
      ) {
        return undefined;
      }
      const next = merkl.nextRootActiveAt
        ? `; next root active ${new Date(merkl.nextRootActiveAt).toISOString()}`
        : '';
      return `waiting for a root posted after ${new Date(needed).toISOString()}, an hour after the last exit${next}`;
    };
    if (claimable === 0n) {
      // Claimed up to the active root, which may predate rewards earned
      // until the exit.
      const stale = staleRoot();
      if (stale) {
        decide('deferred', stale);
      } else if (e.pendingAmount === 0n) {
        decide('empty');
      } else if (
        minUusd !== undefined &&
        e.pendingUusd !== undefined &&
        e.pendingUusd >= minUusd
      ) {
        decide('deferred', `${e.pendingAmount} pending, not in a root yet`);
      } else {
        decide('dust', `${e.pendingAmount} pending, not in a root yet`);
      }
      continue;
    }
    if (!merklChains[chain]?.distributor) {
      decide('report-only', `no Merkl distributor configured on ${chain}`);
      continue;
    }
    if (e.claimRevert) {
      decide('report-only', `the claim reverts: ${e.claimRevert}`);
      continue;
    }
    if (e.claimableUusd === undefined) {
      decide(
        'report-only',
        `can't price ${e.payoutSymbol ?? e.symbol ?? e.tokenId}${e.priceError ? `: ${e.priceError}` : ''}`,
      );
      continue;
    }
    if (!conditions || minUusd === undefined) {
      decide('deferred', 'no gas data for chain');
      continue;
    }
    if (e.claimableUusd < minUusd) {
      decide('dust', `below ${formatUsd(minUusd)} (${why})`);
      continue;
    }
    const chainTotal = chainTotals.get(chain) ?? 0n;
    if (chain !== payoutChain && chainTotal < thresholds.minChainUusd) {
      decide(
        'dust',
        `${chain} holds ${formatUsd(chainTotal)} in all with rewards, below ${formatUsd(thresholds.minChainUusd)}, and is not the payout chain`,
      );
      continue;
    }
    if (!conditions.gas.ok) {
      decide('deferred', 'gas above 150% of 30-day median');
      continue;
    }
    const merkl = merklChains[chain]!;
    if (!e.root || e.root.toLowerCase() !== merkl.activeRoot?.toLowerCase()) {
      decide(
        'deferred',
        `proofs are for root ${e.root?.slice(0, 10) ?? '?'}, the distributor's is ${merkl.activeRoot?.slice(0, 10) ?? '?'}`,
      );
      continue;
    }
    const stale = staleRoot();
    if (stale) {
      decide('deferred', stale);
      continue;
    }
    if (e.pendingUusd !== undefined && e.pendingUusd >= minUusd) {
      decide(
        'deferred',
        `${formatUsd(e.pendingUusd)} more pending for the next root; claim it all at once`,
      );
      continue;
    }
    const d = decide('claim');
    d.takeUusd = e.claimableUusd;
    steps.push({
      src: place,
      dest: place,
      amount: 0n,
      fee: BLD_PER_STEP_UBLD,
      claimRewards: { protocol: 'merkl', index: merklClaims.length },
    });
    merklClaims.push({
      accountPlace: place,
      distributor: merkl.distributor!,
      tokenId: e.tokenId,
      cumulativeAmount: e.cumulativeAmount,
      claimedAmount: e.claimedAmount,
      proofs: e.proofs,
    });
    moveUusd += e.claimableUusd;
    if (e.pendingAmount > 0n) {
      flags.push(
        `${place} ${tokenLabel(e)}: ${formatUsd(e.pendingUusd ?? 0n)} more pending is left for later`,
      );
    }
  }

  const { ready, flag: flowFlag } = runningFlows(status);
  if (steps.length) {
    if (flowFlag) flags.push(flowFlag);
    const payee = payeeFlag(status, payoutChain);
    if (payee) flags.push(payee);
    if (moveUusd >= thresholds.largeFlowUusd) {
      flags.push(`large claim: ${formatUsd(moveUusd)}`);
    }
    for (const d of decisions) {
      if (d.action === 'deferred') {
        flags.push(`${d.place} ${d.token} deferred: ${d.reason}`);
      }
      if (d.action === 'report-only' && d.balanceUusd !== 0n) {
        flags.push(`${d.place} ${d.token} not claimed: ${d.reason}`);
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
    ...(merklClaims.length && { merklClaims }),
    decisions,
    moveUusd,
    flags,
  });
};
