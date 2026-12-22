/**
 * @file Wind-down submission records (AGO-1813).
 *
 * A submission is generated just before it is sent, written to a file for
 * review, and sent only with `--confirm <digest>`. The digest covers the whole
 * record, so confirming it confirms exactly what was reviewed. Before sending,
 * the tool plans the same portfolio again from live data, and refuses if what
 * would be sent differs materially from what was confirmed.
 */
import { createHash } from 'node:crypto';

import type { PlainStep, PortfolioPhasePlan } from './exit-phase.ts';

/**
 * The wind-down phases, run across all portfolios one after the other:
 * `exit` takes every exitable position into the chain accounts, then `claim`
 * claims Merkl rewards into them, `swap` swaps the reward tokens to USDC, and
 * `withdraw` pays the USDC out to EVM owners.
 */
export const WIND_DOWN_PHASES = ['exit', 'claim', 'swap', 'withdraw'] as const;
export type WindDownPhase = (typeof WIND_DOWN_PHASES)[number];

export const SUBMISSION_VERSION = 1;

/** Older submissions are refused: their observations are stale. */
export const SUBMISSION_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Between review and send, observed balances, amounts and share counts may
 * drift by this much (interest, liquidity, share price).
 */
export const HOLDING_DRIFT_BPS = 100n;

export type Submission = {
  version: typeof SUBMISSION_VERSION;
  contract: 'ymax0' | 'ymax1';
  phase: WindDownPhase;
  createdAt: string;
  plan: PortfolioPhasePlan;
  /** Per chain the steps touch: base fee now and the limit. */
  gas: Record<string, { currentWei: bigint; limitWei: bigint }>;
  /** Planned with DUST_OVERRIDE_THRESHOLDS; submit plans the same way. */
  dustOverride?: true;
  /** With dustOverride: the most one step's gas may cost, if not the default. */
  maxStepGasUusd?: bigint;
  /** For swaps: the tolerance from the reference price, if not the default. */
  maxPriceGapBps?: number;
  /** For payouts: pay out even though non-cash holdings remain. */
  allowNonCash?: true;
  /** Running flows, named as stuck, that the flow may start beside. */
  allowRunning?: string[];
  /**
   * For payouts: how many submissions, one per portfolio, may be in flight
   * at once, this one included; one if absent.
   */
  maxInFlight?: number;
};

const COSMOS_CHAINS = new Set(['agoric', 'noble']);

/**
 * The chains whose gas a step spends: those of its account places (`@X`) and
 * owner places (`-X`). An instrument is exited through the account on its
 * chain, so the account names that chain too. Cosmos accounts (`@noble`,
 * `@agoric`) spend no EVM gas.
 */
export const stepChains = ({ src, dest }: PlainStep) =>
  [src, dest].flatMap(p =>
    (p.startsWith('@') || p.startsWith('-')) && !COSMOS_CHAINS.has(p.slice(1))
      ? [p.slice(1)]
      : [],
  );

const BIGINT_TAG = '$bigint';

/** JSON with bigints as `{ "$bigint": "123" }`, and object keys sorted. */
export const stringifyCanonical = (value: unknown, space?: number): string =>
  JSON.stringify(
    value,
    (_key, v) => {
      if (typeof v === 'bigint') return { [BIGINT_TAG]: `${v}` };
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      }
      return v;
    },
    space,
  );

export const parseWithBigints = <T = unknown>(text: string): T =>
  JSON.parse(text, (_key, v) =>
    v && typeof v === 'object' && Object.keys(v).length === 1 && BIGINT_TAG in v
      ? BigInt(v[BIGINT_TAG])
      : v,
  );

export const digestOf = (submission: Submission): string =>
  createHash('sha256')
    .update(stringifyCanonical(submission))
    .digest('hex')
    .slice(0, 16);

const stepKind = ({ withdraw, claimRewards, swap, detail }: PlainStep) => {
  if (claimRewards) return `claim ${claimRewards.protocol}`;
  if (swap) return `swap ${swap.provider}`;
  if (detail?.cctpVersion) return `cctpV${detail.cctpVersion}`;
  return !withdraw ? 'exact' : 'max' in withdraw ? 'max' : 'shares';
};

/** The token a claim step claims, so that a different one shows. */
const claimedToken = (plan: PortfolioPhasePlan, step: PlainStep) => {
  if (step.claimRewards) {
    return ` ${plan.merklClaims?.[step.claimRewards.index]?.tokenId.toLowerCase()}`;
  }
  if (step.swap) {
    return ` ${plan.oneInchSwaps?.[step.swap.index]?.tokenIn.toLowerCase()}`;
  }
  return '';
};

/** Whether `after` is within HOLDING_DRIFT_BPS of `before`. */
const isClose = (before: bigint, after: bigint) => {
  const diff = after > before ? after - before : before - after;
  return diff * 10_000n <= before * HOLDING_DRIFT_BPS;
};

/**
 * Why a fresh plan can't be sent in place of the confirmed one, if it can't.
 * The steps must be the same moves of the same kinds; their amounts, share
 * counts and observed balances may drift a little (HOLDING_DRIFT_BPS).
 */
export const compareWithConfirmed = (
  confirmed: PortfolioPhasePlan,
  fresh: PortfolioPhasePlan,
): string[] => {
  const problems: string[] = [];
  const { syncState: a } = confirmed;
  const { syncState: b } = fresh;
  if (
    a.policyVersion !== b.policyVersion ||
    a.rebalanceCount !== b.rebalanceCount
  ) {
    problems.push(
      `syncState changed: ${a.policyVersion}/${a.rebalanceCount} -> ${b.policyVersion}/${b.rebalanceCount}`,
    );
  }
  if (!fresh.ready) problems.push('a flow is running on this portfolio');
  if (confirmed.payee !== fresh.payee) {
    problems.push(`payee changed: ${confirmed.payee} -> ${fresh.payee}`);
  }
  if (confirmed.type !== fresh.type) {
    problems.push(`flow type changed: ${confirmed.type} -> ${fresh.type}`);
  }
  const shapes = (p: PortfolioPhasePlan) =>
    p.steps
      .map(s => `${s.src}->${s.dest} ${stepKind(s)}${claimedToken(p, s)}`)
      .join(', ');
  if (shapes(confirmed) !== shapes(fresh)) {
    problems.push(
      `steps changed: [${shapes(confirmed)}] -> [${shapes(fresh)}]`,
    );
    return problems;
  }
  if (JSON.stringify(confirmed.order) !== JSON.stringify(fresh.order)) {
    problems.push('step order changed');
  }
  for (const [i, before] of confirmed.steps.entries()) {
    const after = fresh.steps[i];
    if (!isClose(before.amount, after.amount)) {
      problems.push(
        `${before.src} amount moved by more than ${HOLDING_DRIFT_BPS} bps: ${before.amount} -> ${after.amount}`,
      );
    }
    const sharesBefore =
      before.withdraw && 'amountOfShares' in before.withdraw
        ? before.withdraw.amountOfShares
        : undefined;
    const sharesAfter =
      after.withdraw && 'amountOfShares' in after.withdraw
        ? after.withdraw.amountOfShares
        : undefined;
    if (
      sharesBefore !== undefined &&
      sharesAfter !== undefined &&
      !isClose(sharesBefore, sharesAfter)
    ) {
      problems.push(
        `${before.src} shares moved by more than ${HOLDING_DRIFT_BPS} bps: ${sharesBefore} -> ${sharesAfter}`,
      );
    }
  }
  // A new root may add to an entitlement; the fresh proofs are sent.
  for (const [i, before] of (confirmed.merklClaims ?? []).entries()) {
    const after = fresh.merklClaims?.[i];
    if (!after) continue; // reported as a step change
    const owed = (c: typeof before) => c.cumulativeAmount - c.claimedAmount;
    if (!isClose(owed(before), owed(after))) {
      problems.push(
        `${before.accountPlace} ${before.tokenId} claimable moved by more than ${HOLDING_DRIFT_BPS} bps: ${owed(before)} -> ${owed(after)}`,
      );
    }
  }
  // Fresh instructions are sent: same input, and a minimum output that
  // drifted no more than the steps' amounts (checked above).
  for (const [i, before] of (confirmed.oneInchSwaps ?? []).entries()) {
    const after = fresh.oneInchSwaps?.[i];
    if (!after) continue; // reported as a step change
    if (!isClose(before.amountIn, after.amountIn)) {
      problems.push(
        `${before.accountPlace} ${before.tokenIn} swap input moved by more than ${HOLDING_DRIFT_BPS} bps: ${before.amountIn} -> ${after.amountIn}`,
      );
    }
  }
  for (const before of confirmed.holdings) {
    const after = fresh.holdings.find(h => h.place === before.place);
    if (!after) continue; // reported as a step change
    if (!isClose(before.amount, after.amount)) {
      problems.push(
        `${before.place} balance moved by more than ${HOLDING_DRIFT_BPS} bps: ${before.amount} -> ${after.amount}`,
      );
    }
  }
  return problems;
};
