/**
 * @file Build governance artifacts for the FastUSDC withdrawal-only upgrade.
 * @see {@link withdrawalOnlyProposalBuilder}
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForWithdrawalOnly } from './withdrawal-only.core.js';

/**
 * @import {CoreEvalBuilder, DeployScriptFunction} from '@agoric/deploy-script-support/src/externalTypes.js';
 */

/**
 * Install the built FastUSDC contract bundle and describe its withdrawal-only
 * upgrade core-eval. The deployment helper writes the resulting artifacts;
 * this builder does not submit governance or upgrade a running contract.
 * @type {CoreEvalBuilder}
 */
export const withdrawalOnlyProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: './withdrawal-only.core.js',
    getManifestCall: [
      getManifestForWithdrawalOnly.name,
      {
        installKeys: {
          fastUsdc: publishRef(
            install(
              '@aglocal/fast-usdc-deploy/dist/fast-usdc.contract.bundle.js',
            ),
          ),
        },
      },
    ],
  });

/**
 * Generate the withdrawal-only core-eval script, permit, plan, and bundles with
 * `agoric run`. Build the contract bundle before invoking this entry point.
 * @type {DeployScriptFunction}
 */
export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval(
    'eval-fast-usdc-withdrawal-only',
    withdrawalOnlyProposalBuilder,
  );
};
