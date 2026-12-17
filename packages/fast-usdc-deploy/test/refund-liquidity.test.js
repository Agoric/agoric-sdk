/** @file Verify refund core-eval preflight, original-holder payments, and recovery authority. */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';
import { makeIssuerKit, AmountMath } from '@agoric/ertp';
import { E, Far } from '@endo/far';
import { makePromiseKit } from '@endo/promise-kit';
import {
  refundLiquidity,
  provideLiquidityRedemption,
  getManifestForRefundLiquidity,
} from '../src/refund-liquidity.core.js';
import { refundProposalBuilder } from '../src/refund-liquidity.build.js';

/**
 * @import {RefundTerms} from '../src/refund-liquidity.core.js';
 */

const address = 'agoric1holder';
/** @type {RefundTerms} */
const terms = { address, shares: '100', minimum: '110' };

const setup = ({ encumbered = 0n, withdrawalOnly = true } = {}) => {
  const redemption = makePromiseKit();
  const lp = makeIssuerKit('FastLP');
  const usdc = makeIssuerKit('USDC');
  const sharePurse = lp.issuer.makeEmptyPurse();
  const usdcPurse = usdc.issuer.makeEmptyPurse();
  sharePurse.deposit(lp.mint.mintPayment(AmountMath.make(lp.brand, 100n)));
  let saved;
  let debits = 0;
  const consume = {
    fastUsdcLiquidityRedemption: redemption.promise,
    agoricNames: Far('Names', {
      lookup: (_kind, name) => (name === 'FastLP' ? lp.brand : usdc.brand),
    }),
    bankManager: Far('Banks', {
      getBankForAddress(requested) {
        assert.equal(requested, address);
        return Far('Bank', {
          getPurse: brand =>
            brand === lp.brand
              ? Far('Selected FastLP purse', {
                  getCurrentAmount: () => sharePurse.getCurrentAmount(),
                  withdraw(amount) {
                    assert(saved, 'save recovery authority before the debit');
                    debits += 1;
                    return sharePurse.withdraw(amount);
                  },
                  deposit: payment => sharePurse.deposit(payment),
                })
              : usdcPurse,
        });
      },
    }),
    fastUsdcKit: Promise.resolve(
      harden({
        creatorFacet: Far('Pool creator', {
          isWithdrawalOnly: () => withdrawalOnly,
        }),
        publicFacet: Far('Pool', {
          makeWithdrawInvitation: () => Far('Invitation'),
          getPublicTopics: () =>
            harden({
              poolMetrics: {
                subscriber: Far('Pool metrics', {
                  getUpdateSince: () =>
                    harden({
                      value: {
                        encumberedBalance: AmountMath.make(
                          usdc.brand,
                          encumbered,
                        ),
                      },
                    }),
                }),
              },
            }),
        }),
      }),
    ),
    zoe: Far('Zoe', {
      async offer(_invitation, proposal, payments) {
        await lp.issuer.burn(payments.PoolShare, proposal.give.PoolShare);
        const payouts = harden({
          USDC: usdc.mint.mintPayment(proposal.want.USDC),
        });
        return Far('Seat', {
          getOfferResult: () => undefined,
          getPayouts: () => payouts,
        });
      },
    }),
  };
  const fixture = {
    consume,
    produce: {
      fastUsdcLiquidityRedemption: redemption,
      fastUsdcKit: {
        reset: () => undefined,
        resolve(kit) {
          saved = kit;
          consume.fastUsdcKit = Promise.resolve(kit);
        },
      },
    },
  };
  return {
    powers: /** @type {Parameters<typeof provideLiquidityRedemption>[0]} */ (
      /** @type {unknown} */ (fixture)
    ),
    usdcPurse,
    debits: () => debits,
    saved: () => saved,
  };
};

test('core-eval saves private recovery authority before debiting and pays holder', async t => {
  const { powers, usdcPurse, debits, saved } = setup();
  await provideLiquidityRedemption(powers);
  t.is(debits(), 0);
  await refundLiquidity(
    {
      consume: {
        fastUsdcLiquidityRedemption: powers.consume.fastUsdcLiquidityRedemption,
      },
    },
    { options: { refunds: [terms] } },
  );
  t.is(debits(), 1);
  t.is(usdcPurse.getCurrentAmount().value, 110n);
  t.truthy(saved().liquidityRefunds);
  await t.throwsAsync(provideLiquidityRedemption(powers), {
    message: /already exists/,
  });
  t.is(debits(), 1);
});

test('require resolution of outstanding advances before any holder debit', async t => {
  const { powers, debits, saved } = setup({ encumbered: 299_739_207n });
  await provideLiquidityRedemption(powers);
  await t.throwsAsync(
    E(powers.consume.fastUsdcLiquidityRedemption).redeem(address, '100', '110'),
    { message: /resolve outstanding advances/ },
  );
  t.is(debits(), 0);
  t.deepEqual(await E(saved().liquidityRefunds).getStatuses(), []);
});

test('provider takes no refund list and accepts independently selected redemptions', async t => {
  const { powers, usdcPurse, debits, saved } = setup();
  await provideLiquidityRedemption(powers);
  const redemption = powers.consume.fastUsdcLiquidityRedemption;
  t.is(debits(), 0);
  t.deepEqual(Object.keys(await redemption), ['redeem']);
  const first = await E(redemption).redeem(address, '40', '45');
  t.is(first.phase, 'complete');
  await E(redemption).redeem(address, '60', '65');
  t.is(debits(), 2);
  t.is(usdcPurse.getCurrentAmount().value, 110n);
  t.is((await E(saved().liquidityRefunds).getStatuses()).length, 2);
  await E(saved().liquidityRefunds).run();
  t.is(debits(), 2);
});

test('concurrent identical redemptions share one recovery job and debit', async t => {
  const { powers, debits } = setup();
  await provideLiquidityRedemption(powers);
  const redemption = powers.consume.fastUsdcLiquidityRedemption;
  const statuses = await Promise.all([
    E(redemption).redeem(address, '100', '110'),
    E(redemption).redeem(address, '100', '110'),
  ]);
  t.deepEqual(statuses[0], statuses[1]);
  t.is(debits(), 1);
});

for (const [
  name,
  refunds,
  message,
] of /** @type {[string, RefundTerms[], RegExp][]} */ ([
  ['empty', [], /must not be empty/],
  ['duplicate', [terms, terms], /duplicate/],
  ['zero', [{ ...terms, shares: '0' }], /positive micro-units/],
  [
    'fractional',
    [{ ...terms, minimum: JSON.parse('"1.5"') }],
    /positive micro-units/,
  ],
])) {
  test(`reject ${name} refund parameters before debiting`, async t => {
    const { powers, debits, saved } = setup();
    await t.throwsAsync(refundLiquidity(powers, { options: { refunds } }), {
      message,
    });
    t.is(debits(), 0);
    t.falsy(saved());
  });
}

test('retry manifest has only the saved kit authority', async t => {
  const options = { retry: true };
  const proposal = await refundProposalBuilder({}, options);
  t.deepEqual(proposal.getManifestCall, [
    'getManifestForRefundLiquidity',
    { options },
  ]);
  t.deepEqual(getManifestForRefundLiquidity({}, { options }).manifest, {
    retryLiquidityRefunds: { consume: { fastUsdcKit: true } },
  });
});

test('initial manifest separates bank authority from batch execution', t => {
  const { manifest } = getManifestForRefundLiquidity(
    {},
    {
      options: { refunds: [terms] },
    },
  );
  t.deepEqual(manifest.refundLiquidity, {
    consume: { fastUsdcLiquidityRedemption: true },
  });
  t.deepEqual(manifest.provideLiquidityRedemption, {
    consume: {
      agoricNames: true,
      bankManager: true,
      fastUsdcKit: true,
      zoe: true,
    },
    produce: {
      fastUsdcKit: true,
      fastUsdcLiquidityRedemption: true,
    },
  });
});

test('batch needs only redemption authority and continues after a holder fails', async t => {
  const calls = [];
  const refunds = [terms, { ...terms, address: 'agoric1other' }];
  const powers = {
    consume: {
      fastUsdcLiquidityRedemption: Far('Redemption', {
        redeem(holder, shares, minimum) {
          calls.push({ address: holder, shares, minimum });
          if (holder === terms.address) throw Error('holder failed');
          return harden({
            address: holder,
            shares,
            minimum,
            phase: 'complete',
          });
        },
      }),
    },
  };
  await t.throwsAsync(
    refundLiquidity(
      /** @type {Parameters<typeof refundLiquidity>[0]} */ (
        /** @type {unknown} */ (powers)
      ),
      { options: { refunds } },
    ),
    {
      message: /liquidity refunds incomplete/,
    },
  );
  t.deepEqual(calls, refunds);
});

test('require withdrawal-only mode before any holder debit', async t => {
  const { powers, debits, saved } = setup({ withdrawalOnly: false });
  await provideLiquidityRedemption(powers);
  await t.throwsAsync(
    E(powers.consume.fastUsdcLiquidityRedemption).redeem(address, '100', '110'),
    { message: /must be withdrawal-only/ },
  );
  t.is(debits(), 0);
  t.deepEqual(await E(saved().liquidityRefunds).getStatuses(), []);
});

test('provider validates each request and checks available shares before debiting', async t => {
  const { powers, debits, saved } = setup();
  await provideLiquidityRedemption(powers);
  const redemption = powers.consume.fastUsdcLiquidityRedemption;
  for (const [
    holder,
    shares,
    minimum,
    message,
  ] of /** @type {[string, RefundTerms['shares'], RefundTerms['minimum'], RegExp][]} */ ([
    ['bad-address', '100', '110', /invalid address/],
    [address, '0', '110', /positive micro-units/],
    [address, '100', JSON.parse('"1.5"'), /positive micro-units/],
    [address, '101', '110', /insufficient FastLP/],
  ])) {
    await t.throwsAsync(E(redemption).redeem(holder, shares, minimum), {
      message,
    });
  }
  t.is(debits(), 0);
  t.deepEqual(await E(saved().liquidityRefunds).getStatuses(), []);
});
