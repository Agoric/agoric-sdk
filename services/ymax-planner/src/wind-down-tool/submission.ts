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

import type { PlainStep, PortfolioPhasePlan } from './principal-phase.ts';

export const SUBMISSION_VERSION = 1;

/** Older submissions are refused: their observations are stale. */
export const SUBMISSION_MAX_AGE_MS = 15 * 60 * 1000;

/** Exit balances may drift (interest) by this much between review and send. */
export const HOLDING_DRIFT_BPS = 100n;

export type Submission = {
  version: typeof SUBMISSION_VERSION;
  contract: 'ymax0' | 'ymax1';
  phase: 'principal';
  createdAt: string;
  plan: PortfolioPhasePlan;
  /** Per chain the steps touch: base fee now and the limit. */
  gas: Record<string, { currentWei: bigint; limitWei: bigint }>;
};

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

const stepShape = ({ src, dest, withdraw, amount }: PlainStep) =>
  `${src}->${dest}${withdraw?.max ? ' max' : ` ${amount}`}`;

/**
 * Why a fresh plan can't be sent in place of the confirmed one, if it can't.
 * Exits may see a slightly larger balance (accrued interest) or slightly
 * smaller; anything else must match exactly.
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
  const shapes = (p: PortfolioPhasePlan) => p.steps.map(stepShape).join(', ');
  if (shapes(confirmed) !== shapes(fresh)) {
    problems.push(
      `steps changed: [${shapes(confirmed)}] -> [${shapes(fresh)}]`,
    );
  }
  for (const before of confirmed.holdings) {
    const after = fresh.holdings.find(h => h.place === before.place);
    if (!after) continue; // reported as a step change
    const diff =
      after.amount > before.amount
        ? after.amount - before.amount
        : before.amount - after.amount;
    if (diff * 10_000n > before.amount * HOLDING_DRIFT_BPS) {
      problems.push(
        `${before.place} balance moved by more than ${HOLDING_DRIFT_BPS} bps: ${before.amount} -> ${after.amount}`,
      );
    }
  }
  return problems;
};
