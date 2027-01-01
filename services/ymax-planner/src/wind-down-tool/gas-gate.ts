/**
 * @file Gas price gate for wind-down submissions (AGO-1813).
 *
 * A wind-down step should not run while gas is elevated. The gate compares the
 * current EVM base fee with a fixed per-chain limit: 150% of the median base
 * fee over 30 days. (The planner's auto-claim uses the same rule by default,
 * `AUTO_CLAIM_MAX_GAS_COST_SPIKE=1.5:P30D:p50`.)
 *
 * Only the base fee is compared. It is what spikes; tips are small and noisy,
 * and the history of tips is not available on every chain. On OP-stack chains
 * the L1 data fee is ignored.
 */
import { Fail } from '@endo/errors';

import type { EvmChain } from '../pending-tx-manager.ts';

/**
 * 30-day median of the block base fee, in wei per gas unit.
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
 * time, so a percentile limit would be about the floor and stop submissions at
 * any increase. A multiple of the median leaves headroom there.
 */
export const BASE_FEE_P50_WEI: Readonly<Record<EvmChain, bigint>> = harden({
  Ethereum: 132_600_000n,
  Avalanche: 7_500_000_000n,
  Arbitrum: 20_020_000n,
  Optimism: 10_000n,
  Base: 5_000_000n,
});

/**
 * The low base fee a wind-down can wait for: the 30-day 25th percentile.
 * Ethereum's is from `eth_feeHistory` over 122,880 blocks (120 runs of 1024)
 * in the 30 days to 2026-12-18 (p50 0.1315 gwei, close to the table above);
 * on the other chains the base fee sits at its floor, which is also the p50.
 * Ethereum's base fee is usually about this low from 21:00 to 13:00 UTC.
 */
export const BASE_FEE_LOW_WEI: Readonly<Record<EvmChain, bigint>> = harden({
  Ethereum: 69_600_000n,
  Avalanche: 7_500_000_000n,
  Arbitrum: 20_020_000n,
  Optimism: 10_000n,
  Base: 5_000_000n,
});

/** The limit, as a fraction of the 30-day median: 150%. */
export const LIMIT_OVER_MEDIAN = harden({ numerator: 3n, denominator: 2n });

export const BASE_FEE_LIMIT_WEI: Readonly<Record<EvmChain, bigint>> = harden(
  Object.fromEntries(
    Object.entries(BASE_FEE_P50_WEI).map(([chain, p50]) => [
      chain,
      (p50 * LIMIT_OVER_MEDIAN.numerator) / LIMIT_OVER_MEDIAN.denominator,
    ]),
  ) as Record<EvmChain, bigint>,
);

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
  limits: Readonly<Record<EvmChain, bigint>> = BASE_FEE_LIMIT_WEI,
): GasCheck => {
  const limitWei = limits[chain];
  limitWei !== undefined || Fail`no gas limit for ${chain}`;
  return harden({ chain, currentWei, limitWei, ok: currentWei <= limitWei });
};

export const formatGwei = (wei: bigint): string => {
  const gwei = Number(wei) / 1e9;
  return `${gwei.toPrecision(4)} gwei`;
};
