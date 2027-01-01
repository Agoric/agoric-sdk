import { makeNameHubKit } from '@agoric/vats/src/nameHub.js';
import { makeFakeBoard } from '@agoric/vats/tools/board-utils.js';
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
  packaged,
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

  const pools = [];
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
    pools.push({ name, anchor, kit });
    if (name === 'USDC') {
      // Change the fees after startup so a reset to the original terms is observable.
      const manager = E(E(kit.creatorFacet).getParamMgrRetriever()).get();
      await E(manager).updateParams({ GiveMintedFee: fee, WantMintedFee: fee });
      funded = { anchor, publicFacet: kit.publicFacet };
    }
  }
  const powers = {
    consume: {
      zoe,
      instancePrivateArgs,
      psmKit,
      economicCommitteeCreatorFacet: committee,
    },
  };
  if (packaged) {
    await testPackagedSettlement(
      packaged,
      powers,
      pools,
      storageKit,
      marshaller,
    );
    return;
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

async function testPackagedSettlement(
  { execute, address, bankVat, walletFactoryInstallation },
  powers,
  pools,
  storageKit,
  marshaller,
) {
  const ledger = new Map();
  const expected = new Map();
  for (const [i, { name, anchor, kit }] of pools.entries()) {
    const amount = AmountMath.make(anchor.brand, BigInt(i * 100));
    expected.set(name, amount);

    if (amount.value > 0n) {
      const seat = await E(powers.consume.zoe).offer(
        E(kit.publicFacet).makeWantMintedInvitation(),
        { give: { In: amount } },
        { In: anchor.mint.mintPayment(amount) },
      );
      await E(seat).getOfferResult();
    }
  }
  const { nameHub: namesByAddress, nameAdmin: namesByAddressAdmin } =
    makeNameHubKit();
  let handler;
  let nonce = 0;
  const bridge = Far('test bank bridge', {
    initHandler(h) {
      handler = h;
    },
    fromBridge: update => E(handler).fromBridge(update),
    toBridge(msg) {
      if (msg.type === 'VBANK_GET_BALANCE') {
        assert.equal(msg.address, address);
        return String(ledger.get(msg.denom) || 0n);
      }
      assert.equal(msg.type, 'VBANK_GIVE');
      assert.equal(msg.recipient, address);
      const balance = (ledger.get(msg.denom) || 0n) + BigInt(msg.amount);
      ledger.set(msg.denom, balance);
      nonce += 1;
      return harden({
        type: 'VBANK_BALANCE_UPDATE',
        nonce: String(nonce),
        updated: [{ address, denom: msg.denom, amount: String(balance) }],
      });
    },
  });
  const bankManager = await E(bankVat).makeBankManager(bridge);
  for (const { name, anchor } of pools) {
    const { brand, issuer } = anchor;
    await E(bankManager).addAsset(name, name, name, { brand, issuer });
  }
  const { creatorFacet: factory } = await E(powers.consume.zoe).startInstance(
    walletFactoryInstallation,
    {},
    {
      board: makeFakeBoard(),
      agoricNames: makeNameHubKit().nameHub,
      assetPublisher: bankManager,
    },
    { storageNode: storageKit.rootNode.makeChildNode('wallet') },
  );
  assert(!namesByAddress.has(address));
  const consume = { ...powers.consume, bankManager };
  await execute(consume);
  assert(!namesByAddress.has(address));
  for (const [name, amount] of expected) {
    assert.equal(ledger.get(name) || 0n, amount.value);
  }

  const bank = await E(bankManager).getBankForAddress(address);
  const [wallet, isNew] = await E(factory).provideSmartWallet(
    address,
    bank,
    namesByAddressAdmin,
  );
  assert(isNew);
  const deposit = await E(wallet).getDepositFacet();
  assert.equal(
    deposit,
    await E(namesByAddress).lookup(address, 'depositFacet'),
  );
  for (const { name, anchor, kit } of pools) {
    const amount = expected.get(name);
    const filters = await E(powers.consume.zoe).getOfferFilter(kit.instance);
    assert(filters.includes('giveMinted') && filters.includes('wantMinted'));
    mustMatch(
      await E(E(bank).getPurse(anchor.brand)).getCurrentAmount(),
      amount,
    );
    mustMatch(
      await E(kit.publicFacet).getPoolBalance(),
      AmountMath.makeEmpty(anchor.brand),
    );
    const entries = storageKit.getValues(
      `psmUpgradeTest.IST.${name}.settlement`,
    );
    const receipt = marshaller.fromCapData(JSON.parse(entries.at(-1)));
    mustMatch(receipt, harden({ address, amount }));
  }
  // A deposit through the newly provisioned wallet increases its existing bank balance.
  const { anchor, name } = pools.at(-1);
  const extra = AmountMath.make(anchor.brand, 1n);
  mustMatch(await E(deposit).receive(anchor.mint.mintPayment(extra)), extra);
  mustMatch(
    await E(E(bank).getPurse(anchor.brand)).getCurrentAmount(),
    AmountMath.add(expected.get(name), extra),
  );
}
