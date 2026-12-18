/** @file Verify settlement priority, payout limits and refund dependencies. */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';
import { makeIssuerKit } from '@agoric/ertp';
import { Far } from '@endo/far';
import { heapVowTools } from '@agoric/vow';
import { proposalBuilder } from '../src/settle-opco.build.js';
import { windDownProposalBuilder } from '../src/wind-down.build.js';
import {
  getManifestForWindDown,
  provideWindDownLiquidityRedemption,
  settleForWindDown,
} from '../src/wind-down.core.js';
import {
  getManifestForSettleOpCo,
  settleOpCo,
} from '../src/settle-opco.core.js';

const config = harden(
  /** @type {const} */ ({
    options: {
      fastUsdcCode: { bundleID: 'b1-test' },
      poolBankPrincipalUusdc: '99850',
      opcoAddress: 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h',
      opcoCapUusdc: '12335103624',
    },
  }),
);

/** @param {{amount?: string, denom?: string, queryError?: Error, sendError?: Error, upgradeError?: Error, principal?: bigint, repaymentError?: Error}} [options] */
const setup = (options = {}) => {
  const {
    amount = '12634742981',
    denom = 'ibc/usdc',
    queryError,
    sendError,
    upgradeError,
    principal = 0n,
    repaymentError,
  } = options;
  let settlementAmount = amount;
  const { brand } = makeIssuerKit('USDC');
  const queries = [];
  const sends = [];
  const upgrades = [];
  const repayments = [];
  const privateArgs = harden({ retained: true });
  const instance = Far('instance');
  const settlementAccount = 'agoric1settlement';
  const powers = harden({
    consume: {
      fastUsdcKit: Promise.resolve(
        harden({
          instance,
          privateArgs,
          adminFacet: Far('admin', {
            upgradeContract: (bundleID, args) => {
              upgrades.push({ bundleID, args });
              if (upgradeError) throw upgradeError;
              return harden({ incarnationNumber: 2 });
            },
          }),
          publicFacet: Far('public', {
            getStaticInfo: () => harden({ addresses: { settlementAccount } }),
          }),
          creatorFacet: Far('creator', {
            repayAdvancesForWindDown(poolBankPrincipal) {
              assert.equal(
                upgrades.length,
                1,
                'contract upgrade must precede repayment',
              );
              const fromSettlement = principal - poolBankPrincipal;
              repayments.push({ poolBankPrincipal, fromSettlement });
              if (repaymentError) throw repaymentError;
              if (fromSettlement > 0n) {
                const available = BigInt(settlementAmount);
                if (available < fromSettlement)
                  throw Error('insufficient settlement for principal');
                settlementAmount = `${available - fromSettlement}`;
              }
              return harden({ brand, value: principal });
            },
            sendFromSettlementAccount: (recipient, sent) => {
              sends.push({ recipient, amount: sent });
              if (sendError) throw sendError;
              return harden({ before: [], after: [] });
            },
          }),
        }),
      ),
      zoe: Far('zoe', {
        getTerms: actual => {
          assert.equal(actual, instance);
          return harden({ usdcDenom: 'ibc/usdc', brands: { USDC: brand } });
        },
      }),
      localchain: Far('localchain', {
        query: request => {
          queries.push(request);
          if (queryError) throw queryError;
          assert.equal(
            upgrades.length,
            1,
            'upgrade must complete before querying',
          );
          return heapVowTools.asVow(() =>
            harden({ balance: { denom, amount: settlementAmount } }),
          );
        },
      }),
    },
  });
  return {
    // Minimal doubles for the three remote facets exercised by this CoreEval.
    powers: /** @type {Parameters<typeof settleOpCo>[0]} */ (
      /** @type {unknown} */ (powers)
    ),
    queries,
    sends,
    brand,
    settlementAccount,
    upgrades,
    privateArgs,
    repayments,
  };
};

test('upgrades the retained contract before querying or sending', async t => {
  const ctx = setup();
  await settleOpCo(ctx.powers, config);
  t.deepEqual(ctx.upgrades, [
    { bundleID: 'b1-test', args: { ...ctx.privateArgs, withdrawalOnly: true } },
  ]);
  t.is(ctx.sends.length, 1);
});

test('repays advance principal before paying only the settlement remainder to OpCo', async t => {
  const ctx = setup({ principal: 299_739_207n });
  await settleOpCo(ctx.powers, config);
  t.deepEqual(ctx.repayments, [
    { poolBankPrincipal: 99_850n, fromSettlement: 299_639_357n },
  ]);
  t.deepEqual(ctx.sends, [
    {
      recipient: config.options.opcoAddress,
      amount: { brand: ctx.brand, value: 12_335_103_624n },
    },
  ]);
});

test('repayment failure prevents both remainder query and OpCo transfer', async t => {
  const ctx = setup({
    principal: 299_739_207n,
    repaymentError: Error('repayment failed'),
  });
  await t.throwsAsync(settleOpCo(ctx.powers, config), {
    message: 'repayment failed',
  });
  t.deepEqual(ctx.repayments, [
    { poolBankPrincipal: 99_850n, fromSettlement: 299_639_357n },
  ]);
  t.is(ctx.queries.length, 0);
  t.is(ctx.sends.length, 0);
});

test('settlement shortfall never sends the available cash to OpCo', async t => {
  const ctx = setup({ amount: '100', principal: 299_739_207n });
  await t.throwsAsync(settleOpCo(ctx.powers, config), {
    message: /insufficient settlement/,
  });
  t.is(ctx.queries.length, 0);
  t.is(ctx.sends.length, 0);
});

test('wind-down releases redemption only after repayment and the OpCo send', async t => {
  const ctx = setup({ principal: 299_739_207n });
  let released = false;
  const powers = /** @type {Parameters<typeof settleForWindDown>[0]} */ (
    /** @type {unknown} */ ({
      ...ctx.powers,
      produce: {
        fastUsdcSettlementComplete: {
          resolve(value) {
            t.true(value);
            t.deepEqual(ctx.repayments, [
              { poolBankPrincipal: 99_850n, fromSettlement: 299_639_357n },
            ]);
            t.is(ctx.sends.length, 1);
            released = true;
          },
        },
      },
    })
  );
  await settleForWindDown(powers, config);
  t.true(released);
});

test('wind-down propagates settlement failure through the redemption dependency', async t => {
  const failure = Error('send outcome unknown');
  const ctx = setup({ sendError: failure });
  let rejected;
  const powers = /** @type {Parameters<typeof settleForWindDown>[0]} */ (
    /** @type {unknown} */ ({
      ...ctx.powers,
      produce: {
        fastUsdcSettlementComplete: {
          resolve() {
            t.fail('must not enable redemptions');
          },
          reject(cause) {
            rejected = cause;
          },
        },
      },
    })
  );
  await t.throwsAsync(settleForWindDown(powers, config), { is: failure });
  t.is(rejected, failure);
  let redemptionFailure;
  const providerPowers =
    /** @type {Parameters<typeof provideWindDownLiquidityRedemption>[0]} */ (
      /** @type {unknown} */ ({
        consume: { fastUsdcSettlementComplete: Promise.reject(failure) },
        produce: {
          fastUsdcLiquidityRedemption: {
            reject(cause) {
              redemptionFailure = cause;
            },
          },
        },
      })
    );
  await t.throwsAsync(provideWindDownLiquidityRedemption(providerPowers), {
    is: failure,
  });
  t.is(redemptionFailure, failure);
  t.is(ctx.sends.length, 1);
});

test('combined builder embeds the list and preserves the promise-space authority split', async t => {
  const ref = harden({ bundleID: 'b1-contract' });
  const powers = /** @type {Parameters<typeof proposalBuilder>[0]} */ (
    /** @type {unknown} */ ({
      install: () => ref,
      publishRef: value => value,
    })
  );
  const refunds = [
    /** @type {const} */ ({
      address: 'agoric1holder',
      shares: '100',
      minimum: '100',
    }),
  ];
  const opcoAddress = 'agoric19uscwxdac6cf6z7d5e26e0jm0lgwstc47cpll8';
  const proposal = await windDownProposalBuilder(powers, refunds, opcoAddress);
  t.deepEqual(proposal.getManifestCall, [
    'getManifestForWindDown',
    {
      installKeys: { fastUsdc: ref },
      refunds,
      poolBankPrincipalUusdc: '99850',
      opcoAddress,
      opcoCapUusdc: '12335103624',
    },
  ]);
  const { manifest, options } = getManifestForWindDown(
    {},
    proposal.getManifestCall[1],
  );
  t.is(options.opcoAddress, opcoAddress);
  t.deepEqual(options.refunds, refunds);
  t.deepEqual(manifest.refundLiquidity, {
    consume: { fastUsdcLiquidityRedemption: true },
  });
  t.true(
    manifest.provideWindDownLiquidityRedemption.consume
      .fastUsdcSettlementComplete,
  );
  t.true(manifest.settleForWindDown.produce.fastUsdcSettlementComplete);
  t.falsy('bankManager' in manifest.settleForWindDown.consume);
});

test('upgrade failure prevents querying and sending', async t => {
  const ctx = setup({ upgradeError: Error('upgrade failed') });
  await t.throwsAsync(() => settleOpCo(ctx.powers, config), {
    message: 'upgrade failed',
  });
  t.is(ctx.queries.length, 0);
  t.is(ctx.sends.length, 0);
});

test('caps the OpCo payment at the governance-approved amount', async t => {
  const ctx = setup({ amount: '900719925474099312345' });
  await settleOpCo(ctx.powers, {
    options: { ...config.options, opcoCapUusdc: '12335103624' },
  });
  t.deepEqual(ctx.queries, [
    {
      '@type': '/cosmos.bank.v1beta1.QueryBalanceRequest',
      address: ctx.settlementAccount,
      denom: 'ibc/usdc',
    },
  ]);
  t.deepEqual(ctx.sends, [
    {
      recipient: 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h',
      amount: { brand: ctx.brand, value: 12_335_103_624n },
    },
  ]);
});

test('zero balance makes no transfer', async t => {
  const ctx = setup({ amount: '0' });
  await settleOpCo(ctx.powers, config);
  t.is(ctx.sends.length, 0);
});

for (const amount of ['-1', '1.5', '01', '']) {
  test(`rejects malformed balance ${JSON.stringify(amount)}`, async t => {
    const ctx = setup({ amount });
    await t.throwsAsync(() => settleOpCo(ctx.powers, config), {
      message: /Invalid settlement amount/,
    });
    t.is(ctx.sends.length, 0);
  });
}

test('rejects a response for another asset', async t => {
  const ctx = setup({ denom: 'ubld' });
  await t.throwsAsync(() => settleOpCo(ctx.powers, config), {
    message: /Unexpected settlement balance/,
  });
  t.is(ctx.sends.length, 0);
});

test('query failure prevents sending; send failure reaches governance evaluation', async t => {
  const query = setup({ queryError: Error('bank unavailable') });
  await t.throwsAsync(() => settleOpCo(query.powers, config), {
    message: 'bank unavailable',
  });
  t.is(query.sends.length, 0);
  const send = setup({ sendError: Error('insufficient funds') });
  await t.throwsAsync(() => settleOpCo(send.powers, config), {
    message: 'insufficient funds',
  });
  t.is(send.sends.length, 1);
});

test('builder pins the upgrade bundle and requests only its bootstrap powers', async t => {
  const installed = [];
  const ref = harden({ bundleID: 'b1-contract' });
  const powers = /** @type {Parameters<typeof proposalBuilder>[0]} */ (
    /** @type {unknown} */ ({
      install: path => {
        installed.push(path);
        return ref;
      },
      publishRef: value => value,
    })
  );
  t.deepEqual(await proposalBuilder(powers), {
    sourceSpec: './settle-opco.core.js',
    getManifestCall: [
      'getManifestForSettleOpCo',
      {
        installKeys: { fastUsdc: ref },
        poolBankPrincipalUusdc: '99850',
        opcoAddress: 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h',
        opcoCapUusdc: '12335103624',
      },
    ],
  });
  t.deepEqual(installed, [
    '@aglocal/fast-usdc-deploy/dist/fast-usdc.contract.bundle.js',
  ]);
  t.deepEqual(
    getManifestForSettleOpCo(undefined, {
      installKeys: { fastUsdc: ref },
      poolBankPrincipalUusdc: '99850',
      opcoAddress: 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h',
      opcoCapUusdc: '12335103624',
    }),
    {
      manifest: {
        settleOpCo: {
          consume: {
            fastUsdcKit: true,
            zoe: true,
            localchain: true,
          },
        },
      },
      options: {
        fastUsdcCode: ref,
        poolBankPrincipalUusdc: '99850',
        opcoAddress: 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h',
        opcoCapUusdc: '12335103624',
      },
    },
  );
});
