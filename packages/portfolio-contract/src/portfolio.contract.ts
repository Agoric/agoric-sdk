/**
 * @file Creates and manages diversified stablecoin portfolios that can be rebalanced across different yield-generating protocols.
 * @see {@link contract}
 * @see {@link start}
 */
import { AmountMath, type Payment } from '@agoric/ertp';
import {
  fromTypedEntries,
  makeTracer,
  mustMatch,
  NonNullish,
  type ERemote,
  type Remote,
  type TypedPattern,
} from '@agoric/internal';
import type {
  Marshaller,
  StorageNode,
} from '@agoric/internal/src/lib-chainStorage.js';
import type { IBCConnectionInfo } from '@agoric/network/ibc';
import {
  ChainInfoShape,
  DenomDetailShape,
  OrchestrationPowersShape,
  registerChainsAndAssets,
  withOrchestration,
  type AccountId,
  type Bech32Address,
  type ChainInfo,
  type CosmosChainInfo,
  type Denom,
  type DenomAmount,
  type DenomDetail,
  type OrchestrationPowers,
  type OrchestrationTools,
} from '@agoric/orchestration';
import {
  isEvmAddressShape,
  parseAccountId,
  sameEvmAddress,
} from '@agoric/orchestration/src/utils/address.js';
import {
  PortfolioAutoFeaturesShape,
  type ChainTokenMetadata,
  type FlowConfig,
  type PortfolioAgentGrantee,
  type PortfolioAgentKey,
  type PortfolioGrantResult,
  type PortfolioPermissionsExt,
  type PortfolioPublicInvitationMaker,
  type PortfolioSetAutoFeaturesResult,
  type TargetAllocation,
} from '@agoric/portfolio-api';
import {
  AxelarChain,
  DEFAULT_FLOW_CONFIG,
  ExperimentalSwapShape,
  FlowConfigShape,
  PortfolioPlannerAgent,
  YieldProtocol,
} from '@agoric/portfolio-api/src/constants.js';
import { ChainTokenMetadataShape } from '@agoric/portfolio-api/src/type-guards.js';
import type { YmaxFullDomain } from '@agoric/portfolio-api/src/evm-wallet/eip712-messages.js';
import { portfolioPermissionsFromEIP712 } from '@agoric/portfolio-api/src/portfolio-permissions.js';
import type {
  PermitDetails,
  YmaxOperationDetails,
} from '@agoric/portfolio-api/src/evm-wallet/message-handler-helpers.js';
import type { PublicSubscribers } from '@agoric/smart-wallet/src/types.js';
import type { ContractMeta, Invitation, ZCF, ZCFSeat } from '@agoric/zoe';
import type { ResolvedPublicTopic } from '@agoric/zoe/src/contractSupport/topics.js';
import { InvitationShape } from '@agoric/zoe/src/typeGuards.js';
import type { Instance } from '@agoric/zoe/src/zoeService/types.js';
import type { Zone } from '@agoric/zone';
import { Fail, q } from '@endo/errors';
import { E, type ERef } from '@endo/far';
import { makeMarshal } from '@endo/marshal';
import type { CopyRecord, Passable } from '@endo/pass-style';
import { M, objectMap } from '@endo/patterns';
import type { Address as EvmAddress } from 'abitype';
import type { PortfolioDelegationClient } from './delegation.exo.ts';
import {
  prepareEVMWalletHandlerKit,
  type EVMPortfolioPowers,
} from './evm-wallet-handler.exo.ts';
import {
  makePortfolioObservationsVerifier,
  type PortfolioObservationsVerifier,
} from './observation-verifier.ts';
import { preparePlanner } from './planner.exo.ts';
import {
  makeValidateOpenMessageRepresentativeInfo,
  preparePortfolioKit,
  type PortfolioKit,
} from './portfolio.exo.ts';
import * as flows from './portfolio.flows.ts';
import { prepareResolverKit } from './resolver/resolver.exo.js';
import { PENDING_TXS_NODE_KEY } from './resolver/types.ts';
import { makeOfferArgsShapes } from './type-guards-steps.ts';
import {
  BeefyPoolPlaces,
  ERC4626PoolPlaces,
  makeProposalShapes,
  PoolPlaces,
  type EVMContractAddressesMap,
  type OfferArgsFor,
  type ProposalType,
  type StatusFor,
} from './type-guards.ts';

const trace = makeTracer('PortC');
const { fromEntries, keys } = Object;

const makeTransferChannels = (chainInfo: PortfolioPrivateArgs['chainInfo']) => {
  const { agoric, axelar, noble } = chainInfo as Record<
    string,
    CosmosChainInfo
  >;
  const { connections } = agoric;

  const nobleConn = connections![noble.chainId].transferChannel;
  let axelarConn: IBCConnectionInfo['transferChannel'] | undefined;
  if ('axelar' in chainInfo) {
    axelarConn = connections![axelar.chainId].transferChannel;
  } else {
    trace('⚠️ no axelar chainInfo; GMP not available', keys(chainInfo));
  }
  return harden({ noble: nobleConn, axelar: axelarConn });
};

export const makeEip155ChainIdToAxelarChain = (
  chainInfo: PortfolioPrivateArgs['chainInfo'],
) => {
  const chainIdToChainName: Record<`${number}`, AxelarChain> = {};
  for (const [name, info] of Object.entries(chainInfo)) {
    if (info.namespace === 'eip155') {
      if (!Object.hasOwn(AxelarChain, name)) {
        trace('⚠️ skipping non-Axelar EVM chain', name);
        continue;
      }
      chainIdToChainName[`${info.reference}`] = name as AxelarChain;
    }
  }
  return harden(chainIdToChainName);
};

/**
 * Reject a wind-down recovery account that `startWindDown` couldn't pay: it
 * must be an EVM account on a chain with a portfolio account.
 */
export const assertWindDownRecoveryAccount = (
  accountId: AccountId,
  chainIdToAxelarChain: ReturnType<typeof makeEip155ChainIdToAxelarChain>,
) => {
  const { namespace, reference, accountAddress } = parseAccountId(accountId);
  namespace === 'eip155' ||
    Fail`wind-down recovery account must be an eip155 account: ${q(accountId)}`;
  Object.hasOwn(chainIdToAxelarChain, reference) ||
    Fail`wind-down recovery account chain ${q(reference)} is not supported`;
  isEvmAddressShape(accountAddress) ||
    Fail`wind-down recovery account has a malformed address: ${q(accountId)}`;
};

const extractContractAddresses = <T extends keyof EVMContractAddresses>(
  chainIdToAxelarChain: ReturnType<typeof makeEip155ChainIdToAxelarChain>,
  contracts: EVMContractAddressesMap,
  key: T,
): Partial<Record<AxelarChain, AccountId>> => {
  const addresses = fromTypedEntries(
    Object.entries(chainIdToAxelarChain).flatMap(([chainId, chainName]) =>
      contracts[chainName][key]
        ? contracts[chainName][key].length > 2
          ? ([
              [
                chainName satisfies AxelarChain,
                `eip155:${chainId}:${contracts[chainName][key]}` satisfies AccountId,
              ],
            ] as const)
          : []
        : Fail`missing ${q(key)} address for chain ${q(chainName)}`,
    ),
  ) satisfies Partial<Record<AxelarChain, AccountId>>;
  return addresses;
};

/**
 * Reject pool addresses listed under a chain other than the pool's own.
 *
 * Steps look up pool addresses on the chain where they run. A pool listed under
 * another chain would let a step that reaches the pool from the wrong chain
 * call that address there, where it may be an unrelated contract.
 */
export const assertPoolAddressesOnOwnChain = (
  contracts: EVMContractAddressesMap,
): void => {
  for (const [chain, addresses] of Object.entries(contracts)) {
    const misplaced = keys(addresses).filter(
      key =>
        Object.hasOwn(PoolPlaces, key) &&
        PoolPlaces[key as keyof typeof PoolPlaces].chainName !== chain,
    );
    misplaced.length === 0 ||
      Fail`contracts for ${q(chain)} list pools of other chains: ${q(misplaced)}`;
  }
};

/**
 * The valid verifying contracts of signed observations, by EIP-155 chain ID:
 * the current remote account router of the chain.
 *
 * @param chainIdToAxelarChain
 * @param contracts
 */
const extractObservationVerifyingContracts = (
  chainIdToAxelarChain: ReturnType<typeof makeEip155ChainIdToAxelarChain>,
  contracts: EVMContractAddressesMap,
): Partial<Record<string, `0x${string}`>> =>
  fromTypedEntries(
    Object.entries(chainIdToAxelarChain).flatMap(([chainId, chainName]) => {
      const router = contracts[chainName].remoteAccountRouter;
      return router && router.length > 2 ? [[chainId, router] as const] : [];
    }),
  );

export const extractEvmRemoteAccountConfig = (
  chainIdToAxelarChain: ReturnType<typeof makeEip155ChainIdToAxelarChain>,
  contracts: EVMContractAddressesMap,
): StatusFor['contract']['evmRemoteAccountConfig'] | undefined => {
  let currentRouterAddresses: Partial<Record<AxelarChain, AccountId>>;
  try {
    currentRouterAddresses = extractContractAddresses(
      chainIdToAxelarChain,
      contracts,
      'remoteAccountRouter',
    );
  } catch (err) {
    trace('Router based evm accounts not configured', err);
    return undefined;
  }

  const factoryAddresses = extractContractAddresses(
    chainIdToAxelarChain,
    contracts,
    'remoteAccountFactory',
  );
  const remoteAccountImplementationAddresses = extractContractAddresses(
    chainIdToAxelarChain,
    contracts,
    'remoteAccountImplementation',
  );

  const missingFactoryAddresses = Object.keys(currentRouterAddresses).filter(
    chain => !(chain in factoryAddresses),
  );
  const missingImplementationAddresses = Object.keys(factoryAddresses).filter(
    chain => !(chain in remoteAccountImplementationAddresses),
  );

  missingFactoryAddresses.length === 0 ||
    Fail`Missing addresses from ${q('remoteAccountFactory')}: ${q(missingFactoryAddresses)}`;
  missingImplementationAddresses.length === 0 ||
    Fail`Missing addresses from ${q('remoteAccountImplementation')}: ${q(missingImplementationAddresses)}`;

  return {
    currentRouterAddresses,
    factoryAddresses,
    remoteAccountImplementationAddresses,
  };
};

const interfaceTODO = undefined;

const EVMContractAddressesShape: TypedPattern<EVMContractAddresses> =
  M.splitRecord(
    {
      aavePool: M.string(),
      compound: M.string(),
      depositFactory: M.string(),
      factory: M.string(), // legacy factory
      usdc: M.string(),
      permit2: M.string(),
      gateway: M.string(),
      gasService: M.string(),
    },
    {
      cctpRelayer: M.string(),
      remoteAccountFactory: M.string(),
      remoteAccountRouter: M.string(),
      remoteAccountImplementation: M.string(),
      oneInchRouter: M.string(),
      morphoBundler3: M.string(),
      morphoGeneralAdapter1: M.string(),
      universalRouter: M.string(),
    },
  );

export type AxelarConfig = {
  [chain in AxelarChain]: {
    /**
     * Axelar chain IDs differ between mainnet and testnet.
     * See [supported-chains-list.ts](https://github.com/axelarnetwork/axelarjs-sdk/blob/f84c8a21ad9685091002e24cac7001ed1cdac774/src/chains/supported-chains-list.ts)
     */
    axelarId: string;
    contracts: EVMContractAddresses;
  };
};

interface PostalService {
  getDepositFacet(addr: string): Promise<unknown>;
  deliverPayment(addr: string, pmt: Payment): Promise<void>;
}
type PostalServiceInstance = Instance<() => { publicFacet: PostalService }>;

const AxelarConfigPattern = M.splitRecord({
  axelarId: M.string(),
  chainInfo: ChainInfoShape,
  contracts: EVMContractAddressesShape,
});

export const AxelarConfigShape: TypedPattern<AxelarConfig> = M.splitRecord(
  fromEntries(
    keys(AxelarChain).map(chain => [chain, AxelarConfigPattern]),
  ) as Record<AxelarChain, typeof AxelarConfigPattern>,
);

export type BeefyContracts = {
  [K in keyof typeof BeefyPoolPlaces]: `0x${string}`;
};

export type ERC4626Contracts = {
  [K in keyof typeof ERC4626PoolPlaces]: `0x${string}`;
};

export type EVMContractAddresses = {
  aavePool: `0x${string}`;
  compound: `0x${string}`;
  depositFactory: `0x${string}`;
  factory: `0x${string}`;
  remoteAccountImplementation?: `0x${string}`;
  remoteAccountFactory?: `0x${string}`;
  remoteAccountRouter?: `0x${string}`;
  usdc: `0x${string}`;
  permit2: `0x${string}`;
  tokenMessenger: `0x${string}`;
  tokenMessengerV2?: `0x${string}`; // CCTPv2 TokenMessenger contract
  aaveUSDC: `0x${string}`;
  aaveRewardsController: `0x${string}`;
  compoundRewardsController: `0x${string}`;
  merkleDistributor?: `0x${string}`;
  gateway: `0x${string}`;
  gasService: `0x${string}`;
  cctpRelayer?: `0x${string}`;
  walletHelper: `0x${string}`;
  /** 1inch AggregationRouterV6; mainnet-only (1inch has no testnet support) */
  oneInchRouter?: `0x${string}`;
  /** Morpho's atomic minimum-price redemption path. */
  morphoBundler3?: `0x${string}`;
  morphoGeneralAdapter1?: `0x${string}`;
  /** Uniswap Universal Router supporting BALANCE_CHECK_ERC20. */
  universalRouter?: `0x${string}`;
} & Partial<BeefyContracts> &
  Partial<ERC4626Contracts>;

export type AxelarId = {
  [chain in AxelarChain]: string;
};

const EVMContractAddressesMapShape: TypedPattern<EVMContractAddressesMap> =
  M.splitRecord(
    fromEntries(
      keys(AxelarChain).map(chain => [chain, EVMContractAddressesShape]),
    ) as Record<AxelarChain, typeof EVMContractAddressesShape>,
  );

const AxelarIdsPattern = M.string();

const AxelarIdShape: TypedPattern<AxelarId> = M.splitRecord(
  fromEntries(keys(AxelarChain).map(chain => [chain, AxelarIdsPattern])),
);

export type GmpAddresses = {
  AXELAR_GMP: Bech32Address;
  AXELAR_GAS: Bech32Address;
};

const GmpAddressesShape: TypedPattern<GmpAddresses> = M.splitRecord({
  AXELAR_GMP: M.string(),
  AXELAR_GAS: M.string(),
});

const CONTRACT_FEATURE_PREFIX = 'features.';
const EXPERIMENTAL_SWAP_CONTRACT_FEATURE = `${CONTRACT_FEATURE_PREFIX}experimentalSwap`;
const contractFeatureArgShapes = harden({
  [`${CONTRACT_FEATURE_PREFIX}agenticPlanning`]: M.boolean(),
  [EXPERIMENTAL_SWAP_CONTRACT_FEATURE]: ExperimentalSwapShape,
  [`${CONTRACT_FEATURE_PREFIX}windDown`]: M.boolean(),
});

export type PortfolioPrivateArgs = OrchestrationPowers & {
  // XXX document required assets, chains
  assetInfo: [Denom, DenomDetail & { brandKey?: string }][];
  chainInfo: Record<string, ChainInfo>;
  marshaller: Remote<Marshaller>;
  storageNode: Remote<StorageNode>;
  axelarIds: AxelarId;
  contracts: EVMContractAddressesMap;
  walletBytecode: `0x${string}`;
  gmpAddresses: GmpAddresses;
  chainMetadata?: ChainTokenMetadata;
  defaultFlowConfig?: FlowConfig | null;
  'features.agenticPlanning'?: boolean;
  'features.experimentalSwap'?: boolean;
  /** Grant existing planner holders authority to unwind portfolios and pay EVM owners. */
  'features.windDown'?: boolean;
  /**
   * Full CAIP-10 EVM account (e.g. `eip155:42161:0x…`) that wind-down
   * `withdraw` flows pay for portfolios without an EVM owner, for off-chain
   * reimbursement. Without it, those portfolios can't be paid out.
   */
  windDownRecoveryAccount?: AccountId;
  // Keep new private args optional: seemingly small breaking changes in
  // startup configuration often turn out to be expensive across upgrade,
  // bootstrap, and test paths.
  // Production normally passes the postal-service instance and lets the
  // contract get its public facet from Zoe. Tests may pass the public facet
  // directly to avoid standing up a full Zoe-managed postal-service contract.
  postalService?: PostalService;
  postalServiceInstance?: PostalServiceInstance;
  /**
   * Address of the EOA of the observation service (the attestor), which signs
   * the portfolio observations that agent-submitted plans are checked
   * against. If absent (or a `0x` placeholder), any signed observations are
   * rejected.
   */
  observationAttestor?: `0x${string}`;
};

export const privateArgsShape: TypedPattern<PortfolioPrivateArgs> =
  M.splitRecord(
    {
      ...(OrchestrationPowersShape as CopyRecord),
      marshaller: M.remotable('marshaller'),
      storageNode: M.remotable('storageNode'),
      chainInfo: M.and(
        M.recordOf(M.string(), ChainInfoShape),
        M.splitRecord({ agoric: M.any(), noble: M.any() }),
      ),
      assetInfo: M.arrayOf([M.string(), DenomDetailShape]),
      axelarIds: AxelarIdShape,
      contracts: EVMContractAddressesMapShape,
      walletBytecode: M.string(),
      gmpAddresses: GmpAddressesShape,
    },
    {
      chainMetadata: ChainTokenMetadataShape,
      defaultFlowConfig: M.or(FlowConfigShape, M.null()),
      ...contractFeatureArgShapes,
      postalService: M.remotable('PostalService'),
      postalServiceInstance: M.remotable('PostalServiceInstance'),
      observationAttestor: M.string(),
      windDownRecoveryAccount: M.string(),
    },
    {},
  );

export const meta: ContractMeta<typeof start> = {
  // @ts-expect-error splitRecord loses the property keys
  privateArgsShape,
};
harden(meta);

const marshalData = makeMarshal(_ => Fail`data only`);

const publishMarshalled = (
  node: ERemote<StorageNode>,
  value: Passable,
): void => {
  const capData = marshalData.toCapData(harden(value));
  void E(node).setValue(JSON.stringify(capData));
};

const publishStatus = <K extends keyof StatusFor>(
  node: ERemote<StorageNode>,
  status: StatusFor[K],
) => {
  publishMarshalled(node, status);
};
export type PublishStatus = typeof publishStatus;

const contractFeatureArgNames = Object.keys(
  contractFeatureArgShapes,
) as (keyof typeof contractFeatureArgShapes)[];
const getContractFeatures = (privateArgs: PortfolioPrivateArgs) => {
  const defaults: Partial<
    Pick<PortfolioPrivateArgs, keyof typeof contractFeatureArgShapes>
  > = {
    [EXPERIMENTAL_SWAP_CONTRACT_FEATURE]:
      privateArgs.defaultFlowConfig?.features?.experimentalSwap,
  };
  const entries: [string, Passable][] = [];
  for (const name of contractFeatureArgNames) {
    const value = privateArgs[name] ?? defaults[name];
    if (value !== undefined) {
      entries.push([name.slice(CONTRACT_FEATURE_PREFIX.length), value]);
    }
  }
  return Object.fromEntries(entries);
};

// Until we find a need for on-chain subscribers, this stop-gap will do.
const inertSubscriber: ResolvedPublicTopic<never>['subscriber'] = {
  getUpdateSince() {
    assert.fail('use off-chain queries');
  },
  subscribeAfter() {
    assert.fail('use off-chain queries');
  },
};

/**
 * Portfolio contract implementation. Creates and manages diversified stablecoin portfolios
 * that can be rebalanced across different yield protocols.
 *
 * Portfolio holders can:
 * - Open portfolios
 * - Allocate capital across different yield protocols
 * - Rebalance positions between protocols via continuing invitations
 *
 * The contract orchestrates multi-chain operations to manage positions across
 * different {@link SupportedEVMChains} and {@link YieldProtocol}s.
 *
 * Each portfolio maintains independent {@link PortfolioKit} state with position tracking
 * and flow logging published to vstorage for external monitoring.
 * Rebalancing operations use automatic rollback on failures.
 *
 * @param zcf - Zoe Contract Facet for offer handling and seat management
 * @param privateArgs - Deployment configuration including chain/asset info and capabilities
 * @param zone - Durable storage zone for contract state persistence
 * @param tools - Orchestration tools for cross-chain operations and Zoe integration
 * @see {@link openPortfolio} for portfolio creation flow details
 * @see {@link executePlan} for position management flow details
 * @see {@link start}
 */
export const contract = async (
  zcf: ZCF,
  privateArgs: PortfolioPrivateArgs,
  zone: Zone,
  tools: OrchestrationTools,
) => {
  const {
    chainInfo,
    assetInfo,
    axelarIds,
    contracts,
    walletBytecode,
    storageNode,
    gmpAddresses,
    chainMetadata = {},
    timerService,
    defaultFlowConfig = DEFAULT_FLOW_CONFIG,
    postalService,
    postalServiceInstance,
    observationAttestor,
    windDownRecoveryAccount,
  } = privateArgs;
  const { brands } = zcf.getTerms();
  const { orchestrateAll, zoeTools, chainHub, vowTools } = tools;

  assert(brands.USDC, 'USDC missing from brands in terms');
  assert(brands.Fee, 'Fee missing from brands in terms');
  assertPoolAddressesOnOwnChain(contracts);

  // Only register chains and assets if chainHub is empty to avoid conflicts on restart
  if (chainHub.isEmpty()) {
    trace('chainHub:', Object.keys(chainInfo));
    registerChainsAndAssets(chainHub, brands, chainInfo, assetInfo);
  } else {
    trace('chainHub already populated, using existing entries');
  }

  // Extract transfer channel info synchronously
  const transferChannels = makeTransferChannels(chainInfo);
  const eip155ChainIdToAxelarChain = makeEip155ChainIdToAxelarChain(chainInfo);

  const evmRemoteAccountConfig = extractEvmRemoteAccountConfig(
    eip155ChainIdToAxelarChain,
    contracts,
  );

  // Reject a bad recovery account at startup rather than at payout time.
  windDownRecoveryAccount === undefined ||
    assertWindDownRecoveryAccount(
      windDownRecoveryAccount,
      eip155ChainIdToAxelarChain,
    );

  const proposalShapes = makeProposalShapes(brands.USDC, brands.Access);
  const offerArgsShapes = makeOfferArgsShapes(brands.USDC);

  const { cachingMarshaller } = tools;

  const contractFeatures = getContractFeatures(privateArgs);
  trace('privateArgs contract features:', contractFeatures);

  const resolverZone = zone.subZone('Resolver');
  const makeResolverKit = prepareResolverKit(resolverZone, zcf, {
    vowTools,
    pendingTxsNode: E(storageNode).makeChildNode(PENDING_TXS_NODE_KEY),
    marshaller: cachingMarshaller,
  });
  const {
    client: resolverClient,
    service: resolverService,
    invitationMakers: makeResolverInvitationMakers,
  } = resolverZone.makeOnce('resolverKit', () => makeResolverKit());

  /**
   * Helper to conditionally include FlowConfig argument.
   *
   * @param [config] FlowConfig or undefined.  Sentinel of null omits the argument.
   * @returns Argument tuple for spreading into flow call.
   */
  const flowCfg = (config?: FlowConfig | null): readonly [FlowConfig?] => {
    if (config === null) return [];
    return [config];
  };

  const { makeLCA } = orchestrateAll({ makeLCA: flows.makeLCA }, {});
  const contractAccountV = zone.makeOnce('contractAccountV', () => makeLCA());
  void vowTools.when(contractAccountV, acct => {
    const addr = acct.getAddress();

    const depositFactoryAddresses = extractContractAddresses(
      eip155ChainIdToAxelarChain,
      contracts,
      'depositFactory',
    );

    publishStatus(
      storageNode,
      harden({
        contractAccount: addr.value,
        depositFactoryAddresses,
        ...(evmRemoteAccountConfig ? { evmRemoteAccountConfig } : {}),
        ...(windDownRecoveryAccount && { windDownRecoveryAccount }),
      } satisfies StatusFor['contract']),
    );
    trace('published contractAccount', addr.value);
  });

  // As for contract addresses, `0x` is a placeholder for "not configured".
  // Only agent-supplied plans use signed observations. Keep delegation and
  // requests for plans from the existing planner available without this flag.
  const verifyPortfolioObservations: PortfolioObservationsVerifier =
    contractFeatures.agenticPlanning !== true
      ? async () => Fail`agentic planning is disabled`
      : observationAttestor && observationAttestor.length > 2
        ? makePortfolioObservationsVerifier({
            attestorAddress: observationAttestor,
            verifyingContracts: extractObservationVerifyingContracts(
              eip155ChainIdToAxelarChain,
              contracts,
            ),
            timerService,
          })
        : async () => Fail`no observation attestor configured`;

  const validateOpenMessageRepresentativeInfo =
    makeValidateOpenMessageRepresentativeInfo(
      eip155ChainIdToAxelarChain,
      contracts,
    );

  const ctx1: flows.PortfolioInstanceContext = {
    zoeTools: zoeTools as any, // XXX Guest...
    usdc: {
      brand: brands.USDC,
      denom: NonNullish(
        chainHub.getDenom(brands.USDC),
        'no denom for USDC brand',
      ),
    },
    gmpFeeInfo: {
      brand: brands.Fee,
      denom: NonNullish(
        chainHub.getDenom(brands.Fee),
        'no denom for Fee brand',
      ),
    },
    axelarIds,
    contracts,
    chainMetadata,
    walletBytecode,
    gmpAddresses,
    resolverClient,
    inertSubscriber,
    contractAccount: contractAccountV as any, // XXX Guest...
    transferChannels,
    eip155ChainIdToAxelarChain,
  };

  // We wrap all the orchFns1 (and orchFns2) to have replaying flows omit the
  // `config` argument (which defaults to the original, pre-progressTracker
  // behavior), but newly-invoked flows get `config = defaultFlowConfig`.
  //
  // Create executePlan flow first - needed by preparePortfolioKit.
  // `rebalance` is a tombstone (AGO-1394); it stays registered because
  // async-flow requires every previously registered flow across upgrades.
  const orchFns1 = orchestrateAll(
    {
      executePlan: flows.executePlan,
      rebalance: flows.rebalance,
    },
    ctx1,
  );
  const executePlan: typeof orchFns1.executePlan = (
    seat,
    offerArgs,
    pKit,
    flowDetail,
    startedFlow,
    config = defaultFlowConfig,
    options?,
  ) =>
    orchFns1.executePlan(
      seat,
      offerArgs,
      pKit,
      flowDetail,
      startedFlow,
      ...flowCfg(config),
      options,
    );
  // unused but must be defined for upgrade
  const { parseInboundTransfer: _obsolete } = orchestrateAll(
    { parseInboundTransfer: flows.parseInboundTransfer },
    ctx1,
  );

  /**
   * Distinct context for POLA to only provide resolverService
   * where required.
   */
  const txfrCtx: flows.OnTransferContext = {
    resolverService,
    transferChannels,
  };
  const { onAgoricTransfer } = orchestrateAll(
    {
      onAgoricTransfer: flows.onAgoricTransfer,
    },
    txfrCtx,
  );

  /**
   * Each portfolio's kit, as of its creation: facets added to the kind by
   * later upgrades are missing from older entries. Only `manager` has
   * existed since the first release.
   */
  const portfolios = zone.mapStore<
    number,
    Pick<PortfolioKit, 'manager'> & Partial<PortfolioKit>
  >('portfolios');
  /** Get a portfolio's kit, with all of its current facets. */
  const getPortfolio = (id: number): PortfolioKit =>
    portfolios.get(id).manager.getKit();

  const plannerDelegations = zone.mapStore<
    PortfolioKit['planner'],
    PortfolioDelegationClient
  >('plannerDelegations', {
    keyShape: M.remotable('Portfolio planner'),
    valueShape: M.remotable('PortfolioDelegationClient'),
  });
  const setPlannerDelegation = (
    portfolioPlanner: PortfolioKit['planner'],
    client: PortfolioDelegationClient,
  ): void => {
    if (plannerDelegations.has(portfolioPlanner)) {
      plannerDelegations.set(portfolioPlanner, client);
    } else {
      plannerDelegations.init(portfolioPlanner, client);
    }
  };
  const getPlannerDelegation = (
    portfolioPlanner: PortfolioKit['planner'],
  ): PortfolioDelegationClient | undefined => {
    if (!plannerDelegations.has(portfolioPlanner)) {
      return undefined;
    }
    return plannerDelegations.get(portfolioPlanner);
  };

  const postalServiceP: ERef<PostalService> | undefined = postalServiceInstance
    ? E(zcf.getZoeService()).getPublicFacet(postalServiceInstance)
    : postalService;

  /**
   * Sets a delegation for the planner, or delivers it to an agoric address as an invitation.
   *
   * Mint a delegation invitation for one portfolio and deliver it to `grantee`.
   * The grantee redeems it once and saves the resulting wallet-store entry
   * for later `invokeEntry` calls. Reachable only via `evmHandler.grant`,
   * which requires the caller to already hold the per-portfolio evmHandler
   * facet — i.e., the per-wallet `wallet.portfolios.get(id)` lookup has
   * already authorized the signer as the portfolio's owner.
   */
  const deliverDelegation = async (
    client: PortfolioDelegationClient,
    portfolioId: number,
    agentId: number,
    grantee: PortfolioAgentGrantee,
    permissions: PortfolioPermissionsExt,
  ): Promise<void> => {
    if (grantee === PortfolioPlannerAgent) {
      const planner = getPortfolio(portfolioId)!.planner;
      setPlannerDelegation(planner, client);
      return;
    }

    const ps =
      postalServiceP || Fail`postal service not configured in private args`;
    const invitation = await zcf.makeInvitation(
      (seat: ZCFSeat) => {
        seat.exit();
        return client;
      },
      'portfolioMandate',
      harden({
        portfolioId,
        agentId: `agent${agentId}` satisfies PortfolioAgentKey,
        permissions,
      }),
    );
    await E(ps).deliverPayment(grantee, invitation);
  };

  // Shared by all flows without a user seat. Exited once, on first
  // incarnation, so no payout can ever be routed into it.
  const inertSeat = zone.makeOnce('inertSeat', () => {
    const { zcfSeat } = zcf.makeEmptySeatKit();
    zcfSeat.exit();
    return zcfSeat;
  });

  const makePortfolioKit = preparePortfolioKit(zone, {
    zcf,
    inertSeat,
    vowTools,
    executePlan,
    onAgoricTransfer,
    proposalShapes,
    offerArgsShapes,
    transferChannels,
    walletBytecode,
    portfoliosNode: E(storageNode).makeChildNode('portfolios'),
    marshaller: cachingMarshaller,
    usdcBrand: brands.USDC,
    agoricUsdcDenom: ctx1.usdc.denom,
    eip155ChainIdToAxelarChain,
    contracts,
    deliverDelegation,
    verifyPortfolioObservations,
    timerService,
    windDown:
      contractFeatures.windDown === true
        ? {
            config: {
              ...defaultFlowConfig,
              features: {
                ...defaultFlowConfig?.features,
                experimentalSwap: true,
              },
            },
            recoveryAccountId: windDownRecoveryAccount,
          }
        : undefined,
  });

  /**
   * Generate sequential portfolio IDs while keeping the portfolios collection private.
   * Each portfolio kit only gets access to its own state, not the full collection.
   *
   * NB: this assumes portfolios are never deleted; if deletion is added,
   * a more robust ID generation strategy will be needed.
   */
  const makeNextPortfolioKit = (opts?: { sourceAccountId?: AccountId }) => {
    const portfolioId = portfolios.getSize();
    const kit = makePortfolioKit({ portfolioId, ...opts });
    portfolios.init(portfolioId, kit);
    return kit;
  };

  // As per orchFns1, we wrap orchFns2 to have replaying flows omit the `config`
  // argument (which defaults to the original, pre-progressTracker behavior),
  // but newly-invoked flows get `config = defaultFlowConfig`.
  //
  // Create openPortfolio flow with makePortfolioKit - circular dependency
  // avoided
  const orchFns2 = orchestrateAll(
    {
      openPortfolio: flows.openPortfolio,
      openPortfolioFromPermit2: flows.openPortfolioFromPermit2,
    },
    {
      ...ctx1,
      // Older name maintained for upgrade compatibility
      makePortfolioKit: makeNextPortfolioKit as any, // XXX Guest...
      inertSubscriber,
    },
  );
  const openPortfolio: typeof orchFns2.openPortfolio = (
    seat,
    offerArgs,
    kit,
    config = defaultFlowConfig,
  ) =>
    orchFns2.openPortfolio(seat, offerArgs, kit, {
      ...config,
      explicitStartFlow: true,
    });

  const usedAccessTokens = zone.makeOnce(
    'usedAccessTokens',
    () => zcf.makeEmptySeatKit().zcfSeat,
  );
  // Access token gating has been removed; if provided, consume one for backward compatibility.
  const consumeAccessToken = brands.Access
    ? (seat: ZCFSeat) => {
        const { Access: offeredAccess } = seat.getProposal()
          .give as ProposalType['openPortfolio']['give'];
        if (!offeredAccess) return;
        const Access = AmountMath.make(brands.Access, 1n);
        zcf.atomicRearrange(harden([[seat, usedAccessTokens, { Access }]]));
      }
    : () => {};

  const publicFacet = zone.exo('PortfolioPub', interfaceTODO, {
    /**
     * Make an invitation to open a new portfolio.
     *
     * Portfolio holders may provide funds to create a portfolio
     * that can allocate capital across different {@link YieldProtocol}s.
     * The resulting portfolio can be rebalanced via continuing invitations.
     *
     * @see {@link ProposalType.openPortfolio} for proposal structure.
     *   Access token, if present in terms, is accepted but not required.
     *
     * @see {@link OfferArgsFor.openPortfolio} for offer arguments
     * @see {@link openPortfolio} for the underlying flow implementation
     * @see {@link executePlan} for position management flow details
     */
    makeOpenPortfolioInvitation() {
      trace('makeOpenPortfolioInvitation');
      return zcf.makeInvitation(
        async (seat, offerArgs) => {
          mustMatch(offerArgs, offerArgsShapes.openPortfolio);
          await null;
          consumeAccessToken(seat);

          const kit = makeNextPortfolioKit();

          const publicSubscribers: PublicSubscribers = {
            portfolio: {
              description: 'Portfolio',
              // getStoragePath() is a vow for async flow membrane but we know it will resolve promptly
              storagePath: await vowTools.asPromise(
                kit.reader.getStoragePath(),
              ),
              subscriber: null as any,
            },
          };
          // This flow does its own error handling and always exits the seat
          void openPortfolio(
            seat,
            offerArgs,
            // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- sensitive to build order
            // @ts-ignore XXX Guest...
            kit,
          );
          // Return immediately to avoid blocking on transfers the flow may initiate
          return harden({
            invitationMakers: kit.invitationMakers,
            publicSubscribers,
          });
        },
        'openPortfolio',
        undefined,
        proposalShapes.openPortfolio,
      );
    },
  } satisfies Record<PortfolioPublicInvitationMaker, any> & ThisType<any>);

  /**
   * Powers reserved for the EVM wallet handler, which only invokes them for
   * EIP-712 messages whose signer it verified. Kept off the public facet so
   * nobody else can open a portfolio with an unverified `sourceAccountId`.
   */
  const evmPortfolioPowers = zone.exo('EVMPortfolioPowers', interfaceTODO, {
    /**
     * Open a portfolio for EVM users with a signed Permit2 deposit.
     *
     * If `data` includes `grantee`, this also performs the combined
     * open+grant flow: delegate control to that Agoric address in the same
     * signed message, reusing the same authorization and validation as a
     * standalone `grant()`.
     *
     * Ordering guarantee: a rejected combined grant preflight aborts before
     * the portfolio kit is allocated or the funding flow starts, so no
     * portfolio shell is published and no deposit is pulled. Funding is still
     * fire-and-forget, so a later funding failure can leave a delegated-but-
     * unfunded portfolio.
     *
     * @returns storagePath (vstorage) and evmHandler facet
     *
     * @see {@link openPortfolio} for the flow implementation
     */
    async openPortfolioFromEVM(
      data:
        | YmaxOperationDetails<'OpenPortfolio'>['data']
        | YmaxOperationDetails<'OpenPortfolioWithAutoFeatures'>['data']
        | YmaxOperationDetails<'OpenPortfolioWithGrant'>['data'],
      permitDetails: PermitDetails,
    ): Promise<{
      storagePath: string;
      evmHandler: PortfolioKit['evmHandler'];
      grantResult?: PortfolioGrantResult;
      autoFeaturesResult?: PortfolioSetAutoFeaturesResult;
    }> {
      validateOpenMessageRepresentativeInfo(
        permitDetails.chainId,
        permitDetails.spender,
      );

      // XXX: validate instruments
      const targetAllocation: TargetAllocation = Object.fromEntries(
        data.allocations.map(({ instrument, portion }) => [
          instrument,
          portion,
        ]),
      );

      const fromChain =
        eip155ChainIdToAxelarChain[`${Number(permitDetails.chainId)}`];
      if (!fromChain) {
        throw Fail`no Axelar chain for EIP-155 chainId ${q(permitDetails.chainId)}`;
      }
      sameEvmAddress(permitDetails.token, contracts[fromChain].usdc) ||
        Fail`permit2 token address ${q(permitDetails.token)} does not match usdc contract address ${q(contracts[fromChain].usdc)} for chain ${q(fromChain)}`;
      const amount = AmountMath.make(brands.USDC, permitDetails.amount);
      const grantee =
        'grantee' in data && data.grantee !== undefined
          ? data.grantee
          : undefined;
      const features =
        'features' in data && data.features !== undefined
          ? data.features
          : undefined;

      // Validate the nested permission/feature records before any preflight
      // or portfolio allocation below. `grant()`/`setAutoFeatures()` already
      // enforce these shapes, but only after `makeNextPortfolioKit()` has
      // allocated a persistent kit -- validating here first keeps a
      // combined open+grant/setAutoFeatures message carrying an
      // unrecognized permission/feature key (kept, not dropped, per
      // AGO-1131) from leaving an orphaned shell.
      if (features !== undefined) {
        mustMatch(features, PortfolioAutoFeaturesShape);
      }
      const granteePermissions = grantee
        ? portfolioPermissionsFromEIP712(grantee.permissions)
        : undefined;

      await null;
      if (grantee) {
        // Preflight the smart wallet depositFacet before allocating a
        // portfolio ID. `grant()` will still deliver the invitation below, but
        // this keeps an unregistered grantee from leaving an orphaned shell.
        const ps =
          postalServiceP || Fail`postal service not configured in private args`;
        await E(ps).getDepositFacet(grantee.address);
      }

      // Store the authenticated source EVM account in CAIP-10 format
      const sourceAccountId =
        `eip155:${permitDetails.chainId}:${permitDetails.permit2Payload.owner.toLowerCase()}` as AccountId;
      const kit = makeNextPortfolioKit({ sourceAccountId });

      let autoFeaturesResult: PortfolioSetAutoFeaturesResult | undefined;
      if (features !== undefined) {
        // setAutoFeatures is promptly resolved
        autoFeaturesResult = await vowTools.asPromise(
          kit.evmHandler.setAutoFeatures(features),
        );
      }
      let grantResult: PortfolioGrantResult | undefined;
      if (grantee) {
        // `grant()` already enforces the shared auth and permission checks.
        // `asPromise()` is safe because grant delivery is prompt: it hands the
        // invitation to an already-provisioned smart wallet via
        // `deliverDelegation` / `NamesByAddress`, so success resolves promptly
        // and an unregistered grantee rejects promptly too.
        grantResult = await vowTools.asPromise(
          // cast from EIP-712 string to agoric1 Bech32 address, as in the
          // standalone Grant handler; the string is looked up in NamesByAddress.
          kit.evmHandler.grant(
            grantee.address as Bech32Address,
            granteePermissions ?? Fail`missing grantee permissions`,
          ),
        );
      }

      void orchFns2.openPortfolio(
        inertSeat,
        { targetAllocation },
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- sensitive to build order
        // @ts-ignore XXX Guest...
        kit,
        {
          features: {
            useProgressTracker: true,
          },
        },
        { fromChain, permitDetails, amount },
      );
      const storagePath = await vowTools.asPromise(kit.reader.getStoragePath());
      return harden({
        storagePath,
        evmHandler: kit.evmHandler,
        ...(autoFeaturesResult && { autoFeaturesResult }),
        ...(grantResult && { grantResult }),
      });
    },
    async validateEVMMessageDomain(
      domain: YmaxFullDomain,
      portfolio?: Remote<PortfolioKit['evmHandler']>,
    ) {
      await null;
      if (portfolio) {
        await E(portfolio).validateRepresentativeInfo(
          domain.chainId,
          domain.verifyingContract,
        );
      } else {
        validateOpenMessageRepresentativeInfo(
          domain.chainId,
          domain.verifyingContract,
        );
      }
    },
    /**
     * Complete the pending transfer of a portfolio from its Agoric owner to
     * `signer`, who signed an `AcceptOwnership` message for it in `domain`.
     *
     * @returns the portfolio's evmHandler, for the new owner's wallet
     */
    async completeOwnershipTransfer(
      portfolioId: bigint,
      signer: EvmAddress,
      domain: YmaxFullDomain,
    ): Promise<PortfolioKit['evmHandler']> {
      const id = Number(portfolioId);
      const kit = portfolios.has(id)
        ? getPortfolio(id)
        : Fail`no portfolio${q(id)}`;
      // Also checks that the domain chain is supported. The portfolio id
      // alone does not tell ymax instances apart; the verifying contract does.
      kit.evmHandler.validateRepresentativeInfo(
        domain.chainId,
        domain.verifyingContract,
      );
      // Resolves promptly
      const { absValue: now } = await E(timerService).getCurrentTimestamp();
      return kit.ownerTransfer.complete(signer, BigInt(domain.chainId), now);
    },
  } satisfies EVMPortfolioPowers);

  const prepareResultOnlyInvitation = <R>(
    description: string,
    makeResult: () => R,
  ): (() => Promise<Invitation<R>>) => {
    const makeResultOnlyInvitation = () => {
      trace('makeResultOnlyInvitation', description);
      return zcf.makeInvitation((seat: ZCFSeat) => {
        seat.exit();
        return makeResult();
      }, description);
    };
    return makeResultOnlyInvitation;
  };

  const makeResolverInvitation = prepareResultOnlyInvitation('resolver', () =>
    harden({ invitationMakers: makeResolverInvitationMakers }),
  );

  const makePlanner = preparePlanner(zone.subZone('planner'), {
    getPortfolioPlanner: id => getPortfolio(id).planner,
    getPlannerDelegation,
    shapes: offerArgsShapes,
  });

  const makePlannerInvitation = prepareResultOnlyInvitation('planner', () =>
    makePlanner(),
  );

  const permit2Addresses = objectMap(
    eip155ChainIdToAxelarChain,
    chainName => contracts[chainName].permit2,
  );

  const { makeEVMWalletMessageHandler } = prepareEVMWalletHandlerKit(
    zone.subZone('evmWalletHandler'),
    {
      storageNode: E(storageNode).makeChildNode('evmWallets'),
      vowTools,
      timerService,
      evmPortfolioPowers,
      publishStatus,
      permit2Addresses,
    },
  );

  const makeEVMWalletHandlerInvitation = prepareResultOnlyInvitation(
    'evmWalletHandler',
    () => makeEVMWalletMessageHandler(),
  );

  const creatorFacet = zone.exo(
    'PortfolioAdmin',
    M.interface('PortfolioAdmin', {
      makeResolverInvitation: M.callWhen().returns(InvitationShape),
      deliverResolverInvitation: M.callWhen(
        M.string(),
        M.remotable('Instance'),
      ).returns(),
      makePlannerInvitation: M.callWhen().returns(InvitationShape),
      deliverPlannerInvitation: M.callWhen(
        M.string(),
        M.remotable('Instance'),
      ).returns(),
      makeEVMWalletHandlerInvitation: M.callWhen().returns(InvitationShape),
      deliverEVMWalletHandlerInvitation: M.callWhen(
        M.string(),
        M.remotable('Instance'),
      ).returns(),
      withdrawFees: M.callWhen(M.string())
        .optional(M.record())
        .returns(M.record()),
    }),
    {
      makeResolverInvitation() {
        return makeResolverInvitation();
      },
      async deliverResolverInvitation(
        address: string,
        instancePS: Instance<() => { publicFacet: PostalService }>,
      ) {
        const zoe = zcf.getZoeService();
        const pfP = E(zoe).getPublicFacet(instancePS);
        const invitation = await makeResolverInvitation();
        trace('made resolver invitation', invitation);
        await E(pfP).deliverPayment(address, invitation);
        trace('delivered resolver invitation');
      },
      makePlannerInvitation() {
        return makePlannerInvitation();
      },
      /**
       * Make and deliver a planner invitation to the specified address.
       *
       * Note: Contract handles delivery due to wallet DSL limitations - see CONTRIBUTING.md
       * section "Invitation Delivery Limitations in the Wallet Action DSL" for architectural context.
       *
       * @param address - Agoric address where to deliver the planner invitation
       * @param instancePS - Postal service instance for delivery
       */
      async deliverPlannerInvitation(
        address: string,
        instancePS: Instance<() => { publicFacet: PostalService }>,
      ) {
        trace('deliverPlannerInvitation', address, instancePS);
        const zoe = zcf.getZoeService();
        const pfP = E(zoe).getPublicFacet(instancePS);
        const invitation = await makePlannerInvitation();
        trace('made planner invitation', invitation);
        await E(pfP).deliverPayment(address, invitation);
        trace('delivered planner invitation');
      },
      makeEVMWalletHandlerInvitation() {
        return makeEVMWalletHandlerInvitation();
      },
      /**
       * @param address - Agoric address where to deliver the invitation
       * @param instancePS - Postal service instance for delivery
       */
      async deliverEVMWalletHandlerInvitation(
        address: string,
        instancePS: Instance<() => { publicFacet: PostalService }>,
      ) {
        trace('deliverEVMWalletHandlerInvitation');
        const zoe = zcf.getZoeService();
        const pfP = E(zoe).getPublicFacet(instancePS);
        const invitation = await makeEVMWalletHandlerInvitation();
        trace('made EVM wallet handler invitation', invitation);
        await E(pfP).deliverPayment(address, invitation);
        trace('delivered EVM wallet handler invitation');
      },
      /**
       * Withdraw from contractAccount; for example, before terminating the contract
       *
       * @param toAccount
       * @param optAmount - defaults to BLD balance
       */
      async withdrawFees(toAccount: AccountId, optAmount?: DenomAmount) {
        const traceWithdraw = trace.sub('withdrawFees');
        traceWithdraw('to', toAccount);
        // LCA operations are prompt
        const { when } = vowTools;
        const acct = await when(contractAccountV);
        const amount = await (optAmount || when(acct.getBalance('ubld')));
        traceWithdraw('amount', amount);
        await when(acct.send(toAccount, amount));
        traceWithdraw({ amount, from: acct.getAddress().value, toAccount });
        return amount;
      },
    },
  );

  publishStatus(E(storageNode).makeChildNode('features'), contractFeatures);
  return { creatorFacet, publicFacet };
};
harden(contract);

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const keepDocsTypesImported:
  | undefined
  | YieldProtocol
  | OfferArgsFor
  | PortfolioKit
  | ProposalType = undefined;

/**
 * @see {@link contract}
 * @see @agoric/orchestration
 */
export const start = withOrchestration(contract);
harden(start);
