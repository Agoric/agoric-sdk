/**
 * @file Build governance artifacts for a supplied FastLP refund list or saved-batch retry.
 * @see {@link refundProposalBuilder}
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { getManifestForRefundLiquidity } from './refund-liquidity.core.js';

/**
 * @import {RefundTerms} from './refund-liquidity.core.js';
 * @import {CoreEvalBuilder} from '@agoric/deploy-script-support/src/externalTypes.js';
 * @import {DeployScriptFunction} from '@agoric/deploy-script-support/src/externalTypes.js';
 */

/**
 * Describe a core-eval that redeems the supplied holder list, or retries the
 * saved batch when `retry` is true. The list is embedded in proposal options;
 * the core-eval performs runtime preflight before withdrawing any shares.
 *
 * @param {unknown} _utils
 * @param {{ refunds?: RefundTerms[]; retry?: boolean }} options
 * @satisfies {CoreEvalBuilder}
 */
export const refundProposalBuilder = async (_utils, options) =>
  harden({
    sourceSpec: './refund-liquidity.core.js',
    getManifestCall: [getManifestForRefundLiquidity.name, { options }],
  });

/**
 * Generate local refund proposal artifacts from `--refunds <file>` or `--retry`.
 * The JSON file is an array of addresses, FastLP share amounts, and minimum
 * USDC payouts in integer micro-units. Artifact generation sends no chain
 * transactions and does not establish that the proposal is executable yet.
 * @type {DeployScriptFunction}
 */
export default async (homeP, endowments) => {
  await null;
  const { values } = parseArgs({
    args: endowments.scriptArgs,
    options: { refunds: { type: 'string' }, retry: { type: 'boolean' } },
  });
  if (!!values.refunds === !!values.retry) {
    throw Error('Use --refunds <approved-refunds.json> or --retry');
  }
  const options = values.retry
    ? { retry: true }
    : {
        refunds: JSON.parse(
          await readFile(
            values.refunds || assert.fail('missing refund file'),
            'utf8',
          ),
        ),
      };
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('eval-fast-usdc-refund-liquidity', utils =>
    refundProposalBuilder(utils, options),
  );
};
