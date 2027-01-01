import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { makeHelpers } from '@agoric/deploy-script-support';
import { assertBech32Address } from '@agoric/orchestration/src/utils/address.js';
import { windDownProposalBuilder } from './wind-down.build.js';

/**
 * @import {DeployScriptFunction, CoreEvalBuilder} from '@agoric/deploy-script-support/src/externalTypes.js';
 * @import {CoreEvalMaterialRecord} from '@agoric/deploy-script-support/src/writeCoreEvalParts.js';
 */

/** @type {CoreEvalBuilder} */
const istProposalBuilder = async ({ install, publishRef }, dcfAddress) =>
  harden({
    sourceSpec: './ist/settle-psms.js',
    getManifestCall: [
      'getManifestForPSMWindDown',
      {
        psmRef: publishRef(install('./ist/psm.js')),
        dcfAddress,
      },
    ],
  });

/** @type {DeployScriptFunction} */
export default async (homeP, endowments) => {
  const { values } = parseArgs({
    args: endowments.scriptArgs,
    options: {
      refunds: { type: 'string' },
      'opco-address': { type: 'string' },
      'dcf-address': { type: 'string' },
      'proposal-file': { type: 'string', default: 'fast-usdc-and-ist.json' },
    },
  });
  const dcfAddress = values['dcf-address'];
  assert(dcfAddress, 'Use --dcf-address <DCF Agoric address>');
  assertBech32Address(dcfAddress);
  assert(dcfAddress.startsWith('agoric1'), 'expected an Agoric DCF address');
  assert(values.refunds, 'Use --refunds <approved-refunds.json>');
  const refundText = await readFile(values.refunds, 'utf8');
  const refunds = JSON.parse(refundText);
  /** @type {CoreEvalMaterialRecord['eval'][]} */
  const evals = [];
  const { writeCoreEval } = await makeHelpers(homeP, {
    ...endowments,
    async onWriteCoreEval(record) {
      evals.push(record.eval);
      await endowments.onWriteCoreEval?.(record);
    },
  });
  await writeCoreEval('eval-fast-usdc-wind-down', powers =>
    windDownProposalBuilder(powers, refunds, values['opco-address']),
  );
  await writeCoreEval('eval-ist-wind-down', powers =>
    istProposalBuilder(powers, dcfAddress),
  );
  const content = {
    '@type': '/agoric.swingset.CoreEvalProposal',
    title: 'Wind down Fast USDC and IST stability modules',
    description:
      'Settle Fast USDC advances, reimburse Agoric OpCo and redeem the listed FastLP positions. Close the eight IST stability modules and send their remaining stablecoins to DCF.',
    evals,
  };
  await (endowments.writeFile || writeFile)(
    values['proposal-file'],
    `${JSON.stringify(content, null, 2)}\n`,
  );
};
