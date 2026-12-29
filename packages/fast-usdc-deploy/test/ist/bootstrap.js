import { AmountMath } from '@agoric/ertp';
import { makeRatio } from '@agoric/ertp/src/ratio.js';
import { CONTRACT_ELECTORATE, ParamTypes } from '@agoric/governance';
import { makeFakeStorageKit } from '@agoric/internal/src/storage-test-utils.js';
import { makeFakeBoard } from '@agoric/vats/tools/board-utils.js';
import { E, Far } from '@endo/far';
import { testWindDown } from './wind-down.js';

export const buildRootObject = () => {
  const marshaller = makeFakeBoard().getPublishingMarshaller();
  const storageKit = makeFakeStorageKit('psmUpgradeTest');
  let fixture;
  let checkLimits;

  return Far('bootstrap', {
    async bootstrap(vats, devices) {
      const vatAdmin = await E(vats.vatAdmin).createVatAdminService(
        devices.vatAdmin,
      );
      const { zoeService: zoe, feeMintAccess } = await E(vats.zoe).buildZoe(
        vatAdmin,
        undefined,
        'zcf',
      );
      const bundleID = await E(vatAdmin).getBundleIDByName('psm');
      const installation = await E(zoe).installBundleID(bundleID);
      const committeeInstall = await E(zoe).installBundleID(
        await E(vatAdmin).getBundleIDByName('committee'),
      );
      const { creatorFacet: committee } = await E(zoe).startInstance(
        committeeInstall,
        {},
        {
          committeeName: 'Test committee',
          committeeSize: 1,
        },
        {
          storageNode: storageKit.rootNode.makeChildNode('committee'),
          marshaller,
        },
      );
      const poser = await E(committee).getPoserInvitation();
      const electorate = await E(E(zoe).getInvitationIssuer()).getAmountOf(
        poser,
      );
      const brand = await E(E(zoe).getFeeIssuer()).getBrand();
      const make = n => AmountMath.make(brand, n);
      const fee = { type: ParamTypes.RATIO, value: makeRatio(0n, brand, 1n) };
      const psmTerms = {
        electionManager: Far('test election manager'),
        governedParams: {
          [CONTRACT_ELECTORATE]: {
            type: ParamTypes.INVITATION,
            value: electorate,
          },
          WantMintedFee: fee,
          GiveMintedFee: fee,
          MintLimit: { type: ParamTypes.AMOUNT, value: make(1_000_000n) },
        },
      };
      fixture = {
        zoe,
        committee,
        bundleID,
        installation,
        minted: { brand, make },
        psmTerms,
        feeMintAccess,
        marshaller,
        storageKit,
        vatAdmin,
      };
    },
    async exerciseSwaps() {
      checkLimits = await testWindDown(fixture);
    },
    checkLimits: () => checkLimits(),
  });
};
