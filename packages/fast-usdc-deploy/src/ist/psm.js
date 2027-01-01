import { Fail } from '@endo/errors';
import { E } from '@endo/eventual-send';
import { AmountMath, AmountShape, BrandShape, RatioShape } from '@agoric/ertp';
import {
  CONTRACT_ELECTORATE,
  handleParamGovernance,
  ParamTypes,
  publicMixinAPI,
} from '@agoric/governance';
import { StorageNodeShape } from '@agoric/internal';
import { wrapRemoteMarshaller } from '@agoric/internal/src/marshal/wrap-marshaller.js';
import { M, prepareExo, provide } from '@agoric/vat-data';
import {
  atomicTransfer,
  ceilMultiplyBy,
  floorDivideBy,
  floorMultiplyBy,
  makeRecorderTopic,
  prepareRecorderKitMakers,
  provideAll,
  provideEmptySeat,
  TopicsRecordShape,
} from '@agoric/zoe/src/contractSupport/index.js';
import {
  AmountKeywordRecordShape,
  FeeMintAccessShape,
  InstanceHandleShape,
  InvitationShape,
} from '@agoric/zoe/src/typeGuards.js';

import { mustMatch } from '@agoric/store';
import { makeCollectFeesInvitation } from './collectFees.js';
/** @param {Brand} brand */
const makeNatAmountShape = brand => harden({ brand, value: M.nat() });

/**
 * @file The Parity Stability Module supports efficiently minting/burning a
 *   stable token at a specified fixed ratio to a reference stable token, which
 *   thereby acts as an anchor to provide additional stability. For flexible
 *   economic policies, the fee percentage for trading into and out of the
 *   stable token are specified separately.
 */

/**
 * @import {EReturn} from '@endo/far';
 * @import {TypedPattern, Remote} from '@agoric/internal';
 * @import {Baggage} from '@agoric/vat-data'
 * @import {ContractMeta, FeeMintAccess, Invitation, ZCF, ZCFSeat} from '@agoric/zoe';
 * @import {DepositFacet, Ratio} from '@agoric/ertp';
 * @import {GovernanceTerms} from '@agoric/governance/src/types.js';
 * @import {Amount} from '@agoric/ertp';
 * @import {Brand} from '@agoric/ertp';
 * @import {StorageNode} from '@agoric/internal/src/lib-chainStorage.js';
 * @import {Marshaller} from '@agoric/internal/src/lib-chainStorage.js';
 */

/**
 * @typedef {object} MetricsNotification Metrics naming scheme is that nouns are
 *   present values and past-participles are accumulative.
 * @property {Amount<'nat'>} anchorPoolBalance amount of Anchor token available
 *   to be swapped
 * @property {Amount<'nat'>} mintedPoolBalance amount of Minted token
 *   outstanding (the amount minted minus the amount burned).
 * @property {Amount<'nat'>} feePoolBalance amount of Minted token fees
 *   available to be collected
 * @property {Amount<'nat'>} totalAnchorProvided running sum of Anchor ever
 *   given by this contract
 * @property {Amount<'nat'>} totalMintedProvided running sum of Minted ever
 *   given by this contract
 */

/** @type {ContractMeta<typeof start>} */
export const meta = {
  upgradability: 'canUpgrade',
  customTermsShape: {
    anchorBrand: BrandShape,
    anchorPerMinted: RatioShape,
    electionManager: InstanceHandleShape,
    governedParams: {
      [CONTRACT_ELECTORATE]: {
        type: ParamTypes.INVITATION,
        value: AmountShape,
      },
      WantMintedFee: {
        type: ParamTypes.RATIO,
        value: RatioShape,
      },
      GiveMintedFee: {
        type: ParamTypes.RATIO,
        value: RatioShape,
      },
      MintLimit: { type: ParamTypes.AMOUNT, value: AmountShape },
    },
  },
  // @ts-expect-error splitRecord loses the property keys
  privateArgsShape: M.splitRecord(
    {
      marshaller: M.remotable('Marshaller'),
      storageNode: StorageNodeShape,
    },
    {
      // only necessary on first invocation, not subsequent
      feeMintAccess: FeeMintAccessShape,
      initialPoserInvitation: InvitationShape,
      settlementNode: StorageNodeShape,
      windDownFees: { GiveMintedFee: RatioShape, WantMintedFee: RatioShape },
    },
  ),
};
harden(meta);

/**
 * @param {ZCF<
 *   GovernanceTerms<{
 *     GiveMintedFee: 'ratio';
 *     WantMintedFee: 'ratio';
 *     MintLimit: 'amount';
 *   }> & {
 *     anchorBrand: Brand<'nat'>;
 *     anchorPerMinted: Ratio;
 *   }
 * >} zcf
 * @param {{
 *   feeMintAccess: FeeMintAccess;
 *   initialPoserInvitation: Invitation;
 *   settlementNode?: Remote<StorageNode>;
 *   windDownFees?: { GiveMintedFee: Ratio, WantMintedFee: Ratio };
 *   storageNode: Remote<StorageNode>;
 *   marshaller: Remote<Marshaller>;
 * }} privateArgs
 * @param {Baggage} baggage
 */
export const start = async (zcf, privateArgs, baggage) => {
  const { anchorBrand, anchorPerMinted } = zcf.getTerms();
  console.log('PSM Starting', anchorBrand, anchorPerMinted);

  const { marshaller: remoteMarshaller } = privateArgs;
  const cachingMarshaller = wrapRemoteMarshaller(remoteMarshaller);

  const { makeRecorderKit } = prepareRecorderKitMakers(
    baggage,
    cachingMarshaller,
  );

  const { stableMint } = await provideAll(baggage, {
    stableMint: () => zcf.registerFeeMint('Minted', privateArgs.feeMintAccess),
  });
  const { brand: stableBrand } = stableMint.getIssuerRecord();
  (anchorPerMinted.numerator.brand === anchorBrand &&
    anchorPerMinted.denominator.brand === stableBrand) ||
    Fail`Ratio ${anchorPerMinted} is not consistent with brands ${anchorBrand} and ${stableBrand}`;

  zcf.setTestJig(() => ({
    stableIssuerRecord: stableMint.getIssuerRecord(),
  }));
  const emptyStable = AmountMath.makeEmpty(stableBrand);
  const emptyAnchor = AmountMath.makeEmpty(anchorBrand);

  const { publicMixin, makeDurableGovernorFacet, params } =
    await handleParamGovernance(
      zcf,
      privateArgs.initialPoserInvitation,
      {
        GiveMintedFee: ParamTypes.RATIO,
        MintLimit: ParamTypes.AMOUNT,
        WantMintedFee: ParamTypes.RATIO,
      },
      privateArgs.storageNode,
      cachingMarshaller,
      privateArgs.windDownFees && {
        ...privateArgs.windDownFees,
        MintLimit: emptyStable,
      },
    );

  const anchorPool = provideEmptySeat(zcf, baggage, 'anchorPoolSeat');
  const feePool = provideEmptySeat(zcf, baggage, 'feePoolSeat');
  const stage = provideEmptySeat(zcf, baggage, 'stageSeat');

  // XXX access these through baggage directly so changes are saved
  // Normally these would be in Exo class state but that's too big a change atm
  provide(baggage, 'mintedPoolBalance', () =>
    AmountMath.makeEmpty(stableBrand),
  );
  provide(baggage, 'totalAnchorProvided', () =>
    AmountMath.makeEmpty(anchorBrand),
  );
  provide(baggage, 'totalMintedProvided', () =>
    AmountMath.makeEmpty(stableBrand),
  );

  const { settlementKit } = await provideAll(baggage, {
    settlementKit: () =>
      E.when(
        privateArgs.settlementNode ??
          E(privateArgs.storageNode).makeChildNode('settlement'),
        node =>
          makeRecorderKit(
            node,
            M.splitRecord({
              address: M.string(),
              amount: makeNatAmountShape(anchorBrand),
            }),
          ),
      ),
  });
  const { metricsKit } = await provideAll(baggage, {
    metricsKit: () =>
      E.when(E(privateArgs.storageNode).makeChildNode('metrics'), node =>
        makeRecorderKit(
          node,
          /** @type {TypedPattern<MetricsNotification>} */ (M.any()),
        ),
      ),
  });
  const topics = harden({
    metrics: makeRecorderTopic('PSM metrics', metricsKit),
    settlement: makeRecorderTopic('PSM wind-down receipt', settlementKit),
  });

  const updateMetrics = () => {
    void E(metricsKit.recorder).write(
      harden({
        anchorPoolBalance: anchorPool.getAmountAllocated('Anchor', anchorBrand),
        feePoolBalance: feePool.getAmountAllocated('Minted', stableBrand),
        mintedPoolBalance: baggage.get('mintedPoolBalance'),
        totalAnchorProvided: baggage.get('totalAnchorProvided'),
        totalMintedProvided: baggage.get('totalMintedProvided'),
      }),
    );
  };
  updateMetrics();

  const AnchorAmountShape = makeNatAmountShape(anchorBrand);
  const StableAmountShape = makeNatAmountShape(stableBrand);

  /**
   * @param {ZCFSeat} seat
   * @param {Omit<MetricsNotification, 'anchorPoolBalance'>} target
   */
  const restoreMetricsHook = (seat, target) => {
    assertTradingOpen();
    assert(
      AmountMath.isEmpty(anchorPool.getAmountAllocated('Anchor', anchorBrand)),
      'cannot restoreMetrics: anchorPool is not empty',
    );
    assert(
      AmountMath.isEmpty(feePool.getAmountAllocated('Minted', stableBrand)),
      'cannot restoreMetrics: feePool is not empty',
    );
    mustMatch(
      target,
      harden({
        feePoolBalance: StableAmountShape,
        mintedPoolBalance: StableAmountShape,
        totalAnchorProvided: AnchorAmountShape,
        totalMintedProvided: StableAmountShape,
      }),
    );
    const {
      give: { Anchor },
    } = seat.getProposal();
    stableMint.mintGains({ Minted: target.feePoolBalance }, feePool);
    atomicTransfer(zcf, seat, anchorPool, { Anchor });
    baggage.set('mintedPoolBalance', target.mintedPoolBalance);
    baggage.set('totalAnchorProvided', target.totalAnchorProvided);
    baggage.set('totalMintedProvided', target.totalMintedProvided);
    seat.exit();
    updateMetrics();
  };

  /** @param {Amount<'nat'>} toMint */
  const assertUnderLimit = toMint => {
    const mintedAfter = AmountMath.add(
      baggage.get('mintedPoolBalance'),
      toMint,
    );
    AmountMath.isGTE(params.getMintLimit(), mintedAfter) ||
      Fail`Request would exceed mint limit`;
  };

  const burnMinted = toBurn => {
    stableMint.burnLosses({ Minted: toBurn }, stage);
    baggage.set(
      'mintedPoolBalance',
      AmountMath.subtract(baggage.get('mintedPoolBalance'), toBurn),
    );
  };

  const mintMinted = toMint => {
    stableMint.mintGains({ Minted: toMint }, stage);
    baggage.set(
      'mintedPoolBalance',
      AmountMath.add(baggage.get('mintedPoolBalance'), toMint),
    );
  };

  /**
   * @param {ZCFSeat} seat
   * @param {Amount<'nat'>} given
   * @param {Amount<'nat'>} [wanted] defaults to maximum anchor (given exchange
   *   rate minus fees)
   */
  const giveMinted = (seat, given, wanted = emptyAnchor) => {
    const fee = ceilMultiplyBy(given, params.getGiveMintedFee());
    const afterFee = AmountMath.subtract(given, fee);
    const maxAnchor = floorMultiplyBy(afterFee, anchorPerMinted);
    AmountMath.isGTE(maxAnchor, wanted) ||
      Fail`wanted ${wanted} is more than ${given} minus fees ${fee}`;
    zcf.atomicRearrange(
      harden([
        [seat, stage, { In: afterFee }, { Minted: afterFee }],
        [seat, feePool, { In: fee }, { Minted: fee }],
        [anchorPool, seat, { Anchor: maxAnchor }, { Out: maxAnchor }],
      ]),
    );
    // The treatment of `burnMinted` here is different than the
    // one immediately below. This `burnMinted`
    // happen only if the `atomicRearrange` does *not* throw.
    burnMinted(afterFee);
    baggage.set(
      'totalAnchorProvided',
      AmountMath.add(baggage.get('totalAnchorProvided'), maxAnchor),
    );
  };

  /**
   * @param {ZCFSeat} seat
   * @param {Amount<'nat'>} given
   * @param {Amount<'nat'>} [wanted]
   */
  const wantMinted = (seat, given, wanted = emptyStable) => {
    const asStable = floorDivideBy(given, anchorPerMinted);
    assertUnderLimit(asStable);
    const fee = ceilMultiplyBy(asStable, params.getWantMintedFee());
    const afterFee = AmountMath.subtract(asStable, fee);
    AmountMath.isGTE(afterFee, wanted) ||
      Fail`wanted ${wanted} is more than ${given} minus fees ${fee}`;
    mintMinted(asStable);
    try {
      zcf.atomicRearrange(
        harden([
          [seat, anchorPool, { In: given }, { Anchor: given }],
          [stage, seat, { Minted: afterFee }, { Out: afterFee }],
          [stage, feePool, { Minted: fee }],
        ]),
      );
    } catch (e) {
      // The treatment of `burnMinted` here is different than the
      // one immediately above. This `burnMinted`
      // happens only if the `atomicRearrange` *does* throw.
      burnMinted(asStable);
      throw e;
    }
    baggage.set(
      'totalMintedProvided',
      AmountMath.add(baggage.get('totalMintedProvided'), asStable),
    );
  };

  // Swap handlers run synchronously. Once the payout seat is recorded,
  // later deliveries cannot change the allocation being settled.
  function assertTradingOpen() {
    !baggage.has('anchorSettlement') || Fail`PSM is closed`;
  }

  /** @param {ZCFSeat} seat */
  const giveMintedHook = seat => {
    assertTradingOpen();
    const {
      give: { In: given },
      want: { Out: wanted } = { Out: undefined },
    } = seat.getProposal();
    giveMinted(seat, given, wanted);
    seat.exit();
    updateMetrics();
  };

  /** @param {ZCFSeat} seat */
  const wantMintedHook = seat => {
    assertTradingOpen();
    const {
      give: { In: given },
      want: { Out: wanted } = { Out: undefined },
    } = seat.getProposal();
    wantMinted(seat, given, wanted);
    seat.exit();
    updateMetrics();
  };

  const { anchorAmountShape, stableAmountShape } = await provideAll(baggage, {
    anchorAmountShape: () => E(anchorBrand).getAmountShape(),
    stableAmountShape: () => E(stableBrand).getAmountShape(),
  });

  const publicFacet = prepareExo(
    baggage,
    'Parity Stability Module',
    M.interface('PSM', {
      getMetrics: M.call().returns(M.remotable('MetricsSubscriber')),
      getPoolBalance: M.call().returns(anchorAmountShape),
      getPublicTopics: M.call().returns(TopicsRecordShape),
      makeWantMintedInvitation: M.call().returns(M.promise()),
      makeGiveMintedInvitation: M.call().returns(M.promise()),
      ...publicMixinAPI,
    }),
    {
      getMetrics() {
        return metricsKit.subscriber;
      },
      getPoolBalance() {
        return anchorPool.getAmountAllocated('Anchor', anchorBrand);
      },
      getPublicTopics() {
        return topics;
      },
      makeWantMintedInvitation() {
        return zcf.makeInvitation(
          wantMintedHook,
          'wantMinted',
          undefined,
          M.splitRecord({
            give: { In: anchorAmountShape },
            want: M.or({ Out: stableAmountShape }, {}),
          }),
        );
      },
      makeGiveMintedInvitation() {
        return zcf.makeInvitation(
          giveMintedHook,
          'giveMinted',
          undefined,
          M.splitRecord({
            give: { In: stableAmountShape },
            want: M.or({ Out: anchorAmountShape }, {}),
          }),
        );
      },
      ...publicMixin,
    },
  );

  let delivering = false;
  /**
   * @param {string} address
   * @param {DepositFacet} destination
   */
  const settleAnchor = async (address, destination) => {
    await null;
    !delivering || Fail`Anchor settlement already in progress`;
    delivering = true;
    try {
      if (!baggage.has('anchorSettlement')) {
        const filters = await zcf.getOfferFilter();
        await zcf.setOfferFilter([
          ...new Set([...filters, 'wantMinted', 'giveMinted']),
        ]);
        const { zcfSeat, userSeat } = zcf.makeEmptySeatKit();
        const payoutSeat = await userSeat;
        const amount = anchorPool.getAmountAllocated('Anchor', anchorBrand);
        if (!AmountMath.isEmpty(amount)) {
          atomicTransfer(zcf, anchorPool, zcfSeat, { Anchor: amount });
        }
        // Transfer and exit are synchronous. Keep the payout seat across the
        // asynchronous deposit so a retry can retrieve the original payment.
        zcfSeat.exit();
        baggage.init(
          'anchorSettlement',
          harden({ address, destination, amount, payoutSeat }),
        );
        updateMetrics();
      }
      const state = baggage.get('anchorSettlement');
      (state.address === address && state.destination === destination) ||
        Fail`Settlement destination changed`;
      if (!baggage.has('anchorReceipt')) {
        const { amount, payoutSeat } = state;
        if (!AmountMath.isEmpty(amount)) {
          const payment = await E(payoutSeat).getPayout('Anchor');
          const received = await E(destination).receive(payment);
          mustMatch(received, amount);
        }
        baggage.init('anchorReceipt', harden({ address, amount }));
      }
      const receipt = baggage.get('anchorReceipt');
      if (!baggage.has('anchorReceiptPublished')) {
        await E(settlementKit.recorder).write(receipt);
        baggage.init('anchorReceiptPublished', true);
      }
      return receipt;
    } finally {
      delivering = false;
    }
  };

  const limitedCreatorFacet = prepareExo(
    baggage,
    'PSM machine',
    M.interface('PSM machine', {
      settleAnchor: M.call(M.string(), M.remotable()).returns(M.promise()),
      getRewardAllocation: M.call().returns(AmountKeywordRecordShape),
      makeCollectFeesInvitation: M.call().returns(
        M.promise(/* InvitationShape */),
      ),
      makeRestoreMetricsInvitation: M.call().returns(
        M.promise(/* InvitationShape */),
      ),
    }),
    {
      settleAnchor,
      getRewardAllocation() {
        return feePool.getCurrentAllocation();
      },
      makeCollectFeesInvitation() {
        return makeCollectFeesInvitation(zcf, feePool, stableBrand, 'Minted');
      },
      makeRestoreMetricsInvitation() {
        return zcf.makeInvitation(
          restoreMetricsHook,
          'restoreMetrics',
          undefined,
          M.splitRecord({
            give: {
              Anchor: AnchorAmountShape,
            },
          }),
        );
      },
    },
  );

  const { governorFacet } = makeDurableGovernorFacet(
    baggage,
    limitedCreatorFacet,
  );
  return harden({
    creatorFacet: governorFacet,
    publicFacet,
  });
};
harden(start);

/** @typedef {EReturn<typeof start>['publicFacet']} PsmPublicFacet */
