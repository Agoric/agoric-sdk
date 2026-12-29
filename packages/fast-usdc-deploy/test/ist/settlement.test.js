import { test } from '@agoric/swingset-vat/tools/prepare-test-env-ava.js';
import { fileURLToPath } from 'node:url';
import { buildVatController } from '@agoric/swingset-vat';

const source = spec => ({
  sourceSpec: fileURLToPath(import.meta.resolve(spec)),
});

test('stop IST minting and preserve funded redemptions', async t => {
  const c = await buildVatController({
    includeDevDependencies: true,
    defaultManagerType: 'local',
    bootstrap: 'bootstrap',
    vats: {
      bootstrap: source('./bootstrap.js'),

      zoe: source('@agoric/vats/src/vat-zoe.js'),
    },
    bundles: {
      zcf: source('@agoric/zoe/src/contractFacet/vatRoot.js'),
      committee: source('@agoric/governance/src/committee.js'),

      psm: source('../../src/ist/psm.js'),
    },
  });
  t.teardown(() => c.shutdown());
  c.pinVatRoot('bootstrap');
  await c.run();
  const run = async (method, args = []) => {
    const result = c.queueToVatRoot('bootstrap', method, args);
    await c.run();
    t.is(
      c.kpStatus(result),
      'fulfilled',
      JSON.stringify(c.kpResolution(result)),
    );
  };
  await run('exerciseSwaps');
  await run('checkLimits');
});
