/** @file Transfer Fast USDC's settlement USDC to OpCo by governance decision. */
import { AmountMath } from '@agoric/ertp';
import { makeTracer } from '@agoric/internal';
import { heapVowTools } from '@agoric/vow';
import { Fail } from '@endo/errors';
import { E } from '@endo/far';

/**
 * @import {BootstrapPowers} from '@agoric/vats/src/core/types.js';
 * @import {BootstrapManifestPermit} from '@agoric/vats/src/core/lib-boot.js';
 * @import {FastUSDCCorePowers} from './start-fast-usdc.core.js';
 * @import {ManifestBundleRef} from '@agoric/deploy-script-support/src/externalTypes.js';
 * @import {ERef} from '@agoric/vow';
 * @import {BundleID} from '@agoric/swingset-vat';
 */

/** Reimbursement address supplied for the historical replacement payments. */
export const OPCO_ADDRESS = 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h';

const trace = makeTracer('FUSD-OpCo', true);

/**
 * Send the entire queried USDC balance, including the unattributed remainder.
 * The approved artifact fixes the recipient; the bank query determines the amount.
 *
 * @param {{consume: Pick<(BootstrapPowers & FastUSDCCorePowers)['consume'], 'fastUsdcKit' | 'zoe' | 'localchain' | 'vatAdminSvc' | 'vatStore'>}} powers
 * @param {{options: {fastUsdcCode: {bundleID: BundleID}, localchainCode: {bundleID: BundleID}}}} config
 */
export const settleOpCo = async (
  { consume: { fastUsdcKit, zoe, localchain, vatAdminSvc, vatStore } },
  { options: { fastUsdcCode, localchainCode } },
) => {
  assert(fastUsdcCode?.bundleID, 'missing Fast USDC bundle ID');
  assert(localchainCode?.bundleID, 'missing localchain bundle ID');
  // Upgrade first: legacy settlement accounts cannot add the sequence state
  // needed by the predecessor's post-MsgSend notification implementation.
  const localchainBundleCap = await E(vatAdminSvc).getBundleCap(
    localchainCode.bundleID,
  );
  const { adminNode } = await E(vatStore).get('localchain');
  await E(adminNode).upgrade(localchainBundleCap, {});
  const { instance, publicFacet, creatorFacet, adminFacet, privateArgs } =
    await fastUsdcKit;
  const upgraded = await E(adminFacet).upgradeContract(
    fastUsdcCode.bundleID,
    privateArgs,
  );
  trace('Fast USDC upgraded for settlement disposition', upgraded);
  const { addresses } = await E(publicFacet).getStaticInfo();
  const { settlementAccount } = addresses;
  const { usdcDenom, brands } = await E(zoe).getTerms(instance);
  const { balance } = await heapVowTools.when(
    E(localchain).query(
      harden(
        /** @type {const} */ ({
          '@type': '/cosmos.bank.v1beta1.QueryBalanceRequest',
          address: settlementAccount,
          denom: usdcDenom,
        }),
      ),
    ),
  );
  if (!balance || balance.denom !== usdcDenom) {
    throw Fail`Unexpected settlement balance ${balance}`;
  }
  /^(0|[1-9][0-9]*)$/.test(balance.amount) ||
    Fail`Invalid settlement amount ${balance.amount}`;
  const amount = AmountMath.make(brands.USDC, BigInt(balance.amount));
  trace('settlement disposition', {
    settlementAccount,
    destination: OPCO_ADDRESS,
    amount,
  });
  if (AmountMath.isEmpty(amount)) {
    trace('settlement USDC balance is zero; nothing to send');
    return;
  }
  const balances = await E(creatorFacet).sendFromSettlementAccount(
    OPCO_ADDRESS,
    amount,
  );
  trace('settlement disposition complete', balances);
};
harden(settleOpCo);

/** @satisfies {BootstrapManifestPermit} */
const permit = harden({
  consume: {
    fastUsdcKit: true,
    zoe: true,
    localchain: true,
    vatAdminSvc: true,
    vatStore: true,
  },
});

/**
 * @param {unknown} _utils
 * @param {{installKeys: {fastUsdc: ERef<ManifestBundleRef>, localchain: ERef<ManifestBundleRef>}}} config
 */
export const getManifestForSettleOpCo = (_utils, { installKeys }) => ({
  manifest: { [settleOpCo.name]: permit },
  options: {
    fastUsdcCode: installKeys.fastUsdc,
    localchainCode: installKeys.localchain,
  },
});
