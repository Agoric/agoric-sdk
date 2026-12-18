/**
 * @file Redeem an explicitly approved list of bank-held FastLP balances.
 * @see {@link refundLiquidity}
 */
import { AmountMath } from '@agoric/ertp';
import { Fail } from '@endo/errors';
import { E, Far } from '@endo/far';
import { makeLiquidityRefund } from './utils/liquidity-refund.js';

/**
 * @import {FastUSDCKit} from './start-fast-usdc.core.js';
 * @import {BootstrapPowers, PromiseSpaceOf} from '@agoric/vats/src/core/types.js';
 * @import {FastUSDCCorePowers} from './start-fast-usdc.core.js';
 * @import {BootstrapManifestPermit} from '@agoric/vats/src/core/lib-boot.js';
 */

/**
 * One governance-selected redemption, with no separate recipient override.
 * @typedef {object} RefundTerms
 * @property {string} address Holder's Agoric address for both share debit and USDC credit.
 * @property {`${bigint}`} shares Positive FastLP amount in integer micro-units.
 * @property {`${bigint}`} minimum Positive minimum USDC payout in integer micro-units.
 */

/**
 * Existing FastUSDC bootstrap kit with private access to a saved refund batch.
 * @typedef {FastUSDCKit & {
 *   liquidityRefunds?: ReturnType<typeof makeRefundBatch>
 * }} RefundKit
 *
 * @typedef {ReturnType<typeof makeLiquidityRefund>} LiquidityRefund
 * @typedef {{
 *   redeem(address: string, shares: RefundTerms['shares'], minimum: RefundTerms['minimum']): ReturnType<LiquidityRefund['run']>
 * }} LiquidityRedemption
 * @typedef {PromiseSpaceOf<{
 *   fastUsdcLiquidityRedemption: LiquidityRedemption
 * }>} LiquidityRedemptionPowers
 */

/** @param {ReturnType<typeof makeLiquidityRefund>[]} refunds */
const makeRefundBatch = refunds =>
  Far('FastUSDC liquidity refunds', {
    getStatuses: () =>
      Promise.all(refunds.map(refund => E(refund).getStatus())),
    getRecoveryStates: () =>
      Promise.all(refunds.map(refund => E(refund).getRecoveryState())),
    async run() {
      // Preserve progress for each holder even if another fails.
      const results = await Promise.allSettled(
        refunds.map(refund => E(refund).run()),
      );
      const statuses = await Promise.all(
        refunds.map(refund => E(refund).getStatus()),
      );
      if (
        results.some(result => result.status === 'rejected') ||
        statuses.some(status => status.phase !== 'complete')
      ) {
        throw Fail`liquidity refunds incomplete: ${statuses}`;
      }
      return statuses;
    },
  });

/** @param {RefundTerms} terms */
const validateRefundTerms = ({ address, shares, minimum }) => {
  /^agoric1[0-9a-z]+$/.test(address) || Fail`invalid address ${address}`;
  for (const value of [shares, minimum]) {
    /^[1-9][0-9]*$/.test(value) ||
      Fail`expected positive micro-units: ${value}`;
  }
};

/**
 * Publish a facet for redeeming bank-held FastLP into USDC for the same holder.
 * Each redeem(address, shares, minimum) call withdraws shares, offers them for
 * at least the minimum USDC, and deposits payouts into the same address's bank.
 * Holding the facet authorizes redemption for any bank address. Failed offers
 * return their share payouts to that holder.
 *
 * Each redemption requires withdrawal-only mode, zero encumbrance, and enough
 * shares. Jobs are saved privately in fastUsdcKit.liquidityRefunds before any
 * debit. Identical arguments reuse the same job, including on concurrent calls;
 * different arguments create separate jobs. The facet exposes only redemption
 * status data, keeping purses and recovery authority private.
 * See {@link retryLiquidityRefunds} for saved-job recovery.
 *
 * @param {BootstrapPowers & FastUSDCCorePowers & LiquidityRedemptionPowers} powers
 * @returns {Promise<void>} Resolves after publishing the facet, before any debit.
 * @throws {Error} If a redemption provider already exists.
 */
export const provideLiquidityRedemption = async powers => {
  const { agoricNames, bankManager, zoe } = powers.consume;
  /** @type {RefundKit} */
  const kit = await powers.consume.fastUsdcKit;
  !kit.liquidityRefunds || Fail`refund provider already exists; use retry`;
  const [shareBrand, usdcBrand] = await Promise.all(
    ['FastLP', 'USDC'].map(name => E(agoricNames).lookup('brand', name)),
  );
  /** @type {LiquidityRefund[]} */
  const jobs = [];
  /** @type {Map<string, Promise<LiquidityRefund>>} */
  const jobsByTerms = new Map();
  /** @param {RefundTerms} terms */
  const makeRefundJob = async ({ address, shares, minimum }) => {
    const withdrawalOnly = await E(kit.creatorFacet).isWithdrawalOnly();
    withdrawalOnly ||
      Fail`FastUSDC must be withdrawal-only before refunding liquidity`;
    const { poolMetrics } = await E(kit.publicFacet).getPublicTopics();
    const { value: metrics } = await E(poolMetrics.subscriber).getUpdateSince();
    AmountMath.isEmpty(metrics.encumberedBalance) ||
      Fail`resolve outstanding advances before refunding liquidity: ${metrics.encumberedBalance}`;
    const bank = E(bankManager).getBankForAddress(address);
    const [sharePurse, usdcPurse] = await Promise.all([
      E(bank).getPurse(shareBrand),
      E(bank).getPurse(usdcBrand),
    ]);
    const amount = AmountMath.make(shareBrand, BigInt(shares));
    AmountMath.isGTE(await E(sharePurse).getCurrentAmount(), amount) ||
      Fail`insufficient FastLP for ${address}`;
    const job = makeLiquidityRefund({
      address,
      shares: amount,
      minimum: AmountMath.make(usdcBrand, BigInt(minimum)),
      sharePurse,
      usdcPurse,
      publicFacet: kit.publicFacet,
      zoe: await zoe,
    });
    jobs.push(job);
    return job;
  };
  const liquidityRefunds = makeRefundBatch(jobs);
  // Save the private job registry before publishing authority that can debit.
  (await powers.consume.fastUsdcKit) === kit ||
    Fail`FastUSDC kit changed during preparation`;
  powers.produce.fastUsdcKit.reset();
  powers.produce.fastUsdcKit.resolve(harden({ ...kit, liquidityRefunds }));
  powers.produce.fastUsdcLiquidityRedemption.resolve(
    Far('FastUSDC liquidity redemption', {
      redeem(address, shares, minimum) {
        validateRefundTerms({ address, shares, minimum });
        const key = JSON.stringify([address, shares, minimum]);
        let job = jobsByTerms.get(key);
        if (!job) {
          job = makeRefundJob({ address, shares, minimum });
          jobsByTerms.set(key, job);
          // Preparation never debits. A failed preparation may safely be retried.
          job.catch(() => jobsByTerms.delete(key));
        }
        return E(job).run();
      },
    }),
  );
};
harden(provideLiquidityRedemption);

/**
 * Validate the refund list and invoke the promise-space redemption facet for
 * each entry.
 * Each holder progresses independently; any rejected or returned-share outcome
 * makes the batch incomplete without rolling back successful redemptions.
 *
 * @param {Pick<LiquidityRedemptionPowers, 'consume'>} powers
 * @param {{ options: { refunds: RefundTerms[] } }} config Approved redemptions.
 * @throws {Error} If any redemption rejects or remains incomplete.
 */
export const refundLiquidity = async (
  { consume },
  { options: { refunds } },
) => {
  refunds.length > 0 || Fail`refund list must not be empty`;
  const seen = new Set();
  for (const terms of refunds) {
    validateRefundTerms(terms);
    !seen.has(terms.address) || Fail`duplicate address ${terms.address}`;
    seen.add(terms.address);
  }
  const redemption = consume.fastUsdcLiquidityRedemption;
  const results = await Promise.allSettled(
    refunds.map(({ address, shares, minimum }) =>
      E(redemption).redeem(address, shares, minimum),
    ),
  );
  if (
    results.some(
      result =>
        result.status === 'rejected' || result.value.phase !== 'complete',
    )
  ) {
    throw Fail`liquidity refunds incomplete: ${results}`;
  }
};
harden(refundLiquidity);

/**
 * Resume the saved refund batch without creating a new holder list. Completed
 * holders are skipped; uncertain debits/offers still need explicit recovery,
 * and returned-share outcomes remain incomplete rather than being reoffered.
 *
 * @param {FastUSDCCorePowers} powers
 */
export const retryLiquidityRefunds = async powers => {
  /** @type {RefundKit} */
  const kit = await powers.consume.fastUsdcKit;
  if (!kit.liquidityRefunds) throw Fail`no refund batch to retry`;
  await E(kit.liquidityRefunds).run();
};
harden(retryLiquidityRefunds);

/** @satisfies {BootstrapManifestPermit} */
const redemptionPermit = harden({
  consume: {
    agoricNames: true,
    bankManager: true,
    fastUsdcKit: true,
    zoe: true,
  },
  produce: { fastUsdcKit: true, fastUsdcLiquidityRedemption: true },
});

/**
 * Select either initial redemption or saved-batch retry and declare its
 * bootstrap powers. Initial execution separates the bank-owning provider from
 * the batch, which consumes only redemption authority. Retry receives only the
 * existing FastUSDC kit and resumes its saved jobs.
 *
 * @param {unknown} _utils
 * @param {{ options: { refunds?: RefundTerms[]; retry?: boolean } }} config
 */
export const getManifestForRefundLiquidity = (_utils, { options }) => ({
  manifest: options.retry
    ? { retryLiquidityRefunds: { consume: { fastUsdcKit: true } } }
    : {
        provideLiquidityRedemption: redemptionPermit,
        refundLiquidity: { consume: { fastUsdcLiquidityRedemption: true } },
      },
  options,
});
