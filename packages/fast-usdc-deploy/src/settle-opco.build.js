/**
 * @file Build the governance disposition of FastUSDC's settlement USDC.
 * @see {@link proposalBuilder}
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { assertBech32Address } from '@agoric/orchestration/src/utils/address.js';
import { parseArgs } from 'node:util';
import { getManifestForSettleOpCo } from './settle-opco.core.js';

/**
 * @import {CoreEvalBuilder, DeployScriptFunction} from '@agoric/deploy-script-support/src/externalTypes.js';
 */

/** Reimbursement address for the historical replacement payments. */
const DEFAULT_OPCO_ADDRESS = 'agoric1sqpfvrx609q2kr236zfngde48dx8zmyl35ph5w';

/**
 * @param {Pick<Parameters<CoreEvalBuilder>[0], 'install' | 'publishRef'>} powers
 * @param {string} [poolBankPrincipalUusdc] Returned LP principal to sweep.
 * @param {string} [opcoAddress] Recipient of the capped settlement payment.
 * @satisfies {CoreEvalBuilder}
 */
export const proposalBuilder = async (
  { install, publishRef },
  poolBankPrincipalUusdc = '99850',
  opcoAddress = DEFAULT_OPCO_ADDRESS,
) => {
  assertBech32Address(opcoAddress);
  assert(opcoAddress.startsWith('agoric1'), 'expected an Agoric OpCo address');
  return harden({
    sourceSpec: './settle-opco.core.js',
    /** @type {[string, Parameters<typeof getManifestForSettleOpCo>[1]]} */
    getManifestCall: [
      getManifestForSettleOpCo.name,
      {
        installKeys: {
          fastUsdc: publishRef(
            install(
              '@aglocal/fast-usdc-deploy/dist/fast-usdc.contract.bundle.js',
            ),
          ),
        },
        poolBankPrincipalUusdc,
        opcoAddress,
        opcoCapUusdc: '12335103624',
      },
    ],
  });
};

/**
 * Generate the settlement proposal with the specified pool bank principal.
 * @type {DeployScriptFunction}
 */
export default async (homeP, endowments) => {
  const { values } = parseArgs({
    args: endowments.scriptArgs,
    options: {
      'pool-bank-principal-uusdc': { type: 'string' },
      'opco-address': { type: 'string' },
    },
  });
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('eval-fast-usdc-settle-opco', powers =>
    proposalBuilder(
      powers,
      values['pool-bank-principal-uusdc'],
      values['opco-address'],
    ),
  );
};
