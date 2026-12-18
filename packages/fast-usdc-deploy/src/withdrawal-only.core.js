/**
 * @file Upgrade FastUSDC to stop new liquidity deposits and advances.
 * @see {@link makeFastUsdcWithdrawalOnly}
 */
import { Fail } from '@endo/errors';
import { E } from '@endo/far';

/**
 * @import {BundleID} from '@agoric/swingset-vat';
 * @import {ManifestBundleRef} from '@agoric/deploy-script-support/src/externalTypes.js';
 * @import {BootstrapManifest} from '@agoric/vats/src/core/lib-boot.js';
 * @import {FastUSDCCorePowers} from './start-fast-usdc.core.js';
 */

/**
 * Upgrade the existing FastUSDC instance with `withdrawalOnly: true`, retaining
 * its other private arguments and any saved refund recovery references.
 * Confirm the contract's durable latch before resolving successfully. This
 * closes new pool deposits/borrows without withdrawing or reallocating funds.
 * @see {@link https://docs.agoric.com/guides/zoe/contract-upgrade | Zoe adminFacet upgrade protocol}
 *
 * @param {FastUSDCCorePowers} powers
 * @param {{ options: { fastUsdcCode: { bundleID: BundleID } } }} config
 */
export const makeFastUsdcWithdrawalOnly = async (
  { consume: { fastUsdcKit }, produce },
  { options: { fastUsdcCode } },
) => {
  const kit = await fastUsdcKit;
  const privateArgs = harden({ ...kit.privateArgs, withdrawalOnly: true });
  await E(kit.adminFacet).upgradeContract(fastUsdcCode.bundleID, privateArgs);
  produce.fastUsdcKit.reset();
  produce.fastUsdcKit.resolve(harden({ ...kit, privateArgs }));
  (await E(kit.creatorFacet).isWithdrawalOnly()) ||
    Fail`FastUSDC did not enter withdrawal-only mode`;
};
harden(makeFastUsdcWithdrawalOnly);

/**
 * Grant this upgrade only access to the existing FastUSDC bootstrap kit and
 * its replacement producer, and pass the installed contract bundle reference.
 *
 * @param {unknown} _utils
 * @param {{ installKeys: { fastUsdc: ManifestBundleRef } }} config
 */
export const getManifestForWithdrawalOnly = (_utils, { installKeys }) => ({
  /** @type {BootstrapManifest} */
  manifest: {
    makeFastUsdcWithdrawalOnly: {
      consume: { fastUsdcKit: true },
      produce: { fastUsdcKit: true },
    },
  },
  options: { fastUsdcCode: installKeys.fastUsdc },
});
