/** @file Verify FastLP redemption through actual FastUSDC and Zoe with test purses. */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';
import { AmountMath } from '@agoric/ertp';
import { E } from '@endo/far';
import { makeTestContext } from '@aglocal/fast-usdc-contract/test/contract-setup.ts';
import { makeLiquidityRefund } from '../src/utils/liquidity-refund.js';

test('redeem shares through the actual FastUSDC contract and Zoe', async t => {
  const { common, startKit } = await makeTestContext(t);
  const { zoe, publicFacet, terms } = startKit;
  const usdcBrand = terms.brands.USDC;
  const shareBrand = terms.brands.PoolShares;
  const amount = AmountMath.make(usdcBrand, 100_000_000n);
  const payment = await common.utils.pourPayment(amount);
  const invitation = await E(publicFacet).makeDepositInvitation();
  const seat = await E(zoe).offer(
    invitation,
    harden({
      give: { USDC: amount },
      want: { PoolShare: AmountMath.makeEmpty(shareBrand) },
    }),
    harden({ USDC: payment }),
  );
  await E(seat).getOfferResult();
  const sharesPayment = await E(seat).getPayout('PoolShare');
  const sharePurse = await E(terms.issuers.PoolShares).makeEmptyPurse();
  const shares = await E(sharePurse).deposit(sharesPayment);
  const usdcPurse = await E(common.brands.usdc.issuer).makeEmptyPurse();
  const fixture = {
    address: 'agoric1holder',
    shares,
    minimum: amount,
    sharePurse,
    usdcPurse,
    publicFacet,
    zoe,
  };
  const refund = makeLiquidityRefund(
    fixture as unknown as Parameters<typeof makeLiquidityRefund>[0],
  );
  t.is((await E(refund).run()).phase, 'complete');
  t.deepEqual(await E(usdcPurse).getCurrentAmount(), amount);
  t.deepEqual(
    await E(sharePurse).getCurrentAmount(),
    AmountMath.makeEmpty(shareBrand),
  );
  // The terminal operation is idempotent even after the shares are burned.
  t.is((await E(refund).run()).phase, 'complete');
  t.deepEqual(await E(usdcPurse).getCurrentAmount(), amount);
});
