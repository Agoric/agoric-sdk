/**
 * @file Order settlement repayment, OpCo disposition, and LP refunds in one core-eval.
 * @see {@link getManifestForWindDown}
 */
import {
  getManifestForRefundLiquidity,
  provideLiquidityRedemption,
  refundLiquidity,
} from './refund-liquidity.core.js';
import { getManifestForSettleOpCo, settleOpCo } from './settle-opco.core.js';

/**
 * @import {PromiseSpaceOf} from '@agoric/vats/src/core/types.js';
 * @import {RefundTerms} from './refund-liquidity.core.js';
 * @typedef {PromiseSpaceOf<{fastUsdcSettlementComplete: boolean}>} SettlementProgress
 */

/**
 * Repay LP principal and pay the capped settlement balance to OpCo, then
 * release the promise-space dependency that permits bank-held LP redemptions.
 * A failed settlement rejects the dependency and prevents LP debits.
 *
 * @param {Parameters<typeof settleOpCo>[0] & SettlementProgress} powers
 * @param {Parameters<typeof settleOpCo>[1]} config
 */
export const settleForWindDown = async (powers, config) => {
  await null;
  try {
    await settleOpCo(powers, config);
    powers.produce.fastUsdcSettlementComplete.resolve(true);
  } catch (cause) {
    powers.produce.fastUsdcSettlementComplete.reject(cause);
    throw cause;
  }
};
harden(settleForWindDown);

/**
 * Publish the bank-owning redemption service after settlement disposition has
 * completed. The refund batch consumes only the service it produces.
 *
 * @param {Parameters<typeof provideLiquidityRedemption>[0] & SettlementProgress} powers
 */
export const provideWindDownLiquidityRedemption = async powers => {
  await null;
  try {
    await powers.consume.fastUsdcSettlementComplete;
    await provideLiquidityRedemption(powers);
  } catch (cause) {
    powers.produce.fastUsdcLiquidityRedemption.reject(cause);
    throw cause;
  }
};
harden(provideWindDownLiquidityRedemption);

export { refundLiquidity };

/**
 * Compose one governance evaluation with separate authority grants for
 * settlement, the redemption provider, and batch execution. Promise-space
 * dependencies order those operations even when behaviors start concurrently.
 *
 * @param {unknown} utils
 * @param {Parameters<typeof getManifestForSettleOpCo>[1] & {refunds: RefundTerms[]}} config
 */
export const getManifestForWindDown = (
  utils,
  { refunds, ...settlementConfig },
) => {
  const settlement = getManifestForSettleOpCo(utils, settlementConfig);
  const { manifest } = getManifestForRefundLiquidity(utils, {
    options: { refunds },
  });
  const provider = manifest.provideLiquidityRedemption;
  assert(provider);
  return {
    manifest: {
      settleForWindDown: {
        ...settlement.manifest.settleOpCo,
        produce: { fastUsdcSettlementComplete: true },
      },
      provideWindDownLiquidityRedemption: {
        ...provider,
        consume: { ...provider.consume, fastUsdcSettlementComplete: true },
      },
      refundLiquidity: manifest.refundLiquidity,
    },
    options: { ...settlement.options, refunds },
  };
};
