/** @file Verify per-holder redemption, delivery retries, and recovery after failures. */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';
import { AmountMath, makeIssuerKit } from '@agoric/ertp';
import { E, Far } from '@endo/far';
import { makeLiquidityRefund } from '../../src/utils/liquidity-refund.js';

const setup = async ({ rejectOffer = false, rejectDelivery = false } = {}) => {
  const lp = makeIssuerKit('FastLP');
  const usdc = makeIssuerKit('USDC');
  const sharePurse = lp.issuer.makeEmptyPurse();
  const usdcPurse = usdc.issuer.makeEmptyPurse();
  const shares = AmountMath.make(lp.brand, 100n);
  const minimum = AmountMath.make(usdc.brand, 110n);
  sharePurse.deposit(lp.mint.mintPayment(shares));
  let debits = 0;
  let offers = 0;
  let failDelivery = rejectDelivery;
  // Deliberately implement only the methods used by this recovery protocol.
  const fixture = {
    address: 'agoric1holder',
    shares,
    minimum,
    sharePurse: Far('Selected share purse', {
      withdraw(amount) {
        debits += 1;
        return sharePurse.withdraw(amount);
      },
      deposit: payment => sharePurse.deposit(payment),
    }),
    usdcPurse: Far('Selected USDC purse', {
      deposit(payment) {
        if (failDelivery) {
          failDelivery = false;
          throw Error('temporary delivery failure');
        }
        return usdcPurse.deposit(payment);
      },
    }),
    publicFacet: Far('Pool public', {
      makeWithdrawInvitation: () => Far('Invitation'),
    }),
    zoe: Far('Zoe offer fixture', {
      async offer(_invitation, proposal, payments) {
        await null;
        offers += 1;
        let payouts;
        if (rejectOffer) {
          payouts = { PoolShare: payments.PoolShare };
        } else {
          await lp.issuer.burn(payments.PoolShare, proposal.give.PoolShare);
          payouts = { USDC: usdc.mint.mintPayment(proposal.want.USDC) };
        }
        return Far('Seat', {
          getOfferResult() {
            if (rejectOffer) throw Error('pool shortfall');
          },
          getPayouts: () => harden(payouts),
        });
      },
    }),
  };
  const job = makeLiquidityRefund(
    /** @type {Parameters<typeof makeLiquidityRefund>[0]} */ (
      /** @type {unknown} */ (fixture)
    ),
  );
  return {
    job,
    sharePurse,
    usdcPurse,
    shares,
    minimum,
    counts: () => ({ debits, offers }),
  };
};

test('redeem once, pay original holder, and coalesce concurrent retries', async t => {
  const { job, sharePurse, usdcPurse, minimum, counts } = await setup();
  const [first, second] = await Promise.all([E(job).run(), E(job).run()]);
  t.is(first.phase, 'complete');
  t.deepEqual(first, second);
  await E(job).run();
  t.deepEqual(counts(), { debits: 1, offers: 1 });
  t.is(sharePurse.getCurrentAmount().value, 0n);
  t.deepEqual(usdcPurse.getCurrentAmount(), minimum);
});

test('return shares on offer failure and preserve failure status', async t => {
  const { job, sharePurse, shares, counts } = await setup({
    rejectOffer: true,
  });
  const status = await E(job).run();
  t.is(status.phase, 'refunded-shares');
  t.regex(status.error, /pool shortfall/);
  t.deepEqual(sharePurse.getCurrentAmount(), shares);
  await E(job).run();
  t.deepEqual(counts(), { debits: 1, offers: 1 });
});

test('retain payout and retry delivery without debiting or offering again', async t => {
  const { job, usdcPurse, minimum, counts } = await setup({
    rejectDelivery: true,
  });
  await t.throwsAsync(E(job).run(), { message: 'temporary delivery failure' });
  t.is((await E(job).getStatus()).phase, 'delivering');
  const recovery = await E(job).getRecoveryState();
  t.truthy(recovery.seat);
  t.truthy(recovery.payouts.USDC);
  t.is((await E(job).run()).phase, 'complete');
  t.deepEqual(usdcPurse.getCurrentAmount(), minimum);
  t.deepEqual(counts(), { debits: 1, offers: 1 });
});

test('uncertain offer keeps recovery references and never repeats the debit', async t => {
  const lp = makeIssuerKit('FastLP');
  const shares = AmountMath.make(lp.brand, 10n);
  const purse = lp.issuer.makeEmptyPurse();
  purse.deposit(lp.mint.mintPayment(shares));
  let debits = 0;
  const fixture = {
    address: 'agoric1holder',
    shares,
    minimum: shares,
    sharePurse: Far('Share purse', {
      withdraw(amount) {
        debits += 1;
        return purse.withdraw(amount);
      },
    }),
    usdcPurse: Far('Unused USDC purse'),
    publicFacet: Far('Pool', {
      makeWithdrawInvitation: () => Far('Invitation'),
    }),
    zoe: Far('Rejected offer', {
      offer: () => Promise.reject(Error('offer rejected')),
    }),
  };
  const job = makeLiquidityRefund(
    /** @type {Parameters<typeof makeLiquidityRefund>[0]} */ (
      /** @type {unknown} */ (fixture)
    ),
  );
  await t.throwsAsync(E(job).run(), { message: 'offer rejected' });
  const { payment } = await E(job).getRecoveryState();
  t.true(await lp.issuer.isLive(payment));
  await t.throwsAsync(E(job).run(), { message: /manual recovery required/ });
  t.is(debits, 1);
});
