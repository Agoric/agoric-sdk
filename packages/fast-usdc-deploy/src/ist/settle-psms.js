import { E } from '@endo/far';
import { Fail } from '@endo/errors';
import { deeplyFulfilledObject } from '@agoric/internal';
import { keyEQ } from '@agoric/store';

/**
 * @import {Amount} from '@agoric/ertp';
 * @import {BootstrapPowers, PromiseSpaceOf} from '@agoric/vats/src/core/types.js';
 * @import {Instance, AdminFacet} from '@agoric/zoe';
 * @import {Brand} from '@agoric/ertp';
 * @import {MapStore} from '@agoric/store';
 * @import {CommitteeElectorateCreatorFacet} from '@agoric/governance/src/committee.js';
 * @typedef {object} PSMKit
 * @property {string} label
 * @property {Instance<typeof start>} psm
 * @property {AdminFacet} psmAdminFacet
 * @property {ReturnType<Awaited<ReturnType<typeof start>>['creatorFacet']['getLimitedCreatorFacet']>} psmCreatorFacet
 * @typedef {BootstrapPowers & PromiseSpaceOf<{ psmKit: MapStore<Brand, PSMKit>, economicCommitteeCreatorFacet: CommitteeElectorateCreatorFacet }>} EconomyBootstrapPowers
 * @import {start} from './psm.js';
 */

const anchors = [
  'DAI_axl',
  'DAI_grv',
  'USDC',
  'USDC_axl',
  'USDC_grv',
  'USDT',
  'USDT_axl',
  'USDT_grv',
];

/**
 * @param {EconomyBootstrapPowers} powers
 * @param {{ options: { psmRef: { bundleID: string } } }} config
 */
export const stopPSMMinting = async (
  {
    consume: {
      psmKit,
      zoe,
      economicCommitteeCreatorFacet,
      instancePrivateArgs,
    },
  },
  { options: { psmRef } },
) => {
  const [kitMap, privateArgsMap] = await Promise.all([
    psmKit,
    instancePrivateArgs,
  ]);
  const kits = Array.from(kitMap.values());
  const targets = anchors.map(anchor => {
    const label = `psm-IST-${anchor}`;
    const matches = kits.filter(kit => kit.label === label);
    matches.length === 1 || Fail`Expected one PSM for ${label}`;
    return matches[0];
  });

  for (const { psm, psmAdminFacet, label } of targets) {
    const publicFacet = E(zoe).getPublicFacet(psm);
    const { MintLimit, GiveMintedFee, WantMintedFee } =
      await E(publicFacet).getGovernedParams();
    const oldLimit = /** @type {Amount<'nat'>} */ (MintLimit.value);
    if (oldLimit.value === 0n) continue;
    const privateArgs = await deeplyFulfilledObject(
      /** @type {Parameters<typeof start>[1]} */ (privateArgsMap.get(psm)),
    );
    const initialPoserInvitation = await E(
      economicCommitteeCreatorFacet,
    ).getPoserInvitation();
    await E(psmAdminFacet).upgradeContract(
      psmRef.bundleID,
      harden({
        ...privateArgs,
        initialPoserInvitation,
        windDownFees: {
          GiveMintedFee: GiveMintedFee.value,
          WantMintedFee: WantMintedFee.value,
        },
      }),
    );
    const after = await E(publicFacet).getGovernedParams();
    keyEQ(
      after.MintLimit.value,
      harden({ brand: oldLimit.brand, value: 0n }),
    ) || Fail`Failed to zero the mint limit for ${label}`;
  }
};

export const getManifestForStoppingPSMMinting = (_powers, { psmRef }) => ({
  manifest: {
    [stopPSMMinting.name]: {
      consume: {
        psmKit: true,
        zoe: true,
        economicCommitteeCreatorFacet: true,
        instancePrivateArgs: true,
      },
    },
  },
  options: { psmRef },
});
