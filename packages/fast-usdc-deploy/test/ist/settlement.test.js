import { test } from '@agoric/swingset-vat/tools/prepare-test-env-ava.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCoreEvalProposal } from 'agoric/src/proposals.js';
import { buildVatController } from '@agoric/swingset-vat';

const source = spec => ({
  sourceSpec: fileURLToPath(import.meta.resolve(spec)),
});

test('combined proposal settles eight IST pools before DCF provisions a smart wallet', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'fast-usdc-and-ist-'));
  t.teardown(() => rm(cwd, { recursive: true, force: true }));
  const address = 'agoric1qurswpc8qurswpc8qurswpc8qurswpc8pw99sh';
  const refunds = join(cwd, 'refunds.json');
  await writeFile(
    refunds,
    JSON.stringify([{ address, shares: '100', minimum: '100' }]),
  );
  const { bundles, evals } = await buildCoreEvalProposal({
    builderPath: source('../../src/fast-usdc-and-ist.build.js').sourceSpec,
    args: ['--refunds', refunds, '--dcf-address', address],
    cwd,
    cacheDir: cwd,
    mode: 'in-process-only',
  });
  const content = JSON.parse(
    await readFile(join(cwd, 'fast-usdc-and-ist.json'), 'utf8'),
  );
  t.is(content['@type'], '/agoric.swingset.CoreEvalProposal');
  t.deepEqual(content.evals, evals);
  t.is(evals.length, 2);
  const istPowers = JSON.parse(evals[1].json_permits).consume;
  t.truthy(istPowers.psmKit);
  t.truthy(istPowers.bankManager);
  t.falsy(istPowers.namesByAddress);
  t.falsy(JSON.parse(evals[0].json_permits).consume.psmKit);

  const c = await buildVatController({
    includeDevDependencies: true,
    defaultManagerType: 'local',
    bootstrap: 'bootstrap',
    vats: {
      bootstrap: source('./bootstrap.js'),
      bank: source('@agoric/vats/src/vat-bank.js'),
      zoe: source('@agoric/vats/src/vat-zoe.js'),
    },
    bundles: {
      zcf: source('@agoric/zoe/src/contractFacet/vatRoot.js'),
      committee: source('@agoric/governance/src/committee.js'),
      walletFactory: source('@agoric/smart-wallet/src/walletFactory.js'),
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
  for (const bundle of bundles) await c.validateAndInstallBundle(bundle);
  await run('exerciseSettlement', [[evals[1]], address]);
});
