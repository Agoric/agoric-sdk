/** @file Verify withdrawal-only proposal wiring and preservation of upgrade arguments. */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';
import { Far } from '@endo/far';
import {
  makeFastUsdcWithdrawalOnly,
  getManifestForWithdrawalOnly,
} from '../src/withdrawal-only.core.js';
import { withdrawalOnlyProposalBuilder } from '../src/fast-usdc-withdrawal-only.build.js';

test('upgrade selects withdrawal-only mode and retains private arguments and refund recovery', async t => {
  let upgraded;
  let saved;
  const recovery = Far('Existing refund recovery');
  const fixture = {
    consume: {
      fastUsdcKit: harden({
        privateArgs: { existing: 'retain' },
        liquidityRefunds: recovery,
        adminFacet: Far('Admin', {
          upgradeContract(bundleID, privateArgs) {
            upgraded = { bundleID, privateArgs };
          },
        }),
        creatorFacet: Far('Creator', {
          isWithdrawalOnly: () => upgraded.privateArgs.withdrawalOnly,
        }),
      }),
    },
    produce: {
      fastUsdcKit: {
        reset: () => undefined,
        resolve: kit => {
          saved = kit;
        },
      },
    },
  };
  await makeFastUsdcWithdrawalOnly(
    /** @type {Parameters<typeof makeFastUsdcWithdrawalOnly>[0]} */ (
      /** @type {unknown} */ (fixture)
    ),
    { options: { fastUsdcCode: { bundleID: 'b1-code' } } },
  );
  t.deepEqual(upgraded, {
    bundleID: 'b1-code',
    privateArgs: { existing: 'retain', withdrawalOnly: true },
  });
  t.is(saved.liquidityRefunds, recovery);
  t.deepEqual(saved.privateArgs, upgraded.privateArgs);
});

test('withdrawal-only builder installs contract code and limits core-eval authority', async t => {
  const descriptor = await withdrawalOnlyProposalBuilder({
    install: async source => {
      t.is(
        source,
        '@aglocal/fast-usdc-deploy/dist/fast-usdc.contract.bundle.js',
      );
      return { bundleID: 'b1-code' };
    },
    publishRef: async ref => ref,
  });
  t.is(descriptor.sourceSpec, './withdrawal-only.core.js');
  t.deepEqual(await descriptor.getManifestCall[1].installKeys.fastUsdc, {
    bundleID: 'b1-code',
  });
  const { manifest, options } = getManifestForWithdrawalOnly(
    {},
    { installKeys: { fastUsdc: { bundleID: 'b1-code' } } },
  );
  t.deepEqual(manifest, {
    makeFastUsdcWithdrawalOnly: {
      consume: { fastUsdcKit: true },
      produce: { fastUsdcKit: true },
    },
  });
  t.deepEqual(options, { fastUsdcCode: { bundleID: 'b1-code' } });
});
