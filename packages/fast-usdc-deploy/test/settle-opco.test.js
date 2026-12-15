import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';
import { makeIssuerKit } from '@agoric/ertp';
import { Far } from '@endo/far';
import { heapVowTools } from '@agoric/vow';
import { proposalBuilder } from '../src/settle-opco.build.js';
import {
  getManifestForSettleOpCo,
  OPCO_ADDRESS,
  settleOpCo,
} from '../src/settle-opco.core.js';

const config = harden(
  /** @type {const} */ ({
    options: {
      fastUsdcCode: { bundleID: 'b1-test' },
      localchainCode: { bundleID: 'b1-localchain' },
    },
  }),
);

/** @param {{amount?: string, denom?: string, queryError?: Error, sendError?: Error, upgradeError?: Error, localchainUpgradeError?: Error}} [options] */
const setup = (options = {}) => {
  const {
    amount = '12634742981',
    denom = 'ibc/usdc',
    queryError,
    sendError,
    upgradeError,
    localchainUpgradeError,
  } = options;
  const { brand } = makeIssuerKit('USDC');
  const queries = [];
  const sends = [];
  const upgrades = [];
  const vatUpgrades = [];
  const privateArgs = harden({ retained: true });
  const instance = Far('instance');
  const settlementAccount = 'agoric1settlement';
  const powers = harden({
    consume: {
      vatAdminSvc: Far('vat admin', {
        getBundleCap: id => {
          assert.equal(id, 'b1-localchain');
          return Far('bundle cap');
        },
      }),
      vatStore: Far('vat store', {
        get: name => {
          assert.equal(name, 'localchain');
          return harden({
            adminNode: Far('localchain admin', {
              upgrade: (cap, opts) => {
                vatUpgrades.push({ cap, opts });
                if (localchainUpgradeError) throw localchainUpgradeError;
                return harden({ incarnationNumber: 2 });
              },
            }),
          });
        },
      }),
      fastUsdcKit: Promise.resolve(
        harden({
          instance,
          privateArgs,
          adminFacet: Far('admin', {
            upgradeContract: (bundleID, args) => {
              assert.equal(
                vatUpgrades.length,
                1,
                'localchain upgrade must complete first',
              );
              upgrades.push({ bundleID, args });
              if (upgradeError) throw upgradeError;
              return harden({ incarnationNumber: 2 });
            },
          }),
          publicFacet: Far('public', {
            getStaticInfo: () => harden({ addresses: { settlementAccount } }),
          }),
          creatorFacet: Far('creator', {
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
            harden({ balance: { denom, amount } }),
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
    vatUpgrades,
    sends,
    brand,
    settlementAccount,
    upgrades,
    privateArgs,
  };
};

test('upgrades the retained contract before querying or sending', async t => {
  const ctx = setup();
  await settleOpCo(ctx.powers, config);
  t.deepEqual(ctx.upgrades, [{ bundleID: 'b1-test', args: ctx.privateArgs }]);
  t.is(ctx.sends.length, 1);
});

test('localchain upgrade failure prevents contract upgrade and transfer', async t => {
  const ctx = setup({
    localchainUpgradeError: Error('localchain upgrade failed'),
  });
  await t.throwsAsync(() => settleOpCo(ctx.powers, config), {
    message: 'localchain upgrade failed',
  });
  t.is(ctx.upgrades.length, 0);
  t.is(ctx.queries.length, 0);
  t.is(ctx.sends.length, 0);
});

test('upgrade failure prevents querying and sending', async t => {
  const ctx = setup({ upgradeError: Error('upgrade failed') });
  await t.throwsAsync(() => settleOpCo(ctx.powers, config), {
    message: 'upgrade failed',
  });
  t.is(ctx.queries.length, 0);
  t.is(ctx.sends.length, 0);
});

test('sends the entire execution-time balance to the fixed OpCo address', async t => {
  const ctx = setup({ amount: '900719925474099312345' });
  await settleOpCo(ctx.powers, config);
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
      amount: { brand: ctx.brand, value: 900719925474099312345n },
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
  t.is(OPCO_ADDRESS, 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h');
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
      { installKeys: { fastUsdc: ref, localchain: ref } },
    ],
  });
  t.deepEqual(installed, [
    '@aglocal/fast-usdc-deploy/dist/fast-usdc.contract.bundle.js',
    '@agoric/vats/src/vat-localchain.js',
  ]);
  t.deepEqual(
    getManifestForSettleOpCo(undefined, {
      installKeys: { fastUsdc: ref, localchain: ref },
    }),
    {
      manifest: {
        settleOpCo: {
          consume: {
            fastUsdcKit: true,
            zoe: true,
            localchain: true,
            vatAdminSvc: true,
            vatStore: true,
          },
        },
      },
      options: { fastUsdcCode: ref, localchainCode: ref },
    },
  );
});
