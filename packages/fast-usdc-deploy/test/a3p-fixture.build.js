/**
 * @file Derive a3p funding and refunds from the authored accounting fixture.
 * @see {@link buildFixture}
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { build } from 'esbuild';
import { copyFile, writeFile } from 'node:fs/promises';
/* eslint-disable import/no-relative-packages -- The SDK builder reads source files from the standalone a3p proposal. */
import { RefundsShape } from '../../../a3p-integration/proposals/h:fast-usdc-wind-up/accounting-files.js';
import { fixture } from '../../../a3p-integration/proposals/h:fast-usdc-wind-up/fixture.js';
/* eslint-enable import/no-relative-packages */
import { toExternalConfig } from '../src/utils/config-marshal.js';
import { getManifestForSeed } from './a3p-seed.core.js';

/**
 * @import {DeployScriptFunction} from '@agoric/deploy-script-support/src/externalTypes.js';
 */

/**
 * Build setup and production refund inputs from fixture.js. Setup artifacts
 * include exact funding coins; wind-down artifacts include the derived refunds.
 * Minimums use the production rule: floor(shares × shareWorth) minus one
 * micro-USDC per holder. ShareWorth includes the pool's virtual one-unit seed.
 * @type {DeployScriptFunction}
 */
const buildFixture = async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  const prefix = 'eval-fast-usdc-seed';
  const seedFixture = {
    borrower: fixture.borrower,
    principal: String(fixture.principal),
    anchorSeed: String(fixture.anchorSeed),
    poolIncome: String(fixture.poolIncome),
    holders: fixture.holders.map(({ address, shares }) => ({
      address,
      shares: String(shares),
    })),
  };
  const bundlePath = new URL(
    '../dist/a3p-seed.contract.bundle.js',
    import.meta.url,
  ).pathname;
  await build({
    entryPoints: [new URL('./a3p-seed.contract.js', import.meta.url).pathname],
    outfile: bundlePath,
    bundle: true,
    platform: 'neutral',
    mainFields: ['main'],
  });
  await writeCoreEval(prefix, async ({ install, publishRef }) =>
    harden({
      sourceSpec: './a3p-seed.core.js',
      getManifestCall: [
        getManifestForSeed.name,
        { fixture: seedFixture, seedRef: publishRef(install(bundlePath)) },
      ],
    }),
  );
  const funding = {
    settlement: `${fixture.settlement}${fixture.usdcDenom},123ubld`,
    pool: `${fixture.poolBank}${fixture.usdcDenom}`,
    holders: fixture.holders.map((holder, index) => ({
      address: holder.address,
      coins: `${holder.shares + (index === 0 ? fixture.poolIncome + fixture.anchorSeed : 0n)}${fixture.usdcDenom}`,
    })),
  };
  await writeFile(
    `${prefix}-funding.json`,
    `${JSON.stringify(funding, null, 2)}\n`,
  );
  await copyFile(
    new URL('./a3p-completion-paths.js', import.meta.url),
    `${prefix}-completion-paths.mjs`,
  );
  await copyFile(
    new URL('../src/utils/config-marshal.js', import.meta.url),
    `${prefix}-config-marshal.mjs`,
  );
  const supply = fixture.holders.reduce(
    (sum, holder) => sum + holder.shares,
    0n,
  );
  const numerator = supply + fixture.poolIncome + 1n;
  const refunds = harden(
    fixture.holders.map(({ address, shares }) => ({
      address,
      shares,
      minimum:
        (shares * numerator) / (supply + 1n) - BigInt(fixture.holders.length),
    })),
  );
  const legible = toExternalConfig(
    refunds,
    harden({ __proto__: null }),
    RefundsShape,
  );
  const input = refunds.map(({ address, shares, minimum }) => ({
    address,
    shares: String(shares),
    minimum: String(minimum),
  }));
  await writeFile(`${prefix}-refund-input.json`, JSON.stringify(input));
  await writeFile(
    `${prefix}-refunds.json`,
    `${JSON.stringify(legible, null, 2)}\n`,
  );
};
export default buildFixture;
