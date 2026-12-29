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
 * @param {boolean} [requireSettlement] Upgrade older pools even when minting is already disabled.
 */
const preparePSMs = async (
  {
    consume: {
      psmKit,
      zoe,
      economicCommitteeCreatorFacet,
      instancePrivateArgs,
    },
  },
  { options: { psmRef } },
  requireSettlement = false,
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
    if (
      oldLimit.value === 0n &&
      (!requireSettlement ||
        (await E(publicFacet).getPublicTopics()).settlement)
    ) {
      continue;
    }
    const privateArgs = await deeplyFulfilledObject(
      /** @type {Parameters<typeof start>[1]} */ (privateArgsMap.get(psm)),
    );
    const initialPoserInvitation = await E(
      economicCommitteeCreatorFacet,
    ).getPoserInvitation();
    // A vat upgrade must finish startup before making inter-vat calls.
    const settlementNode = await E(privateArgs.storageNode).makeChildNode(
      'settlement',
    );
    await E(psmAdminFacet).upgradeContract(
      psmRef.bundleID,
      harden({
        ...privateArgs,
        settlementNode,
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
  return targets;
};

/** @type {(powers: EconomyBootstrapPowers, config: Parameters<typeof preparePSMs>[1]) => Promise<void>} */
export const stopPSMMinting = async (powers, config) => {
  await preparePSMs(powers, config);
};

/**
 * @param {EconomyBootstrapPowers} powers
 * @param {{ options: { psmRef: { bundleID: string }, dcfAddress: string } }} config
 */
export const windDownPSMs = async (powers, config) => {
  const { dcfAddress } = config.options;
  const bank = await E(powers.consume.bankManager).getBankForAddress(
    dcfAddress,
  );
  const targets = await preparePSMs(powers, config, true);
  for (const { psmCreatorFacet, psm } of targets) {
    const publicFacet = E(powers.consume.zoe).getPublicFacet(psm);
    const { brand } = await E(publicFacet).getPoolBalance();
    const purse = E(bank).getPurse(brand);
    const destination = await E(purse).getDepositFacet();
    await E(psmCreatorFacet).settleAnchor(dcfAddress, destination);
    const balance = await E(publicFacet).getPoolBalance();
    balance.value === 0n || Fail`Anchor balance remains after settlement`;
  }
};

const upgradePowers = {
  psmKit: true,
  zoe: true,
  economicCommitteeCreatorFacet: true,
  instancePrivateArgs: true,
};

export const getManifestForStoppingPSMMinting = (_powers, { psmRef }) => ({
  manifest: { [stopPSMMinting.name]: { consume: upgradePowers } },
  options: { psmRef },
});

export const getManifestForPSMWindDown = (_powers, { psmRef, dcfAddress }) => ({
  manifest: {
    [windDownPSMs.name]: {
      consume: { ...upgradePowers, bankManager: true },
    },
  },
  options: { psmRef, dcfAddress },
});
