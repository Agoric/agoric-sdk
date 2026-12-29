import { AmountMath, makeIssuerKit } from '@agoric/ertp';
import { makeRatio } from '@agoric/ertp/src/ratio.js';
import { mustMatch } from '@agoric/store';
import { E, Far } from '@endo/far';
import { stopPSMMinting } from '../../src/ist/settle-psms.js';

export const testWindDown = async ({
  zoe,
  committee,
  storageKit,
  marshaller,
  installation,
  bundleID,
  psmTerms,
  feeMintAccess,
  minted,
}) => {
  const anchors = [
    'USDC',
    'USDT',
    'DAI_axl',
    'USDC_axl',
    'USDT_axl',
    'DAI_grv',
    'USDC_grv',
    'USDT_grv',
  ];
  const psmKit = new Map();
  const instancePrivateArgs = new Map();
  const scope = storageKit.rootNode.makeChildNode('IST');
  const fee = makeRatio(1n, minted.brand, 100n);

  let funded;
  for (const name of anchors) {
    const anchor = makeIssuerKit(name);
    const privateArgs = harden({
      feeMintAccess,
      initialPoserInvitation: await E(committee).getPoserInvitation(),
      storageNode: scope.makeChildNode(name),
      marshaller,
    });
    const kit = await E(zoe).startInstance(
      installation,
      { Anchor: anchor.issuer },
      {
        ...psmTerms,
        anchorBrand: anchor.brand,
        anchorPerMinted: makeRatio(1n, anchor.brand, 1n, minted.brand),
      },
      privateArgs,
    );
    psmKit.set(anchor.brand, {
      label: `psm-IST-${name}`,
      psm: kit.instance,
      psmAdminFacet: kit.adminFacet,
      psmCreatorFacet: await E(kit.creatorFacet).getLimitedCreatorFacet(),
    });
    instancePrivateArgs.set(kit.instance, privateArgs);
    if (name === 'USDC') {
      // Change the fees after startup so a reset to the original terms is observable.
      const manager = E(E(kit.creatorFacet).getParamMgrRetriever()).get();
      await E(manager).updateParams({ GiveMintedFee: fee, WantMintedFee: fee });
      funded = { anchor, publicFacet: kit.publicFacet };
    }
  }
  assert(funded);
  const { anchor, publicFacet } = funded;
  const mintIST = async value => {
    const amount = AmountMath.make(anchor.brand, value);
    return E(zoe).offer(
      E(publicFacet).makeWantMintedInvitation(),
      { give: { In: amount } },
      { In: anchor.mint.mintPayment(amount) },
    );
  };
  const seat = await mintIST(10000n);
  await E(seat).getOfferResult();
  const ist = await E(seat).getPayout('Out');

  const powers = {
    consume: {
      zoe,
      instancePrivateArgs,
      psmKit,
      economicCommitteeCreatorFacet: committee,
    },
  };
  await stopPSMMinting(
    // @ts-expect-error test supplies only consumed powers
    powers,
    { options: { psmRef: { bundleID } } },
  );

  const checkPublishedLimits = () => {
    for (const name of anchors) {
      const values = storageKit.getValues(
        `psmUpgradeTest.IST.${name}.governance`,
      );
      const { current } = marshaller.fromCapData(JSON.parse(values.at(-1)));
      mustMatch(current.MintLimit.value, minted.make(0n));
      if (name === 'USDC') {
        mustMatch(current.WantMintedFee.value, fee);
        mustMatch(current.GiveMintedFee.value, fee);
      }
    }
  };

  const rejected = await mintIST(100n);
  const error = await E(rejected)
    .getOfferResult()
    .then(
      () => undefined,
      e => e.message,
    );
  assert.equal(error, 'Request would exceed mint limit');

  const staleInvitation = await E(publicFacet).makeGiveMintedInvitation();
  const redemption = await E(zoe).offer(
    E(publicFacet).makeGiveMintedInvitation(),
    { give: { In: minted.make(9900n) } },
    { In: ist },
  );
  const { psmCreatorFacet } = psmKit.get(anchor.brand);
  const purse = anchor.issuer.makeEmptyPurse();
  let rejectedPayment;
  const destination = Far('DCF test deposit facet', {
    receive(payment) {
      if (!rejectedPayment) {
        rejectedPayment = payment;
        throw Error('deposit unavailable');
      }
      assert.equal(payment, rejectedPayment);
      return purse.deposit(payment);
    },
  });
  const settle = () => E(psmCreatorFacet).settleAnchor('DCF', destination);
  const rejection = await settle().then(
    () => undefined,
    err => err.message,
  );
  assert.equal(rejection, 'deposit unavailable');
  const blocked = await E(zoe)
    .offer(staleInvitation)
    .then(
      () => undefined,
      err => err.message,
    );
  assert(blocked?.includes('not accepting offer with description'));
  await E(redemption).getOfferResult();
  const payout = await E(redemption).getPayout('Out');
  mustMatch(
    await E(anchor.issuer).getAmountOf(payout),
    AmountMath.make(anchor.brand, 9801n),
  );
  const remaining = AmountMath.make(anchor.brand, 199n);
  mustMatch(await settle(), harden({ address: 'DCF', amount: remaining }));
  mustMatch(await settle(), harden({ address: 'DCF', amount: remaining }));
  mustMatch(purse.getCurrentAmount(), remaining);
  mustMatch(
    await E(publicFacet).getPoolBalance(),
    AmountMath.makeEmpty(anchor.brand),
  );
  return checkPublishedLimits;
};
