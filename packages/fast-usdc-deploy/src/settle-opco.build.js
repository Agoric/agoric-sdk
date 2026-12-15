/** @file Build the governance disposition of Fast USDC's settlement USDC. */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForSettleOpCo } from './settle-opco.core.js';

/**
 * @import {CoreEvalBuilder, DeployScriptFunction} from '@agoric/deploy-script-support/src/externalTypes.js';
 */

/**
 * @param {Pick<Parameters<CoreEvalBuilder>[0], 'install' | 'publishRef'>} powers
 * @satisfies {CoreEvalBuilder}
 */
export const proposalBuilder = async ({ install, publishRef }) =>
  harden({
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
          localchain: publishRef(install('@agoric/vats/src/vat-localchain.js')),
        },
      },
    ],
  });

/** @type {DeployScriptFunction} */
export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('eval-fast-usdc-settle-opco', proposalBuilder);
};
