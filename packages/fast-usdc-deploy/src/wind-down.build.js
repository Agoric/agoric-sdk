/**
 * @file Build one governance proposal for settlement disposition and LP refunds.
 * @see {@link windDownProposalBuilder}
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { proposalBuilder } from './settle-opco.build.js';
import { getManifestForWindDown } from './wind-down.core.js';

/**
 * @import {CoreEvalBuilder, DeployScriptFunction} from '@agoric/deploy-script-support/src/externalTypes.js';
 * @import {RefundTerms} from './refund-liquidity.core.js';
 */

/**
 * Pin the FastUSDC upgrade bundle, repayment and payout amounts, and approved
 * holder list in one evaluation that repays principal, pays OpCo and refunds LPs.
 *
 * @param {Parameters<typeof proposalBuilder>[0]} powers
 * @param {RefundTerms[]} refunds
 * @param {string} [opcoAddress] Recipient of the capped settlement payment.
 * @satisfies {CoreEvalBuilder}
 */
export const windDownProposalBuilder = async (powers, refunds, opcoAddress) => {
  assert(refunds.length > 0, 'refund list must not be empty');
  const proposal = await proposalBuilder(powers, undefined, opcoAddress);
  const [, settlement] = proposal.getManifestCall;
  return harden({
    sourceSpec: './wind-down.core.js',
    getManifestCall: [getManifestForWindDown.name, { ...settlement, refunds }],
  });
};

/**
 * Generate the combined governance artifacts from --refunds <file>. Building
 * reads the holder list and creates local files; it submits no chain actions.
 * @type {DeployScriptFunction}
 */
export default async (homeP, endowments) => {
  await null;
  const { values } = parseArgs({
    args: endowments.scriptArgs,
    options: {
      refunds: { type: 'string' },
      'opco-address': { type: 'string' },
    },
  });
  assert(values.refunds, 'Use --refunds <approved-refunds.json>');
  const refunds = JSON.parse(await readFile(values.refunds, 'utf8'));
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('eval-fast-usdc-wind-down', powers =>
    windDownProposalBuilder(powers, refunds, values['opco-address']),
  );
};
