/**
 * @file Settle the wind-down tool's lock from YDS's view of a submission
 * (AGO-1813).
 *
 * Once a submission is broadcast and reported, YDS indexes its transaction,
 * the wallet invocation and the flow it starts. The tool follows it with
 * `GET /portfolios/portfolio{id}/activity/{txHash}`, rather than reading the
 * chain itself.
 */

/** What `GET /portfolios/{portfolioId}/activity/{txHash}` answered. */
export type ActivityLookup = {
  status: number;
  body?: any;
};

export type LockVerdict =
  /** The submission's flow is done: release the lock. */
  | { kind: 'done'; flowKey?: string }
  /** Nothing ran and nothing ever will: release the lock. */
  | { kind: 'never'; reason: string }
  /** Still going, or not indexed yet: keep the lock and wait. */
  | { kind: 'waiting'; reason: string; flowKey?: string }
  /** Someone has to look: keep the lock until ack-failure. */
  | { kind: 'attention'; reason: string; flowKey?: string };

/** How long to wait for YDS to index a reported transaction. */
export const NOT_INDEXED_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * @param lookup YDS's answer for the submission's tx hash
 * @param ageMs time since the submission was reported
 */
export const judgeActivity = (
  lookup: ActivityLookup,
  ageMs: number,
): LockVerdict => {
  const { status, body } = lookup;
  if (status === 200) {
    const { state, error, flow } = body?.data ?? {};
    const flowKey: string | undefined = flow?.flowKey;
    switch (state) {
      case 'done':
        return harden({ kind: 'done', ...(flowKey && { flowKey }) });
      case 'fail':
        // Without a flow, the transaction or its invocation failed: the
        // contract checks everything before it starts a flow.
        return harden(
          flowKey
            ? {
                kind: 'attention',
                flowKey,
                reason: `${flowKey} failed: ${error ?? 'no error given'}`,
              }
            : { kind: 'never', reason: `failed: ${error ?? 'no error given'}` },
        );
      default:
        return harden({
          kind: 'waiting',
          reason: flowKey ? `${flowKey} is ${state}` : `${state ?? 'unknown'}`,
          ...(flowKey && { flowKey }),
        });
    }
  }
  if (status === 404) {
    switch (body?.code) {
      case 'ERR_ACTIVITY_NOT_FOUND':
        return harden(
          ageMs > NOT_INDEXED_TIMEOUT_MS
            ? {
                kind: 'attention',
                reason: `not indexed by YDS after ${Math.round(ageMs / 60_000)} minutes`,
              }
            : { kind: 'waiting', reason: 'not indexed by YDS yet' },
        );
      case 'ERR_TRANSACTION_REJECTED':
        return harden({
          kind: 'never',
          reason: `rejected: ${body.message ?? 'no error given'}`,
        });
      default:
        return harden({
          kind: 'attention',
          reason:
            `YDS: ${body?.code ?? 'HTTP 404'} ${body?.message ?? body?.error ?? ''}`.trim(),
        });
    }
  }
  return harden({ kind: 'waiting', reason: `YDS: HTTP ${status}` });
};
harden(judgeActivity);
