/** @file Encode and check the generated wind-up accounting files. */
import { BrandShape } from '@agoric/ertp';
import { M } from '@endo/patterns';

/**
 * @import {CastedPattern, TypeFromPattern} from '@endo/patterns';
 * @import {PoolMetrics} from '../../../packages/fast-usdc/src/types.js';
 */

/** @type {CastedPattern<bigint>} */
const positive = M.and(M.nat(), M.gte(1n));
export const RefundsShape = M.arrayOf(
  harden({ address: M.string(), shares: positive, minimum: positive }),
);

const coin = harden({ denom: M.string(), amount: M.nat() });
const coins = M.arrayOf(coin);
const amount = harden({ brand: BrandShape, value: M.nat() });

/** @type {CastedPattern<PoolMetrics>} */
const metrics = harden({
  encumberedBalance: amount,
  shareWorth: { numerator: amount, denominator: amount },
  totalContractFees: amount,
  totalPoolFees: amount,
  totalBorrows: amount,
  totalRepays: amount,
});

export const BalanceSnapshotShape = harden({
  settlement: coins,
  opco: coins,
  poolBank: coins,
  supply: coin,
  holders: M.arrayOf(coins),
  borrower: coins,
  metrics,
});

/** @typedef {TypeFromPattern<typeof BalanceSnapshotShape>} BalanceSnapshot */
