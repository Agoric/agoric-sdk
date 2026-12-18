/**
 * @file Record fulfillment of the combined production wind-down in a3p.
 * @see {@link refundLiquidity}
 */
import { E } from '@endo/far';
import { makeMarshal } from '@endo/marshal';
import { WIND_DOWN_COMPLETION } from './a3p-completion-paths.js';
import {
  getManifestForWindDown,
  refundLiquidity as refundProductionLiquidity,
} from '../src/wind-down.core.js';

/**
 * @import {BootstrapPowers} from '@agoric/vats/src/core/types.js';
 */
export {
  provideWindDownLiquidityRedemption,
  settleForWindDown,
} from '../src/wind-down.core.js';

/**
 * Publish a test completion marker after the production refunds return.
 * The redemption service is available only after repayment and the OpCo send.
 * @param {Parameters<typeof refundProductionLiquidity>[0] & {consume: Pick<BootstrapPowers['consume'], 'chainStorage'>}} powers
 * @param {Parameters<typeof refundProductionLiquidity>[1]} config
 */
export const refundLiquidity = async (powers, config) => {
  await refundProductionLiquidity(powers, config);
  const storage = await powers.consume.chainStorage;
  assert(storage, 'fixture requires chain storage');
  const node = await E(storage).makeChildNode(WIND_DOWN_COMPLETION);
  await E(node).setValue(JSON.stringify(makeMarshal().toCapData('fulfilled')));
};
harden(refundLiquidity);

/**
 * Extend the production manifest with storage authority for the test marker.
 * @param {Parameters<typeof getManifestForWindDown>[0]} utils
 * @param {Parameters<typeof getManifestForWindDown>[1]} config
 */
export const getManifestForTestWindDown = (utils, config) => {
  const { manifest, ...rest } = getManifestForWindDown(utils, config);
  return harden({
    ...rest,
    manifest: {
      ...manifest,
      refundLiquidity: {
        consume: { ...manifest.refundLiquidity.consume, chainStorage: true },
      },
    },
  });
};
