/** @file Fund fixture LP positions and install the test-only paid-advance upgrade. */
import { AmountMath } from '@agoric/ertp';
import { E, Far } from '@endo/far';
import { makeMarshal } from '@endo/marshal';
import { SEED_COMPLETION } from './a3p-completion-paths.js';

/**
 * @import {BootstrapPowers} from '@agoric/vats/src/core/types.js';
 * @import {FastUSDCCorePowers} from '../src/start-fast-usdc.core.js';
 * @import {BundleID} from '@agoric/swingset-vat';
 */

/**
 * Deposit the fixture holders' USDC for bank-held FastLP, then accrue income
 * and pay principal to the borrower using the test-only contract bundle.
 * @param {BootstrapPowers & FastUSDCCorePowers} powers
 * @param {{options: {seedCode: {bundleID: BundleID}, fixture: {holders: {address: string, shares: string}[], borrower: string, anchorSeed: string, principal: string, poolIncome: string}}}} config
 * @see {@link https://docs.agoric.com/reference/zoe-api/zoe | Zoe offers}
 */
export const seed = async (powers, config) => {
  const { consume } = powers;
  const {
    options: { seedCode, fixture },
  } = config;
  const [kit, zoe, bankManager, agoricNames, chainStorage] = await Promise.all([
    consume.fastUsdcKit,
    consume.zoe,
    consume.bankManager,
    consume.agoricNames,
    consume.chainStorage,
  ]);
  const [USDC, FastLP] = await Promise.all(
    ['USDC', 'FastLP'].map(name => E(agoricNames).lookup('brand', name)),
  );
  const getPurse = (address, brand) =>
    E(E(bankManager).getBankForAddress(address)).getPurse(brand);
  const psm = await E(agoricNames).lookup('instance', 'psm-IST-USDC');
  const anchor = AmountMath.make(USDC, BigInt(fixture.anchorSeed));
  const funder = fixture.holders[0].address;
  const seedSeat = await E(zoe).offer(
    E(E(zoe).getPublicFacet(psm)).makeWantMintedInvitation(),
    harden({ give: { In: anchor } }),
    harden({ In: await E(getPurse(funder, USDC)).withdraw(anchor) }),
  );
  await E(seedSeat).getOfferResult();
  const ist = await E(agoricNames).lookup('brand', 'IST');
  await E(getPurse(funder, ist)).deposit(await E(seedSeat).getPayout('Out'));
  for (const holder of fixture.holders) {
    const cash = AmountMath.make(USDC, BigInt(holder.shares));
    const shares = AmountMath.make(FastLP, BigInt(holder.shares));
    const payment = await E(getPurse(holder.address, USDC)).withdraw(cash);
    const seat = await E(zoe).offer(
      E(kit.publicFacet).makeDepositInvitation(),
      harden({ give: { USDC: cash }, want: { PoolShare: shares } }),
      harden({ USDC: payment }),
    );
    await E(seat).getOfferResult();
    await E(getPurse(holder.address, FastLP)).deposit(
      await E(seat).getPayout('PoolShare'),
    );
  }
  const seedFeePayment = await E(
    getPurse(fixture.holders[0].address, USDC),
  ).withdraw(AmountMath.make(USDC, BigInt(fixture.poolIncome)));
  let receiveControl;
  const control = new Promise(resolve => {
    receiveControl = resolve;
  });
  await E(kit.adminFacet).upgradeContract(
    seedCode.bundleID,
    harden({
      ...kit.privateArgs,
      seedControlReceiver: Far('a3p setup receiver', {
        receive: receiveControl,
      }),
    }),
  );
  await E(control).run(
    seedFeePayment,
    await getPurse(fixture.borrower, USDC),
    fixture.principal,
    fixture.poolIncome,
  );
  assert(chainStorage, 'fixture requires chain storage');
  const node = await E(chainStorage).makeChildNode(SEED_COMPLETION);
  await E(node).setValue(JSON.stringify(makeMarshal().toCapData('fulfilled')));
};
harden(seed);

/**
 * Build the authority permit and pin the fixture-only contract bundle.
 * @param {unknown} _utils
 * @param {{seedRef: {bundleID: BundleID}, fixture: Parameters<typeof seed>[1]['options']['fixture']}} config
 */
export const getManifestForSeed = (_utils, { seedRef, fixture }) =>
  harden({
    manifest: {
      [seed.name]: {
        consume: {
          fastUsdcKit: true,
          zoe: true,
          bankManager: true,
          agoricNames: true,
          chainStorage: true,
        },
      },
    },
    options: { seedCode: seedRef, fixture },
  });
