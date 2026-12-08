/**
 * @file Sign a transaction, learn its hash, then broadcast it (AGO-1813).
 *
 * The hash of a signed transaction is the SHA-256 of its bytes, so it is known
 * before broadcasting. The wind-down tool records it, and reports it to YDS
 * for indexing as soon as the broadcast is attempted, even when the broadcast
 * outcome is unknown (an RPC timeout, a dropped connection), and before
 * learning whether it failed on chain or its wallet invocation threw: those
 * are recorded on chain, so YDS indexes them too. Only a deterministic
 * rejection by CheckTx skips the report: that transaction never enters a
 * block.
 */
import { createHash } from 'node:crypto';

/**
 * Why a submitted transaction did not succeed, with its hash:
 * - `never`: CheckTx rejected it, or it failed on chain; it can't succeed.
 * - `unknown`: it may still land.
 */
export class TxOutcomeError extends Error {
  readonly txHash: string;

  readonly outcome: 'never' | 'unknown';

  constructor(
    outcome: 'never' | 'unknown',
    message: string,
    txHash: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'TxOutcomeError';
    this.outcome = outcome;
    this.txHash = txHash;
  }
}
harden(TxOutcomeError);

export const txHashOf = (txBytes: Uint8Array): string =>
  createHash('sha256').update(txBytes).digest('hex').toUpperCase();

/** What an included transaction reports, as far as callers need. */
export type IncludedTx = {
  code: number;
  height: number;
  rawLog?: string;
};

export type SignedBroadcastPowers = {
  /** Sign with the account's current sequence; return the TxRaw bytes. */
  sign: () => Promise<Uint8Array>;
  /**
   * Broadcast and wait for CheckTx only. Rejects with an error for which
   * `isCheckTxRejection` is true if CheckTx refused it.
   */
  broadcastSync: (txBytes: Uint8Array) => Promise<string>;
  isCheckTxRejection: (err: unknown) => boolean;
  /** The included transaction, or null if not (yet) found. */
  getTx: (txHash: string) => Promise<IncludedTx | null>;
  /** Persist the hash before broadcasting. */
  onSigned: (txHash: string) => void | Promise<void>;
  /** Report the broadcast transaction (e.g. to YDS). Must not throw. */
  onBroadcast: (txHash: string) => Promise<void>;
  delay: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  inclusionTimeoutMs?: number;
};

/**
 * Sign, record the hash, broadcast, report it, and wait for inclusion.
 *
 * @returns the hash and the included transaction, which succeeded (code 0)
 * @throws {TxOutcomeError} `never` if CheckTx rejected it or it failed on
 *   chain, `unknown` if it may still land
 */
export const signThenBroadcast = async ({
  sign,
  broadcastSync,
  isCheckTxRejection,
  getTx,
  onSigned,
  onBroadcast,
  delay,
  pollIntervalMs = 2_000,
  inclusionTimeoutMs = 90_000,
}: SignedBroadcastPowers): Promise<{ txHash: string; tx: IncludedTx }> => {
  const txBytes = await sign();
  const txHash = txHashOf(txBytes);
  await onSigned(txHash);

  let broadcastError: unknown;
  try {
    const reported = await broadcastSync(txBytes);
    if (reported.toUpperCase() !== txHash) {
      // Not expected; keep our own hash, which is what we recorded.
      broadcastError = Error(`node reported hash ${reported}`);
    }
  } catch (err) {
    if (isCheckTxRejection(err)) {
      throw new TxOutcomeError(
        'never',
        `rejected by CheckTx: ${(err as Error).message}`,
        txHash,
      );
    }
    broadcastError = err;
  }

  // Accepted, or possibly accepted: let YDS index it either way.
  await onBroadcast(txHash);

  const deadline = inclusionTimeoutMs / pollIntervalMs;
  for (let i = 0; i <= deadline; i += 1) {
    let tx: IncludedTx | null = null;
    try {
      tx = await getTx(txHash);
    } catch {
      // A failed query proves nothing; keep polling.
    }
    if (tx) {
      if (tx.code !== 0) {
        throw new TxOutcomeError(
          'never',
          `failed on chain at height ${tx.height} (code ${tx.code}): ${tx.rawLog ?? ''}`,
          txHash,
        );
      }
      return harden({ txHash, tx });
    }
    if (i < deadline) await delay(pollIntervalMs);
  }
  throw new TxOutcomeError(
    'unknown',
    broadcastError
      ? `broadcast outcome unknown (${(broadcastError as Error).message ?? broadcastError}) and not included within ${inclusionTimeoutMs / 1000}s`
      : `accepted but not included within ${inclusionTimeoutMs / 1000}s`,
    txHash,
    { cause: broadcastError },
  );
};
harden(signThenBroadcast);
