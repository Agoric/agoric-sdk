/**
 * @file Repay FastUSDC LP principal and cap the payment to OpCo.
 * @see {@link settleOpCo}
 */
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
 * @typedef {{poolBankPrincipalUusdc: string, opcoCapUusdc: string}} SettlementAmounts
 */

/** Reimbursement address supplied for the historical replacement payments. */
export const OPCO_ADDRESS = 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h';

const trace = makeTracer('FUSD-OpCo', true);

/**
 * Upgrade FastUSDC into withdrawal-only mode and repay LP principal from the
 * specified pool-account sweep and then settlement. Pay OpCo up to the approved
 * cap after repayment succeeds. The bank debit and credit use Cosmos x/bank.
 * @see {@link https://docs.cosmos.network/main/build/modules/bank | Cosmos bank module}
 *
 * @param {{consume: Pick<(BootstrapPowers & FastUSDCCorePowers)['consume'], 'fastUsdcKit' | 'zoe' | 'localchain'>}} powers
 * @param {{options: {fastUsdcCode: {bundleID: BundleID}} & SettlementAmounts}} config
 */
export const settleOpCo = async (
  { consume: { fastUsdcKit, zoe, localchain } },
  { options: { fastUsdcCode, poolBankPrincipalUusdc, opcoCapUusdc } },
) => {
  assert(fastUsdcCode?.bundleID, 'missing Fast USDC bundle ID');
  const naturalText = /^(0|[1-9][0-9]*)$/;
  naturalText.test(poolBankPrincipalUusdc) ||
    Fail`Invalid pool bank principal ${poolBankPrincipalUusdc}`;
  naturalText.test(opcoCapUusdc) || Fail`Invalid OpCo cap ${opcoCapUusdc}`;
  const opcoCap = BigInt(opcoCapUusdc);
  const { instance, publicFacet, creatorFacet, adminFacet, privateArgs } =
    await fastUsdcKit;
  const upgraded = await E(adminFacet).upgradeContract(
    fastUsdcCode.bundleID,
    harden({ ...privateArgs, withdrawalOnly: true }),
  );
  trace('Fast USDC upgraded for settlement disposition', upgraded);
  const repaid = await E(creatorFacet).repayAdvancesForWindDown(
    BigInt(poolBankPrincipalUusdc),
  );
  trace('outstanding LP principal repaid', repaid);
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
  naturalText.test(balance.amount) ||
    Fail`Invalid settlement amount ${balance.amount}`;
  const available = BigInt(balance.amount);
  const amount = AmountMath.make(
    brands.USDC,
    available < opcoCap ? available : opcoCap,
  );
  trace('settlement disposition', {
    settlementAccount,
    destination: OPCO_ADDRESS,
    denom: usdcDenom,
    available,
    amount: amount.value,
  });
  if (AmountMath.isEmpty(amount)) {
    trace('OpCo payment amount is zero');
    return;
  }
  try {
    const balances = await E(creatorFacet).sendFromSettlementAccount(
      OPCO_ADDRESS,
      amount,
    );
    trace('settlement disposition complete', balances);
  } catch (error) {
    trace('settlement disposition failed', error);
    throw error;
  }
};
harden(settleOpCo);

/** @satisfies {BootstrapManifestPermit} */
const permit = harden({
  consume: {
    fastUsdcKit: true,
    zoe: true,
    localchain: true,
  },
});

/**
 * @param {unknown} _utils
 * @param {{installKeys: {fastUsdc: ERef<ManifestBundleRef>}} & SettlementAmounts} config
 */
export const getManifestForSettleOpCo = (
  _utils,
  { installKeys, poolBankPrincipalUusdc, opcoCapUusdc },
) => ({
  manifest: { [settleOpCo.name]: permit },
  options: {
    fastUsdcCode: installKeys.fastUsdc,
    poolBankPrincipalUusdc,
    opcoCapUusdc,
  },
});
