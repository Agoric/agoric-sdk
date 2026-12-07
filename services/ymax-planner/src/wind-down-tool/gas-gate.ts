/**
 * @file Gas price gate for wind-down submissions (AGO-1813).
 *
 * A wind-down step should not run while gas is elevated. The gate compares the
 * current EVM base fee with a fixed per-chain threshold: the 75th percentile of
 * the base fee over 30 days.
 *
 * Only the base fee is compared. It is what spikes; tips are small and noisy,
 * and the history of tips is not available on every chain. On OP-stack chains
 * the L1 data fee is ignored.
 */
import { Fail } from '@endo/errors';

import type { EvmChain } from '../pending-tx-manager.ts';

/**
 * 30-day 75th percentile of the block base fee, in wei per gas unit.
 *
 * Source: 720 evenly spaced blocks per chain over the 30 days to 2026-12-07,
 * `baseFeePerGas` from `eth_getBlockByNumber` (Alchemy).
 *
 * | chain     | p50 (gwei) | p75 (gwei) | p90 (gwei) |
 * | --------- | ---------- | ---------- | ---------- |
 * | Ethereum  | 0.1326     | 0.2520     | 0.7347     |
 * | Avalanche | 7.500      | 7.500      | 7.583      |
 * | Arbitrum  | 0.02002    | 0.02008    | 0.02021    |
 * | Optimism  | 0.00001000 | 0.00002536 | 0.00008056 |
 * | Base      | 0.005000   | 0.005001   | 0.005104   |
 *
 * On Avalanche, Arbitrum and Base the base fee sits at its floor most of the
 * time, so p75 is about the floor, and any increase stops submissions there.
 */
export const BASE_FEE_P75_WEI: Readonly<Record<EvmChain, bigint>> = harden({
  Ethereum: 252_000_000n,
  Avalanche: 7_500_000_000n,
  Arbitrum: 20_080_000n,
  Optimism: 25_360n,
  Base: 5_001_000n,
});

/** Blocks whose base fees are combined into the current value. */
export const CURRENT_BASE_FEE_BLOCKS = 20;

/** The median, so that a single unusual block neither opens nor closes the gate. */
export const medianBigint = (values: bigint[]): bigint => {
  values.length > 0 || Fail`no values`;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[Math.floor((sorted.length - 1) / 2)];
};

export type GasCheck = {
  chain: EvmChain;
  currentWei: bigint;
  limitWei: bigint;
  ok: boolean;
};

export const checkGas = (
  chain: EvmChain,
  currentWei: bigint,
  limits: Readonly<Record<EvmChain, bigint>> = BASE_FEE_P75_WEI,
): GasCheck => {
  const limitWei = limits[chain];
  limitWei !== undefined || Fail`no gas limit for ${chain}`;
  return harden({ chain, currentWei, limitWei, ok: currentWei <= limitWei });
};

export const formatGwei = (wei: bigint): string => {
  const gwei = Number(wei) / 1e9;
  return `${gwei.toPrecision(4)} gwei`;
};
