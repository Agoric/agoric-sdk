/**
 * @file Sign a transaction, learn its hash, then broadcast it (AGO-1813).
 *
 * The hash of a signed transaction is the SHA-256 of its bytes, so it is known
 * before broadcasting. The wind-down tool records it, and reports it to YDS
 * for indexing as soon as the broadcast is attempted, even when the broadcast
 * outcome is unknown (an RPC timeout, a dropped connection). From then on,
 * YDS is the source of truth for what happened (see `./activity.ts`),
 * including failures on chain and wallet invocation errors. Only a
 * deterministic rejection by CheckTx skips the report: that transaction never
 * enters a block.
 */
import { createHash } from 'node:crypto';

/** CheckTx rejected the transaction: it can never be included. */
export class TxRejectedError extends Error {
  readonly txHash: string;

  constructor(message: string, txHash: string) {
    super(message);
    this.name = 'TxRejectedError';
    this.txHash = txHash;
  }
}
harden(TxRejectedError);

export const txHashOf = (txBytes: Uint8Array): string =>
  createHash('sha256').update(txBytes).digest('hex').toUpperCase();

export type SignedBroadcastPowers = {
  /** Sign with the account's current sequence; return the TxRaw bytes. */
  sign: () => Promise<Uint8Array>;
  /**
   * Broadcast and wait for CheckTx only. Rejects with an error for which
   * `isCheckTxRejection` is true if CheckTx refused it.
   */
  broadcastSync: (txBytes: Uint8Array) => Promise<string>;
  isCheckTxRejection: (err: unknown) => boolean;
  /** Persist the hash before broadcasting. */
  onSigned: (txHash: string) => void | Promise<void>;
  /** Report the broadcast transaction (e.g. to YDS). Must not throw. */
  onBroadcast: (txHash: string) => Promise<void>;
};

/**
 * Sign, record the hash, broadcast, and report it.
 *
 * @returns the hash, and the broadcast error if the outcome is unknown
 * @throws {TxRejectedError} if CheckTx rejected it
 */
export const signThenBroadcast = async ({
  sign,
  broadcastSync,
  isCheckTxRejection,
  onSigned,
  onBroadcast,
}: SignedBroadcastPowers): Promise<{
  txHash: string;
  broadcastError?: unknown;
}> => {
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
      throw new TxRejectedError(
        `rejected by CheckTx: ${(err as Error).message}`,
        txHash,
      );
    }
    broadcastError = err;
  }

  // Accepted, or possibly accepted: let YDS index it either way.
  await onBroadcast(txHash);
  return harden(broadcastError ? { txHash, broadcastError } : { txHash });
};
harden(signThenBroadcast);
