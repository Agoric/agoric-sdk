/**
 * @file Derive a3p funding and refunds from the authored accounting fixture.
 * @see {@link buildFixture}
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { build } from 'esbuild';
import { copyFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
/* eslint-disable import/no-relative-packages -- The SDK builder reads source files from the standalone a3p proposal. */
import { RefundsShape } from '../../../a3p-integration/proposals/h:fast-usdc-wind-up/accounting-files.js';
import { fixture } from '../../../a3p-integration/proposals/h:fast-usdc-wind-up/fixture.js';
/* eslint-enable import/no-relative-packages */
import { toExternalConfig } from '../src/utils/config-marshal.js';
import { windDownProposalBuilder } from '../src/wind-down.build.js';
import { getManifestForSeed } from './a3p-seed.core.js';
import { getManifestForTestWindDown } from './a3p-wind-down.core.js';

/**
 * @import {DeployScriptFunction} from '@agoric/deploy-script-support/src/externalTypes.js';
 */

/**
 * Build --stage seed or --stage wind-down from fixture.js. Setup artifacts
 * include exact funding coins; wind-down artifacts include the derived refunds.
 * Minimums use the production rule: floor(shares × shareWorth) minus one
 * micro-USDC per holder. ShareWorth includes the pool's virtual one-unit seed.
 * The test manifest records completion after the production refunds return.
 * @type {DeployScriptFunction}
 */
const buildFixture = async (homeP, endowments) => {
  const {
    values: { stage },
  } = parseArgs({
    args: endowments.scriptArgs,
    options: { stage: { type: 'string' } },
  });
  assert(
    stage === 'seed' || stage === 'wind-down',
    'Use --stage seed|wind-down',
  );
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  const prefix = `eval-fast-usdc-${stage}`;
  if (stage === 'seed') {
    const seedFixture = {
      borrower: fixture.borrower,
      principal: String(fixture.principal),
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
      entryPoints: [
        new URL('./a3p-seed.contract.js', import.meta.url).pathname,
      ],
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
        coins: `${holder.shares + (index === 0 ? fixture.poolIncome : 0n)}${fixture.usdcDenom}`,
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
    return;
  }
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
  await writeCoreEval(prefix, async powers => {
    const proposal = await windDownProposalBuilder(
      powers,
      refunds.map(({ address, shares, minimum }) => ({
        address,
        shares: `${shares}`,
        minimum: `${minimum}`,
      })),
    );
    const [, config] = proposal.getManifestCall;
    assert.equal(config.poolBankPrincipalUusdc, String(fixture.poolBank));
    assert.equal(config.opcoCapUusdc, String(fixture.opcoCap));
    return harden({
      ...proposal,
      sourceSpec: './a3p-wind-down.core.js',
      getManifestCall: [getManifestForTestWindDown.name, config],
    });
  });
  await writeFile(
    `${prefix}-refunds.json`,
    `${JSON.stringify(legible, null, 2)}\n`,
  );
};
export default buildFixture;
