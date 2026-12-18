/**
 * @file Run FastUSDC advances and settlement with a persistent withdrawal-only pool mode.
 * @see {@link start}
 */
import { AmountMath, AssetKind, type Amount } from '@agoric/ertp';
import {
  CosmosChainInfoShapeV1,
  FastUSDCTermsShape,
  FeeConfigShape,
} from '@agoric/fast-usdc/src/type-guards.js';
import { makeTracer } from '@agoric/internal';
import { observeIteration, subscribeEach } from '@agoric/notifier';
import {
  DenomDetailShape,
  DenomShape,
  OrchestrationPowersShape,
  registerChainsAndAssets,
  withOrchestration,
  type AmountArg,
  type Bech32Address,
  type ChainInfo,
  type CosmosChainAddress,
  type Denom,
  type DenomAmount,
  type DenomDetail,
  type OrchestrationAccount,
  type OrchestrationPowers,
  type OrchestrationTools,
} from '@agoric/orchestration';
import type { IBCConnectionInfo } from '@agoric/network/ibc';
import type { HostForGuest } from '@agoric/orchestration/src/facade.js';
import { makeZoeTools } from '@agoric/orchestration/src/utils/zoe-tools.js';
import { provideSingleton } from '@agoric/zoe/src/contractSupport/durability.js';
import { fromOnly } from '@agoric/zoe/src/contractSupport/index.js';
import { prepareRecorderKitMakers } from '@agoric/zoe/src/contractSupport/recorder.js';
import { Fail, quote } from '@endo/errors';
import { E } from '@endo/far';
import { M } from '@endo/patterns';

import type { HostInterface } from '@agoric/async-flow';
import type {
  ChainHubChainInfo,
  ContractRecord,
  FastUsdcTerms,
  FeeConfig,
} from '@agoric/fast-usdc/src/types.js';
import type { ERemote, Remote } from '@agoric/internal';
import type {
  Marshaller,
  StorageNode,
} from '@agoric/internal/src/lib-chainStorage.js';
import { type EMarshaller } from '@agoric/internal/src/marshal/wrap-marshaller.js';
import type { ContractMeta, Invitation, ZCF, ZCFSeat } from '@agoric/zoe';
import type { Zone } from '@agoric/zone';
import { prepareAdvancer } from './exos/advancer.ts';
import { prepareLiquidityPoolKit } from './exos/liquidity-pool.ts';
import { prepareSettler } from './exos/settler.ts';
import { prepareStatusManager } from './exos/status-manager.ts';
import type { OperatorOfferResult } from './exos/transaction-feed.ts';
import { prepareTransactionFeedKit } from './exos/transaction-feed.ts';
import * as flows from './fast-usdc.flows.ts';
import { makeSupportsCctp } from './utils/cctp.ts';
import { startForwardRetrier } from './utils/forward-retrier.ts';
import { makeRouteHealth } from './utils/route-health.ts';

const trace = makeTracer('FastUsdc');

// With a 10 minute timeout this means retry for up to an hour.
const MAX_ROUTE_FAILURES = 6;

const TXNS_NODE = 'txns';
const FEE_NODE = 'feeConfig';
const ADDRESSES_BAGGAGE_KEY = 'addresses';
/** expected value: `OrchestrationAccount<{chainId: 'noble-1}>` Remotable */
const NOBLE_ICA_BAGGAGE_KEY = 'nobleICA';
const WITHDRAWAL_ONLY_BAGGAGE_KEY = 'liquidityPoolWithdrawalOnly';
const SETTLEMENT_REPAYMENT_BAGGAGE_KEY = 'settlementPrincipalRepayment';

// ContractMeta types field records, while Zoe also accepts composed patterns.
/** Validate Zoe terms and private arguments, including the optional shutdown flag. */
export const meta = {
  customTermsShape: FastUSDCTermsShape,
  privateArgsShape: M.splitRecord(
    {
      // @ts-expect-error TypedPattern not recognized as record
      ...OrchestrationPowersShape,
      assetInfo: M.arrayOf([DenomShape, DenomDetailShape]),
      chainInfo: M.recordOf(M.string(), CosmosChainInfoShapeV1),
      feeConfig: FeeConfigShape,
      marshaller: M.remotable(),
      poolMetricsNode: M.remotable(),
    },
    { withdrawalOnly: M.boolean() },
    {},
  ),
} as unknown as ContractMeta<typeof start>;
harden(meta);

const publishFeeConfig = (
  node: ERemote<StorageNode>,
  marshaller: ERemote<EMarshaller>,
  feeConfig: FeeConfig,
) => {
  const feeNode = E(node).makeChildNode(FEE_NODE);
  void E.when(E(marshaller).toCapData(feeConfig), value =>
    E(feeNode).setValue(JSON.stringify(value)),
  );
};

const publishAddresses = (
  contractNode: ERemote<StorageNode>,
  addresses: ContractRecord,
) => {
  return E(contractNode).setValue(JSON.stringify(addresses));
};

/**
 * Prepare or revive the FastUSDC pool, oracle feed, advancer, and settler.
 * `withdrawalOnly: true` permanently latches the pool's deposit/borrow gate in
 * baggage; omitting it on a later upgrade does not reopen the pool. Existing
 * advances can still repay and LPs can still withdraw.
 *
 * The creator facet holds operational controls; the public facet exposes LP
 * invitations and published information. Zoe invokes the orchestration wrapper
 * {@link start}, which supplies this implementation's zone and tools.
 * @see {@link https://docs.agoric.com/guides/zoe/contract-upgrade | Zoe durable baggage and upgrade constraints}
 */
export const contract = async (
  zcf: ZCF<FastUsdcTerms>,
  privateArgs: OrchestrationPowers & {
    assetInfo: [Denom, DenomDetail & { brandKey?: string }][];
    chainInfo: Record<string, ChainHubChainInfo>;
    feeConfig: FeeConfig;
    marshaller: Remote<Marshaller>;
    storageNode: Remote<StorageNode>;
    poolMetricsNode: Remote<StorageNode>;
    withdrawalOnly?: boolean;
  },
  zone: Zone,
  tools: OrchestrationTools,
) => {
  assert(tools, 'no tools');
  const terms = zcf.getTerms();
  assert('USDC' in terms.brands, 'no USDC brand');
  assert('usdcDenom' in terms, 'no usdcDenom');

  const { feeConfig, storageNode } = privateArgs;

  const { cachingMarshaller } = tools;
  const { makeRecorderKit } = prepareRecorderKitMakers(
    zone.mapStore('vstorage'),
    cachingMarshaller,
  );

  const routeHealth = makeRouteHealth(MAX_ROUTE_FAILURES);

  const statusManager = prepareStatusManager(
    zone,
    E(storageNode).makeChildNode(TXNS_NODE),
    { marshaller: cachingMarshaller, routeHealth },
  );

  const { USDC } = terms.brands;
  const { withdrawToSeat } = tools.zoeTools;
  const { baggage, chainHub, orchestrateAll, vowTools } = tools;
  // Latch the mode before startup's first await. Later upgrades cannot reopen
  // the pool by omitting or clearing the private argument.
  if (privateArgs.withdrawalOnly && !baggage.has(WITHDRAWAL_ONLY_BAGGAGE_KEY)) {
    baggage.init(WITHDRAWAL_ONLY_BAGGAGE_KEY, true);
  }
  const isWithdrawalOnly = () => baggage.has(WITHDRAWAL_ONLY_BAGGAGE_KEY);
  const assertPoolOpen = () => {
    !isWithdrawalOnly() || Fail`liquidity pool is withdrawal-only`;
  };

  /**
   * aka `IntermediateRecipientAccount`. A contract-controlled ICA on Noble that can send `MsgDepositForBurn`.
   * retrieve from baggage, until:
   * [Allow state shape with new optional fields #10200](https://github.com/Agoric/agoric-sdk/issues/10200)
   *
   * @throws {Error} if the Noble ICA is not set in baggage
   */
  const getNobleICA = (): OrchestrationAccount<{ chainId: 'noble-1' }> =>
    baggage.get(NOBLE_ICA_BAGGAGE_KEY);

  /** Chain, connection, and asset info can only be registered once */
  const firstIncarnationKey = 'firstIncarnationKey';
  // Perform this before makeLocalAccount() is called or it will cause
  // `agoric` chain info to be pulled from agoricNames.
  // UNTIL https://github.com/Agoric/agoric-sdk/issues/10602
  if (!baggage.has(firstIncarnationKey)) {
    baggage.init(firstIncarnationKey, true);
    registerChainsAndAssets(
      chainHub,
      terms.brands,
      privateArgs.chainInfo,
      privateArgs.assetInfo,
      { log: trace },
    );
  }

  const supportsCctp = makeSupportsCctp(chainHub);

  const { makeLocalAccount, makeNobleAccount } = orchestrateAll(
    {
      // TODO flow picker for orchestrateAll with different contexts or ordering
      makeLocalAccount: flows.makeLocalAccount,
      makeNobleAccount: flows.makeNobleAccount,
    },
    {},
  );

  const poolAccountV = zone.makeOnce('PoolAccount', () => makeLocalAccount());
  const settleAccountV = zone.makeOnce('SettleAccount', () =>
    makeLocalAccount(),
  );
  const { forwardFunds } = orchestrateAll(
    // @ts-expect-error flow membrance type debt
    { forwardFunds: flows.forwardFunds },
    {
      currentChainReference: privateArgs.chainInfo.agoric.chainId,
      getNobleICA,
      log: makeTracer('ForwardFunds'),
      settlementAccount: settleAccountV,
      supportsCctp,
      statusManager,
    },
  ) as { forwardFunds: HostForGuest<typeof flows.forwardFunds> };

  const makeSettler = prepareSettler(zone, {
    statusManager,
    USDC,
    withdrawToSeat,
    feeConfig,
    forwardFunds,
    getNobleICA,
    vowTools: tools.vowTools,
    zcf,
    // UNTIL we have an generic way to attenuate an Exo https://github.com/Agoric/agoric-sdk/issues/11309
    chainHub: { resolveAccountId: chainHub.resolveAccountId.bind(chainHub) },
  });

  const zoeTools = makeZoeTools(zcf, vowTools);
  const { advanceFunds } = orchestrateAll(
    // @ts-expect-error flow membrance type debt
    { advanceFunds: flows.advanceFunds },
    {
      // UNTIL #11309 as above
      chainHubTools: {
        getChainInfoByChainId: chainHub.getChainInfoByChainId.bind(chainHub),
        resolveAccountId: chainHub.resolveAccountId.bind(chainHub),
      },
      feeConfig,
      getNobleICA,
      log: makeTracer('AdvanceFunds'),
      settlementAccount: settleAccountV,
      statusManager,
      usdc: harden({
        brand: terms.brands.USDC,
        denom: terms.usdcDenom,
      }),
      zcfTools: harden({
        makeEmptyZCFSeat: () => {
          const { zcfSeat } = zcf.makeEmptySeatKit();
          return zcfSeat;
        },
      }),
      zoeTools,
    },
  ) as { advanceFunds: HostForGuest<typeof flows.advanceFunds> };

  const makeAdvancer = prepareAdvancer(zone, {
    advanceFunds,
    chainHub,
    getNobleICA,
    usdc: harden({
      brand: terms.brands.USDC,
      denom: terms.usdcDenom,
    }),
    statusManager,
    vowTools,
    zcf,
    zoeTools,
  });

  const makeFeedKit = prepareTransactionFeedKit(zone, zcf);

  const makeLiquidityPoolKit = prepareLiquidityPoolKit(
    zone,
    zcf,
    terms.brands.USDC,
    { makeRecorderKit, assertPoolOpen },
  );

  const creatorFacet = zone.exo('Fast USDC Creator', undefined, {
    /** Report whether the persistent pool deposit/borrow gate has been closed. */
    isWithdrawalOnly(): boolean {
      return isWithdrawalOnly();
    },
    /**
     * While withdrawal-only, repay the specified principal from the pool bank
     * account and draw the remaining encumbrance from settlement. Both credits
     * go to the LP pool without issuing shares or charging fees.
     * Inspect the retained repayment state if a withdrawal or credit fails.
     * @see {@link https://docs.agoric.com/reference/zoe-api/zoe-contract-facet | Zoe seat allocations and atomic transfers}
     */
    async repayAdvancesForWindDown(
      poolBankPrincipal: bigint,
    ): Promise<Amount<'nat'>> {
      isWithdrawalOnly() ||
        Fail`FastUSDC must be withdrawal-only before settlement repayment`;
      !baggage.has(SETTLEMENT_REPAYMENT_BAGGAGE_KEY) ||
        Fail`settlement repayment pending; inspect retained recovery state`;
      const sweep = AmountMath.make(USDC, poolBankPrincipal);
      const outstanding = poolKit.external.getEncumberedBalance();
      AmountMath.isGTE(outstanding, sweep) ||
        Fail`pool bank repayment exceeds outstanding principal`;
      if (AmountMath.isEmpty(outstanding)) return outstanding;
      const { zcfSeat } = zcf.makeEmptySeatKit();
      baggage.init(
        SETTLEMENT_REPAYMENT_BAGGAGE_KEY,
        harden({ principal: outstanding, seat: zcfSeat }),
      );
      const empty = AmountMath.makeEmpty(USDC);
      const repayFrom = async (
        account: typeof settlementAccount,
        principal: Amount<'nat'>,
      ) => {
        if (AmountMath.isEmpty(principal)) return;
        const { value: address } = await E(account).getAddress();
        baggage.set(
          SETTLEMENT_REPAYMENT_BAGGAGE_KEY,
          harden({ principal, seat: zcfSeat, address }),
        );
        trace('Withdrawing LP principal', { address, principal });
        try {
          await vowTools.when(
            withdrawToSeat(
              // @ts-expect-error LocalAccountMethods vs OrchestrationAccount
              account,
              zcfSeat,
              harden({ USDC: principal }),
            ),
          );
          trace('Withdrew LP principal', { address, principal });
          poolKit.repayer.repay(
            fromOnly(zcfSeat, { USDC: principal }),
            harden({
              Principal: principal,
              PoolFee: empty,
              ContractFee: empty,
              RelayFee: empty,
            }),
          );
          trace('Credited LP principal', { address, principal });
        } catch (error) {
          trace('LP principal repayment failed', {
            address,
            principal,
            allocation: zcfSeat.getCurrentAllocation(),
            error,
          });
          throw error;
        }
      };
      await repayFrom(poolAccount, sweep);
      const remaining = poolKit.external.getEncumberedBalance();
      await repayFrom(settlementAccount, remaining);
      zcfSeat.exit();
      baggage.delete(SETTLEMENT_REPAYMENT_BAGGAGE_KEY);
      return AmountMath.add(sweep, remaining);
    },
    /** Report retained principal and seat allocation after an incomplete repayment. */
    getSettlementRepaymentState() {
      if (!baggage.has(SETTLEMENT_REPAYMENT_BAGGAGE_KEY)) return undefined;
      const {
        principal,
        seat,
        address,
      }: {
        principal: Amount<'nat'>;
        seat: ZCFSeat;
        address?: Bech32Address;
      } = baggage.get(SETTLEMENT_REPAYMENT_BAGGAGE_KEY);
      return harden({
        principal,
        address,
        allocation: seat.getCurrentAllocation(),
      });
    },
    async makeOperatorInvitation(
      operatorId: string,
    ): Promise<Invitation<OperatorOfferResult>> {
      return feedKit.creator.makeOperatorInvitation(operatorId);
    },
    removeOperator(operatorId: string): void {
      return feedKit.creator.removeOperator(operatorId);
    },
    async getContractFeeBalance(): Promise<Amount<'nat'>> {
      return poolKit.feeRecipient.getContractFeeBalance();
    },
    async makeWithdrawFeesInvitation(): Promise<Invitation<unknown>> {
      return poolKit.feeRecipient.makeWithdrawFeesInvitation();
    },
    async connectToNoble(
      agoricChainId?: string,
      nobleChainId?: string,
      agoricToNoble?: IBCConnectionInfo,
    ): Promise<CosmosChainAddress> {
      const shouldUpdate = agoricChainId && nobleChainId && agoricToNoble;
      if (shouldUpdate) {
        trace('connectToNoble', agoricChainId, nobleChainId, agoricToNoble);
        chainHub.updateConnection(agoricChainId, nobleChainId, agoricToNoble);
      }
      const nobleICALabel = `NobleICA-${(shouldUpdate ? agoricToNoble : agToNoble).counterparty.connection_id}`;
      trace('NobleICA', nobleICALabel);
      // v1 has `NobleAccount` which we don't expect to ever settle.
      // v2 has `NobleICA-connection-38` which will be settled/cached when v3 starts
      const nobleAccountV = zone.makeOnce(nobleICALabel, () =>
        makeNobleAccount(),
      );

      return vowTools.when(nobleAccountV, nobleAccount => {
        trace('nobleAccount', nobleAccount);
        // store in the contract zone
        if (baggage.has(NOBLE_ICA_BAGGAGE_KEY)) {
          trace(
            'Noble ICA already set in baggage. Equal?',
            baggage.get(NOBLE_ICA_BAGGAGE_KEY) === nobleAccount,
          );
          baggage.set(NOBLE_ICA_BAGGAGE_KEY, nobleAccount);
        } else {
          baggage.init(NOBLE_ICA_BAGGAGE_KEY, nobleAccount);
        }
        return nobleAccount.getAddress();
      });
    },
    async publishAddresses() {
      !baggage.has(ADDRESSES_BAGGAGE_KEY) || Fail`Addresses already published`;
      const [poolAccountAddress] = await vowTools.when(
        vowTools.all([E(poolAccount).getAddress()]),
      );
      const addresses = harden({
        poolAccount: poolAccountAddress.value,
        settlementAccount: settlementAddress.value,
      });
      baggage.init(ADDRESSES_BAGGAGE_KEY, addresses);
      await publishAddresses(storageNode, addresses);
      return addresses;
    },
    deleteCompletedTxs() {
      return statusManager.deleteCompletedTxs();
    },
    remediateUndetectedBatches(minUusdc: bigint): void {
      return settlerKit.creator.remediateMintedEarly(minUusdc);
    },
    /**
     * contract creator (e.g. chain governance) may send from the settlement
     * account to, for example, reimburse manual intervention for FORWARD_FAILED
     *
     * @param agoricRecipient - The Bech32 of the recipient (must be Agoric).
     * @param amount - The amount to send, in the USDC brand.
     */
    async sendFromSettlementAccount(
      agoricRecipient: Bech32Address,
      amount: AmountArg,
    ): Promise<{ before: DenomAmount[]; after: DenomAmount[] }> {
      trace(
        `Sending ${quote(amount)} to ${agoricRecipient} from settlementAccount`,
      );
      const recipient = chainHub.resolveAccountId(agoricRecipient);
      // when: .send() on a local account such as the settlement account is prompt
      const before = await vowTools.when(E(settlementAccount).getBalances());

      return vowTools.when(
        E(settlementAccount).send(recipient, amount),
        async () => {
          poolKit.external.publishPoolMetrics();
          // when: likewise .getBalances() on a local account
          const after = await vowTools.when(E(settlementAccount).getBalances());
          trace(
            `Sent ${quote(amount)} to ${agoricRecipient}. settlementAccount:`,
            {
              before,
              after,
            },
          );
          return { before, after };
        },
        err => {
          trace(`Failed to send ${amount} to ${agoricRecipient}:`, err);
          throw Fail`Send failed: ${err}`;
        },
      );
    },
    updateChain(chainName: string, chainInfo: ChainInfo): void {
      return chainHub.updateChain(chainName, chainInfo);
    },
    registerChain(chainName: string, chainInfo: ChainInfo): void {
      return chainHub.registerChain(chainName, chainInfo);
    },
  });

  const publicFacet = zone.exo('Fast USDC Public', undefined, {
    makeDepositInvitation() {
      return poolKit.public.makeDepositInvitation();
    },
    makeWithdrawInvitation() {
      return poolKit.public.makeWithdrawInvitation();
    },
    getPublicTopics() {
      return poolKit.public.getPublicTopics();
    },
    getStaticInfo() {
      baggage.has(ADDRESSES_BAGGAGE_KEY) ||
        Fail`no addresses. creator must 'publishAddresses' first`;
      const addresses: ContractRecord = baggage.get(ADDRESSES_BAGGAGE_KEY);
      return harden({
        [ADDRESSES_BAGGAGE_KEY]: addresses,
      });
    },
  });

  // ^^^ Define all kinds above this line. Keep remote calls below. vvv

  // NOTE: Using a ZCFMint is helpful for the usual reasons (
  // synchronous mint/burn, keeping assets out of contract vats, ...).
  // And there's just one pool, which suggests building it with zone.exo().
  //
  // But zone.exo() defines a kind and
  // all kinds have to be defined before any remote calls,
  // such as the one to the zoe vat as part of making a ZCFMint.
  //
  // So we use zone.exoClassKit above to define the liquidity pool kind
  // and pass the shareMint into the maker / init function.

  publishFeeConfig(storageNode, cachingMarshaller, feeConfig);

  const shareMint = await provideSingleton(
    zone.mapStore('mint'),
    'PoolShare',
    () =>
      zcf.makeZCFMint('PoolShares', AssetKind.NAT, {
        decimalPlaces: 6,
      }),
  );

  const poolKit = zone.makeOnce('Liquidity Pool kit', () =>
    makeLiquidityPoolKit(shareMint, privateArgs.poolMetricsNode),
  );

  const feedKit = zone.makeOnce('Feed Kit', () => makeFeedKit());

  // when() is OK here since this clearly resolves promptly.
  const [poolAccount, settlementAccount] = (await vowTools.when(
    vowTools.all([poolAccountV, settleAccountV]),
  )) as [
    HostInterface<OrchestrationAccount<{ chainId: 'agoric-any' }>>,
    HostInterface<OrchestrationAccount<{ chainId: 'agoric-any' }>>,
  ];
  trace('settlementAccount', settlementAccount);
  trace('poolAccount', poolAccount);
  const settlementAddress = await E(settlementAccount).getAddress();
  trace('settlementAddress', settlementAddress);

  const [_agoric, _noble, agToNoble] = await vowTools.when(
    chainHub.getChainsAndConnection('agoric', 'noble'),
  );
  const settlerKit = zone.makeOnce('settlerKit', () =>
    makeSettler({
      repayer: poolKit.repayer,
      sourceChannel: agToNoble.transferChannel.counterPartyChannelId,
      remoteDenom: 'uusdc',
      settlementAccount,
    }),
  );

  // we create a new Advancer on every upgrade. It does not contain precious state and its Noble ICA
  // access comes through the prepare scope. It all could since it's a singleton.
  // XXX delete `Advancer` that still may remain in zone after `update-settler-reference.core.js`
  const advancer = makeAdvancer({
    borrower: poolKit.borrower,
    notifier: settlerKit.notifier,
    poolAccount,
    settlementAddress,
  });

  // Connect evidence stream to advancer
  void observeIteration(subscribeEach(feedKit.public.getEvidenceSubscriber()), {
    updateState(evidenceWithRisk) {
      try {
        void advancer.handleTransactionEvent(evidenceWithRisk);
      } catch (err) {
        trace('🚨 Error handling transaction event', err);
      }
    },
  });

  await settlerKit.creator.monitorMintingDeposits();

  startForwardRetrier({
    forwardFunds,
    getForwardsToRetry: statusManager.getForwardsToRetry.bind(statusManager),
    log: trace,
    routeHealth,
    USDC,
  });

  return harden({ creatorFacet, publicFacet });
};
harden(contract);

/**
 * Zoe contract entry point. Supply USDC as the issuer and the orchestration
 * private arguments validated by {@link meta}; {@link contract} prepares the
 * pool and returns its public and creator facets on start or upgrade.
 * @see {@link https://docs.agoric.com/reference/zoe-api/zoe | Zoe contract startup API}
 */
export const start = withOrchestration(contract, {
  chainInfoValueShape: CosmosChainInfoShapeV1,
});
harden(start);

/** Start-function type used by deployment code and typed Zoe clients. */
export type FastUsdcSF = typeof start;
