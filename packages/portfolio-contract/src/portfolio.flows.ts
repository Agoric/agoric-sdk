/**
 * @file Portfolio orchestration flows for lifecycle and plan execution.
 *
 * @see {openPortfolio}
 * @see {executePlan}
 */

import type { GuestInterface } from '@agoric/async-flow';
import { VaultType } from '@agoric/cosmic-proto/noble/dollar/vaults/v1/vaults.js';
import { type Brand, type NatAmount } from '@agoric/ertp';
import {
  deeplyFulfilledObject,
  fromTypedEntries,
  makeTracer,
  objectMap,
  partialMap,
  typedEntries,
  type TraceLogger,
} from '@agoric/internal';
import type {
  AccountId,
  BaseChainInfo,
  CosmosChainAddress,
  Denom,
  DenomAmount,
  Chain,
  OrchestrationAccount,
  OrchestrationFlow,
  OrchestrationOptions,
  Orchestrator,
  ProgressTracker,
  TrafficEntry,
} from '@agoric/orchestration';
import type { IBCConnectionInfo } from '@agoric/network/ibc';
import {
  coerceAccountId,
  parseAccountId,
  sameEvmAddress,
} from '@agoric/orchestration/src/utils/address.js';
import { progressTrackerAsyncFlowUtils } from '@agoric/orchestration/src/utils/progress.js';
import type { ZoeTools } from '@agoric/orchestration/src/utils/zoe-tools.js';
import {
  TxType,
  type ChainTokenMetadata,
  type ClaimRewardsSelector,
  type FlowConfig,
  type FlowErrors,
  type FlowFeatures,
  type FlowStatus,
  type FlowStep,
  type FundsFlowPlan,
  type OpenPortfolioInitiatingOperation,
  type TrafficReport,
  type TxId,
  type TxPhase,
} from '@agoric/portfolio-api';
import {
  AxelarChain,
  SupportedChain,
  type YieldProtocol,
} from '@agoric/portfolio-api/src/constants.js';
import type { PermitDetails } from '@agoric/portfolio-api/src/evm-wallet/message-handler-helpers.js';
import {
  chainOf,
  isERC4626MorphoInstrumentId,
} from '@agoric/portfolio-api/src/places.js';
import type { PublicSubscribers } from '@agoric/smart-wallet/src/types.js';
import type { VTransferIBCEvent } from '@agoric/vats';
import type { EVow } from '@agoric/vow';
import type { ZCFSeat } from '@agoric/zoe';
import type { ResolvedPublicTopic } from '@agoric/zoe/src/contractSupport/topics.js';
import { assert, Fail, q } from '@endo/errors';
import { makeMarshal } from '@endo/marshal';
import {
  getPrincipalWithdrawalProtocol,
  hasMinimumRedemptionContracts,
} from './principal-withdrawal.ts';
import type { RegisterAccountMemo } from './noble-fwd-calc.js';
import type { AxelarId, GmpAddresses } from './portfolio.contract.ts';
import type {
  AccountInfo,
  AccountInfoFor,
  PortfolioKit,
  FlowPlanResult,
  ResolvedFlowPlan,
} from './portfolio.exo.ts';
import type { BoundStep } from './delegation-limits.ts';
import {
  assertRewardBinding,
  summarizeRewardStep,
  type ClaimBoundStep,
  type GetEvmContracts,
} from './reward-bindings.ts';
import {
  AaveProtocol,
  BeefyProtocol,
  CCTP,
  CCTPfromEVM,
  CCTPv2,
  CompoundProtocol,
  ERC4626Protocol,
  provideEVMAccount,
  sendGMPContractCall,
  sendPermit2GMP,
  claimMerklRewards,
  swapRewardToStable,
  type EVMContext,
  type GMPAccountStatus,
} from './pos-evm.flows.ts';
import { provideEVMAccountWithPermit as provideEVMLegacyAccountWithPermit } from './axelar-gmp-legacy.flows.ts';
import { provideEVMAccountWithPermit as provideEVMRoutedAccountWithPermit } from './axelar-gmp-router.flows.ts';

import { makeEvmAbiCallBatch } from './evm-facade.ts';
import { vetInstrumentAccountChain } from './flow-plan-places.ts';
import { erc20ABI } from './interfaces/erc20.ts';
import {
  agoricToNoble,
  nobleToAgoric,
  protocolUSDN,
} from './pos-usdn.flows.ts';
import type { Position } from './pos.exo.ts';
import type { ResolverKit } from './resolver/resolver.exo.js';
import { fullOrder, runJob, type Job } from './schedule-order.ts';
import {
  getChainNameOfPlaceRef,
  getDepositChainOfPlaceRef,
  getKeywordOfPlaceRef,
  getWithdrawChainOfPlaceRef,
  type AssetPlaceRef,
  type MovementDesc,
  type LegacyOfferPlan,
  type OfferArgsFor,
} from './type-guards-steps.ts';
import {
  PoolPlaces,
  type EVMContractAddressesMap,
  type FlowDetail,
  type PoolKey,
  type ProposalType,
} from './type-guards.ts';
import { appendTxIds } from './utils/traffic.ts';

const { keys, fromEntries } = Object;
const { reduceProgressReports } = progressTrackerAsyncFlowUtils;

export type LocalAccount = OrchestrationAccount<{ chainId: 'agoric-any' }>;
export type NobleAccount = OrchestrationAccount<{ chainId: 'noble-any' }>;

const SETUP_STEP = 0;

export type PortfolioInstanceContext = {
  axelarIds: AxelarId;
  contracts: EVMContractAddressesMap;
  chainMetadata: ChainTokenMetadata;
  walletBytecode: `0x${string}`;
  gmpAddresses: GmpAddresses;
  usdc: { brand: Brand<'nat'>; denom: Denom };
  gmpFeeInfo: { brand: Brand<'nat'>; denom: Denom };
  inertSubscriber: GuestInterface<ResolvedPublicTopic<never>['subscriber']>;
  zoeTools: GuestInterface<ZoeTools>;
  resolverClient: GuestInterface<ResolverKit['client']>;
  contractAccount: Promise<OrchestrationAccount<{ chainId: 'agoric-any' }>>;
  transferChannels: {
    noble: IBCConnectionInfo['transferChannel'];
    axelar?: IBCConnectionInfo['transferChannel'];
  };
  eip155ChainIdToAxelarChain: Record<`${number}`, AxelarChain>;
};

type PortfolioBootstrapContext = PortfolioInstanceContext & {
  makePortfolioKit: () => GuestInterface<PortfolioKit>;
};

type PortfolioStartedFlow = ReturnType<
  GuestInterface<PortfolioKit>['manager']['startFlow']
>;

type EVMAccounts = Partial<Record<AxelarChain, GMPAccountStatus>>;
type AccountsByChain = {
  agoric: AccountInfoFor['agoric'];
  noble?: AccountInfoFor['noble'];
} & EVMAccounts;

type AssetMovement = FlowStep & {
  apply: (
    accounts: AccountsByChain,
    tracer: TraceLogger,
    ...optsArgs: [OrchestrationOptions?]
  ) => Promise<{ srcPos?: Position; destPos?: Position }>;
};

const moveStatus = ({ apply: _a, ...data }: AssetMovement): FlowStep => data;
const errmsg = (err: unknown): string => {
  if (typeof err === 'string') return err;
  if (err !== null && typeof err === 'object' && 'message' in err) {
    return `${err.message}`;
  }
  return `${q(err)}`;
};

export type TransportDetail<
  How extends string,
  S extends SupportedChain,
  D extends SupportedChain,
  CTX = unknown,
> = {
  how: How;
  connections: { src: S; dest: D }[];
  apply: (
    ctx: CTX,
    amount: NatAmount,
    src: AccountInfoFor[S],
    dest: AccountInfoFor[D],
    ...optsArgs: [OrchestrationOptions?]
  ) => Promise<void>;
};

export type ProtocolDetail<
  P extends YieldProtocol,
  C extends SupportedChain,
  CTX = unknown,
> = {
  protocol: P;
  chains: C[];
  supply: (
    ctx: CTX,
    amount: NatAmount,
    src: AccountInfoFor[C],
    ...optsArgs: [OrchestrationOptions?]
  ) => Promise<void>;
  withdraw: (
    ctx: CTX,
    amount: NatAmount,
    dest: AccountInfoFor[C],
    ...optsArgs: [OrchestrationOptions?]
  ) => Promise<void>;
  /** Withdraw all principal, atomically enforcing a minimum payout. */
  withdrawMax?: (
    ctx: CTX,
    minimumProceeds: bigint,
    dest: AccountInfoFor[C],
    ...optsArgs: [OrchestrationOptions?]
  ) => Promise<void>;
  /** Redeem a raw share quantity into the position's chain account. */
  redeem?: (
    ctx: CTX,
    shares: bigint,
    dest: AccountInfoFor[C],
    minimumProceeds: bigint,
    ...optsArgs: [OrchestrationOptions?]
  ) => Promise<void>;
  claimRewards?: (
    ctx: CTX,
    dest: AccountInfoFor[C],
    claim: ClaimBoundStep,
    ...optsArgs: [OrchestrationOptions?]
  ) => Promise<void>;
};

const { min } = Math;
const { toCapData } = makeMarshal(undefined, undefined, {
  serializeBodyFormat: 'smallcaps',
});

/**
 * Deeply compares two serializable (smallcaps) values for equality.
 *
 * @param a - first value
 * @param b - second value
 * @returns true if a and b are deeply equal (naive implementation)
 */
const deepEqual = (a: any, b: any): boolean =>
  toCapData(harden(a)).body === toCapData(harden(b)).body;

type FlowStepPowers = {
  createPendingTx: ResolverKit['client']['createPendingTx'];
  updateTxMeta: ResolverKit['client']['updateTxMeta'];
  updatePhase: (txIds: TxId[]) => void;
};

export type ExecutePlanOptions = {
  evmDepositDetail?: PermitDetails & { fromChain: AxelarChain };
  // XXX consider using pattern matching for queued steps instead of src/dest.
  queuedSteps?: Array<
    Pick<MovementDesc, 'src' | 'dest'> & {
      progressTracker?: ProgressTracker;
      done?: Promise<unknown>;
    }
  >;
};

/**
 * Publish the status of one flow, along with its detail.
 *
 * Tracks whether a failure was published, so that a catch-all at the top of a
 * flow does not overwrite the attribution (e.g. which step failed) of a
 * failure published deeper in the flow.
 */
const makeFlowReporter = (
  reporter: GuestInterface<PortfolioKit['reporter']>,
  flowId: number,
  flowDetail?: object, // formerly FlowDetail
) => {
  let failed = false;
  return harden({
    publishStatus: (status: Exclude<FlowStatus, { state: 'fail' }>) =>
      reporter.publishFlowStatus(flowId, { ...status, ...flowDetail }),
    publishFailure: (errs: FlowErrors) => {
      failed = true;
      reporter.publishFlowStatus(flowId, {
        state: 'fail',
        ...errs,
        ...flowDetail,
      });
    },
    failurePublished: () => failed,
  });
};
type FlowReporter = ReturnType<typeof makeFlowReporter>;

const makeFlowStepPowers = (
  {
    flowId,
    step,
    phase,
    assetMoves,
  }: {
    flowId: number;
    step: number;
    phase: TxPhase;
    assetMoves?: AssetMovement[];
    moveDescs?: MovementDesc[];
  },
  {
    reporter,
    resolverClient,
    phasesForStep,
  }: {
    reporter: GuestInterface<PortfolioKit['reporter']>;
    resolverClient: GuestInterface<ResolverKit['client']>;
    phasesForStep: Map<TxPhase, TxId[]>[];
  },
): FlowStepPowers => ({
  createPendingTx: (txMeta: PendingTxMeta) =>
    resolverClient.createPendingTx(txMeta),
  updateTxMeta: (txId: TxId, txMeta: PendingTxMeta) =>
    resolverClient.updateTxMeta(txId, txMeta),
  updatePhase: (txIds: TxId[]) => {
    // `phasesForStep` is indexed by plan-step (step 1 maps to index 0). Account
    // setup runs at `SETUP_STEP` (0), which has no plan-step phase slot, so
    // record phase transitions only for numbered plan steps.
    const stepIndex = step - 1;
    if (stepIndex >= 0 && stepIndex < phasesForStep.length) {
      phasesForStep[stepIndex].set(phase, txIds);
    }
    if (!assetMoves) {
      // XXX what can we publish before AssetMovements are initialized?
      return;
    }
    // Publish each move with updated step phase information.
    const movesWithPhases = assetMoves.map((m, i) => ({
      ...moveStatus(m),
      phases: fromTypedEntries([...phasesForStep[i].entries()]),
    }));
    reporter.publishFlowSteps(flowId, movesWithPhases);
  },
});

// Rename TrafficEntry['dst'] to PendingTxMeta['dest'] for consistency with
// portfolio house rules.
type PendingTxMeta = Omit<TrafficEntry, 'dst'> & {
  type: TxType;
  dest: TrafficEntry['dst'];
  nextTxId?: TxId;
};

type PendingTxsEntry = {
  txId: TxId;
  result: EVow<void>;
  meta: PendingTxMeta;
};

const makeTrafficPublishingReducer = ({
  createPendingTx,
  updateTxMeta,
  updatePhase,
}: FlowStepPowers) => {
  return async (thisReport: TrafficReport, priorTxs: PendingTxsEntry[]) => {
    const { traffic: thisTraffic = [], appendedTxIds = [] } = thisReport || {};
    if (thisReport == null) {
      // Final report.
      return null;
    }
    const txs = priorTxs.slice(0, thisTraffic.length);
    const firstTxId: TxId | undefined = txs[0]?.txId;
    let nextTxId: TxId | undefined = appendedTxIds?.[0];

    // Iterate backwards through the trafficEntry array, so we can link them via
    // nextTxId.
    await null;
    for (let i = thisTraffic.length - 1; i >= 0; i -= 1) {
      const trafficEntry = thisTraffic[i];

      // Convert the source protocol to a TxType.
      let type: TxType;
      switch (trafficEntry.src?.[0]) {
        case 'ibc': {
          if (i === 0) {
            type = TxType.IBC_FROM_AGORIC;
          } else {
            type = TxType.IBC_FROM_REMOTE;
          }
          break;
        }
        default: {
          // TODO: handle other traffic types.
          type = TxType.UNKNOWN;
          break;
        }
      }

      // Rename the trafficEntry's 'dst' field to 'dest' for consistency with
      // the portfolio house rules.
      const { dst: dest, ...restTrafficEntry } = trafficEntry;
      const newTxMeta: PendingTxMeta = {
        ...restTrafficEntry,
        dest,
        type,
        ...(nextTxId === undefined ? {} : { nextTxId }),
      };
      const txMeta: PendingTxMeta = txs[i]?.meta;
      if (txMeta) {
        if (!deepEqual(newTxMeta, txMeta)) {
          // sync up our pendingTx with the traffic entry.
          const newPendingTxsEntry = { ...txs[i], meta: newTxMeta };
          txs[i] = newPendingTxsEntry;
          updateTxMeta(newPendingTxsEntry.txId, newTxMeta);
          nextTxId = newPendingTxsEntry.txId;
        }
        continue;
      }

      // create new tx entry since it's missing.
      const { txId, result } = await createPendingTx(newTxMeta);
      txs[i] = { txId, result, meta: newTxMeta };
      nextTxId = txId;
    }
    const newFirstTxId = txs[0]?.txId;
    if (newFirstTxId != null && newFirstTxId !== firstTxId) {
      updatePhase([...txs.map(tx => tx.txId), ...appendedTxIds]);
    } else if (!newFirstTxId && firstTxId == null && appendedTxIds.length) {
      // Allow phases to advance when only appendTxIds are reported (e.g. CCTP).
      updatePhase([...appendedTxIds]);
    }
    return txs;
  };
};

/**
 * Extract a linked list of FlowErrors from an array of results
 */
export const makeErrorList = (
  results: PromiseSettledResult<void>[],
  moves: Pick<AssetMovement, 'how'>[],
): FlowErrors | undefined =>
  [...results].reverse().reduce((next, r, ix) => {
    if (r.status !== 'rejected') return next;
    const step = moves.length - ix;
    const errs: FlowErrors = {
      step,
      how: moves[step - 1].how,
      error: errmsg(r.reason),
      next,
    };
    return errs;
  }, undefined);

/**
 * **Failure Handling**: Logs failures and publishes status without attempting
 * to unwind already-completed steps. Operators must resolve any partial
 * effects manually.
 */
const trackFlow = async (
  reporter: GuestInterface<PortfolioKit['reporter']>,
  flowReporter: FlowReporter,
  moves: AssetMovement[],
  flowId: number,
  traceFlow: TraceLogger,
  accounts: AccountsByChain,
  order: Job['order'],
  progressPowers?: {
    resolverClient: GuestInterface<ResolverKit['client']>;
    phasesForStep: Map<TxPhase, TxId[]>[];
  },
) => {
  const runTask = async (ix: number, running: number[]) => {
    // steps are 1-based. the scheduler is 0-based
    const step = ix + 1;
    const steps = running.map(i => i + 1);
    const move = moves[ix];
    const traceStep = traceFlow.sub(`step${step}`);
    flowReporter.publishStatus({
      state: 'run',
      steps,
      step: min(...steps),
      how: moves[min(...running)].how,
    });

    // Publish the step's traffic entries as they are produced.
    const progressTracker =
      progressPowers && accounts.agoric.lca.makeProgressTracker();
    const optsArgs = progressTracker ? [{ progressTracker }] : [];

    await null;
    try {
      traceStep('starting', moveStatus(move));
      const { amount, how } = move;

      void (
        progressTracker &&
        reduceProgressReports(
          progressTracker,
          makeTrafficPublishingReducer(
            makeFlowStepPowers(
              { flowId, assetMoves: moves, step, phase: 'apply' },
              { reporter, ...progressPowers },
            ),
          ),
          [] as PendingTxsEntry[],
        )
      );

      // Wait for the move to complete.
      const { srcPos, destPos } = await move.apply(
        accounts,
        traceStep,
        ...optsArgs,
      );

      traceStep('done:', how);

      if (srcPos) {
        srcPos.recordTransferOut(amount);
      }
      if (destPos) {
        destPos.recordTransferIn(amount);
      }

      // TODO(#NNNN): delete the flow storage node
    } catch (err) {
      traceFlow('⚠️ step', step, 'failed', err);
      const failure = moves[step - 1];
      if (failure) {
        traceFlow('failed movement details', moveStatus(failure));
      }
      throw err;
    } finally {
      // Stop reducing progress reports.
      progressTracker?.finish();
    }
  };

  const job: Job = { taskQty: moves.length, order };
  const results = await runJob(job, runTask, traceFlow, (ix, reason) =>
    Error(`predecessor ${ix + 1} failed`, { cause: reason }),
  );
  if (results.some(r => r.status === 'rejected')) {
    const reasons = makeErrorList(results, moves);
    assert(reasons); // guaranteed by results.some(...) above
    flowReporter.publishFailure(reasons);
    // The full list of failures is published above. A record is not a passable
    // Error `cause`, so the thrown error carries only the first failure.
    throw Error(
      `step ${reasons.step} (${reasons.how}) failed: ${reasons.error}`,
    );
  }

  flowReporter.publishStatus({ state: 'done' });
};

const makeAgoricAccount = async (
  orch: Orchestrator,
  tap: GuestInterface<PortfolioKit>['tap'],
  trace: TraceLogger,
  ...optsArgs: [OrchestrationOptions?]
): Promise<AccountInfoFor['agoric']> => {
  const agoricChain = await orch.getChain('agoric');
  trace('makeAgoricAccount()');
  const lca = await agoricChain.makeAccount(...optsArgs);
  const lcaIn = await agoricChain.makeAccount(...optsArgs);
  const reg = await lca.monitorTransfers(tap);
  trace('Monitoring transfers for', lca.getAddress().value);
  return {
    namespace: 'cosmos',
    chainName: 'agoric',
    lca,
    lcaIn,
    reg,
  };
};

const makeNobleAccount = async (
  orch: Orchestrator,
  trace: TraceLogger,
  ...optsArgs: [OrchestrationOptions?]
): Promise<AccountInfoFor['noble']> => {
  const nobleChain = await orch.getChain('noble');
  trace('makeNobleAccount()');
  const ica: NobleAccount = await nobleChain.makeAccount(...optsArgs);
  trace('result:', coerceAccountId(ica.getAddress()));
  return {
    namespace: 'cosmos',
    chainName: 'noble',
    ica,
  };
};

export const provideCosmosAccount = async <C extends 'agoric' | 'noble'>(
  orch: Orchestrator,
  chainName: C,
  kit: GuestInterface<PortfolioKit>, // Guest<T>?
  tracePortfolio: TraceLogger,
  ...optsArgs: [OrchestrationOptions?]
): Promise<AccountInfoFor[C]> => {
  await null;
  const traceChain = tracePortfolio.sub(chainName);
  const promiseMaybe = kit.manager.reserveAccount(chainName);
  if (promiseMaybe) {
    return promiseMaybe as unknown as Promise<AccountInfoFor[C]>;
  }

  // We have the map entry reserved - use critical section pattern
  try {
    let info: AccountInfo;
    switch (chainName) {
      case 'agoric':
        info = await makeAgoricAccount(orch, kit.tap, traceChain, ...optsArgs);
        break;
      case 'noble':
        info = await makeNobleAccount(orch, traceChain, ...optsArgs);
        break;
      default:
        throw Error('unreachable');
    }
    kit.manager.resolveAccount(info);
    return info as AccountInfoFor[C];
  } catch (reason) {
    traceChain('failed to make', reason);
    kit.manager.releaseAccount(chainName, reason);
    throw reason;
  }
};
harden(provideCosmosAccount);

/**
 * Send minimal BLD amount to LCA for registering the forwarding account
 *
 * @param sender - must have at least `amount`
 * @param dest - on Noble chain
 */
const registerNobleForwardingAccount = async (
  sender: LocalAccount,
  dest: CosmosChainAddress,
  forwarding: RegisterAccountMemo['noble']['forwarding'],
  trace: TraceLogger,
  amount: DenomAmount = { denom: 'ubld', value: 1n },
  ...optsArgs: [opts?: OrchestrationOptions]
): Promise<void> => {
  trace('Registering NFA', forwarding, 'from', sender.getAddress().value);

  await sender.transfer(dest, amount, {
    ...optsArgs[0],
    memo: JSON.stringify({ noble: { forwarding } }),
  });
  trace('NFA registration transfer sent');
};

/**
 * Provision the Noble account a flow needs: create the Noble Interchain Account
 * (ICA) and register its Noble Forwarding Account (NFA), as one lazy operation
 * guarded by the per-chain reservation protocol.
 *
 * Two concurrent callers within one portfolio produce exactly one provisioning
 * attempt: the second caller receives the first caller's pending vow. The ICA
 * creation and the NFA registration transfer both complete before the
 * reservation resolves, so a caller that observes success sees both in place.
 * A failure of either sub-step releases the reservation, so a later retry
 * re-attempts the whole sequence.
 *
 * @param orch
 * @param ctx - supplies the contract's fee account and the Noble transfer channel
 * @param kit
 * @param trace
 * @param optsArgs - forwarded to both the Interchain Account creation and the registration transfer
 * @returns the Noble account info once the ICA exists and the NFA is registered
 */
export const provideNobleAccount = async (
  orch: Orchestrator,
  ctx: Pick<PortfolioInstanceContext, 'contractAccount' | 'transferChannels'>,
  kit: GuestInterface<PortfolioKit>,
  trace: TraceLogger,
  ...optsArgs: [OrchestrationOptions?]
): Promise<AccountInfoFor['noble']> => {
  await null;
  const traceChain = trace.sub('noble');
  const reservation = kit.manager.reserveAccountState('noble');
  if (reservation.state === 'pending' || reservation.state === 'ok') {
    return reservation.ready as unknown as Promise<AccountInfoFor['noble']>;
  }

  // We hold the reservation - run the ICA + NFA critical section.
  try {
    let info = kit.manager.getNobleAccountUnderProvision();
    if (!info) {
      info = await makeNobleAccount(orch, traceChain, ...optsArgs);
      kit.manager.initNobleAccountUnderProvision(info);
    }
    const sender = await ctx.contractAccount;
    const { lca } = await provideCosmosAccount(orch, 'agoric', kit, trace);
    const forwarding = {
      channel: ctx.transferChannels.noble.counterPartyChannelId,
      recipient: lca.getAddress().value,
    };
    await registerNobleForwardingAccount(
      sender,
      info.ica.getAddress(),
      forwarding,
      trace,
      undefined,
      ...optsArgs,
    );
    kit.manager.resolveAccount(info);
    return info;
  } catch (reason) {
    traceChain('failed to make', reason);
    kit.manager.releaseAccount('noble', reason);
    throw reason;
  }
};
harden(provideNobleAccount);

/**
 * Provision the accounts a portfolio needs at open time.
 *
 * The Agoric local account (LCA) is always created, since it is same-chain and
 * other machinery depends on it existing early. The Noble ICA and NFA are
 * created here only when `provisionNoble` is set; otherwise they are deferred
 * to the first flow step that needs a Noble account.
 *
 * @param orch
 * @param ctx
 * @param kit
 * @param trace
 * @param provisionNoble - whether to create the Noble ICA and register the NFA now
 * @param features
 * @returns the LCA, and the Noble ICA when `provisionNoble` is set
 */
const setupPortfolioAccounts = async (
  orch: Orchestrator,
  ctx: Pick<PortfolioInstanceContext, 'contractAccount' | 'transferChannels'>,
  kit: GuestInterface<PortfolioKit>,
  trace: TraceLogger,
  provisionNoble: boolean,
  { useProgressTracker = false }: FlowFeatures = {},
) => {
  const { lca } = await provideCosmosAccount(orch, 'agoric', kit, trace);
  if (!provisionNoble) {
    return { lca };
  }
  const optsArgs = useProgressTracker
    ? [{ progressTracker: lca.makeProgressTracker() }]
    : [];
  const { ica } = await provideNobleAccount(orch, ctx, kit, trace, ...optsArgs);
  return { lca, ica };
};

/**
 * Preserve the host-call sequence recorded by openPortfolio activations that
 * predate flow configuration. Keep this implementation structurally aligned
 * with the former eager setup rather than routing it through new provisioning
 * helpers.
 */
const setupPortfolioAccountsLegacy = async (
  orch: Orchestrator,
  ctx: Pick<PortfolioInstanceContext, 'contractAccount' | 'transferChannels'>,
  kit: GuestInterface<PortfolioKit>,
  trace: TraceLogger,
  { useProgressTracker = false }: FlowFeatures = {},
) => {
  const sender = await ctx.contractAccount;
  const { lca } = await provideCosmosAccount(orch, 'agoric', kit, trace);
  const optsArgs = useProgressTracker
    ? [{ progressTracker: lca.makeProgressTracker() }]
    : [];
  const { ica } = await provideCosmosAccount(
    orch,
    'noble',
    kit,
    trace,
    ...optsArgs,
  );
  const forwarding = {
    channel: ctx.transferChannels.noble.counterPartyChannelId,
    recipient: lca.getAddress().value,
  };
  await registerNobleForwardingAccount(
    sender,
    ica.getAddress(),
    forwarding,
    trace,
    undefined,
    ...optsArgs,
  );
  return { lca, ica };
};

const getAssetPlaceRefKind = (
  ref: AssetPlaceRef,
): 'pos' | 'accountId' | 'depositAddr' | 'withdrawAddr' | 'seat' => {
  if (keys(PoolPlaces).includes(ref)) return 'pos';
  if (getKeywordOfPlaceRef(ref)) return 'seat';
  if (getChainNameOfPlaceRef(ref)) return 'accountId';
  // +agoric or +Arbitrum etc. - all deposit sources
  if (ref.startsWith('+')) return 'depositAddr';
  if (getWithdrawChainOfPlaceRef(ref)) return 'withdrawAddr';
  throw Fail`bad ref: ${q(ref)}`;
};

type Way =
  | { how: 'localTransfer' }
  | { how: 'withdrawToSeat' }
  | { how: 'send' }
  | { how: 'IBC'; src: 'agoric'; dest: 'noble' }
  | { how: 'IBC'; src: 'noble'; dest: 'agoric' }
  | { how: 'CCTP'; dest: AxelarChain }
  | { how: 'CCTP'; src: AxelarChain }
  | { how: 'depositFromEVM'; src: AxelarChain }
  | { how: 'CCTPv2'; src: AxelarChain; dest: AxelarChain }
  | { how: 'withdrawToEVM'; dest: AxelarChain }
  | { how: 'CCTPtoUser'; dest: AxelarChain }
  | { how: 'swap'; chain: AxelarChain }
  | { how: 'Merkl'; chain: AxelarChain }
  | {
      how: YieldProtocol;
      /** pool we're supplying */
      poolKey: PoolKey;
      /** chain with account where assets will come from */
      src: SupportedChain;
    }
  | {
      how: YieldProtocol;
      /** pool we're withdrawing from */
      poolKey: PoolKey;
      /** chain with account where assets will go */
      dest: SupportedChain;
    }
  | {
      how: YieldProtocol;
      /** pool we're claiming rewards for */
      poolKey: PoolKey;
      /** chain with account that will receive the claimed rewards */
      dest: SupportedChain;
      /** selects the signed evidence of the claim */
      claimRewards: ClaimRewardsSelector;
    };

// exported only for testing
export const wayFromSrcToDest = (moveDesc: MovementDesc): Way => {
  const { src, dest } = moveDesc;

  const srcKind = getAssetPlaceRefKind(src);
  switch (srcKind) {
    case 'pos': {
      const destChain =
        getChainNameOfPlaceRef(dest) ||
        Fail`src pos must have account as dest ${q(moveDesc)}`;
      const poolKey = src as PoolKey;
      vetInstrumentAccountChain(moveDesc);
      const { protocol } = PoolPlaces[poolKey];
      // TODO move this into metadata
      const feeRequired = ['Compound', 'Aave', 'Beefy', 'ERC4626'];
      moveDesc.fee ||
        !feeRequired.includes(protocol) ||
        Fail`missing fee ${q(moveDesc)}`;

      const { claimRewards } = moveDesc;
      return {
        how: protocol,
        poolKey,
        dest: destChain,
        ...(claimRewards && { claimRewards }),
      };
    }

    case 'seat':
      ['@agoric', '+agoric'].includes(dest) ||
        Fail`src seat must have agoric account as dest ${q(moveDesc)}`;
      return { how: 'localTransfer' };

    case 'depositAddr': {
      // +agoric -> @agoric uses 'send' (lcaIn to lca)
      // +Arbitrum -> @Arbitrum uses 'depositFromEVM' (permit2 transfer)
      if (src === '+agoric') {
        dest === '@agoric' || Fail`src +agoric must have dest @agoric`;
        return { how: 'send' };
      }

      const srcChain = getDepositChainOfPlaceRef(src);
      assert(srcChain);
      const destChain = getChainNameOfPlaceRef(dest);
      srcChain === destChain ||
        Fail`depositFromEVM src ${q(src)} must match dest chain ${q(dest)}`;
      return { how: 'depositFromEVM', src: srcChain };
    }

    case 'accountId': {
      const srcChain = getChainNameOfPlaceRef(src);
      assert(srcChain);
      const destKind = getAssetPlaceRefKind(dest);
      switch (destKind) {
        case 'seat':
          // withdrawToSeat always draws from the Agoric LCA
          srcChain === 'agoric' ||
            Fail`src for ${q(dest)} must be @agoric, not ${q(src)}`;
          return { how: 'withdrawToSeat' };

        case 'withdrawAddr': {
          const destChain = getWithdrawChainOfPlaceRef(dest);
          assert(destChain);

          // Same-chain EVM transfer: @Arbitrum -> -Arbitrum
          if (srcChain === destChain) {
            return { how: 'withdrawToEVM', dest: destChain };
          }

          // Cross-chain from noble: @noble -> -Arbitrum (CCTP to user's address)
          srcChain === 'noble' ||
            Fail`src for withdraw to ${q(destChain)} must be same chain or noble`;
          return { how: 'CCTPtoUser', dest: destChain };
        }

        case 'accountId': {
          const destChain = getChainNameOfPlaceRef(dest);
          assert(destChain);

          // Check if planner explicitly requested CCTPv2 (EVM-to-EVM direct)
          // Otherwise, fall through to existing v1 routing which may be cheaper
          const srcIsEVM = keys(AxelarChain).includes(srcChain);
          const destIsEVM = keys(AxelarChain).includes(destChain);

          // In-place reward-token -> stable-token swap (e.g. @Arbitrum -> @Arbitrum)
          if (srcIsEVM && srcChain === destChain && moveDesc.swap) {
            return { how: 'swap', chain: srcChain as AxelarChain };
          }
          // Account-scoped reward claim (e.g. @Base -> @Base)
          if (srcIsEVM && srcChain === destChain && moveDesc.claimRewards) {
            moveDesc.claimRewards.protocol === 'merkl' ||
              Fail`${q(moveDesc.claimRewards.protocol)} claims must come from an instrument: ${q(moveDesc)}`;
            return { how: 'Merkl', chain: srcChain as AxelarChain };
          }

          // TODO HACK don't use magic number 2 for CCTPv2 signal
          const { cctpVersion } = moveDesc.detail ?? {};
          if (srcIsEVM && destIsEVM && cctpVersion === 2n) {
            return {
              how: 'CCTPv2',
              src: srcChain as AxelarChain,
              dest: destChain as AxelarChain,
            };
          }

          if (destIsEVM) {
            srcChain === 'noble' || Fail`src for ${q(destChain)} must be noble`;
            return { how: 'CCTP', dest: destChain as AxelarChain };
          }
          if (srcIsEVM) {
            destChain === 'agoric' ||
              Fail`dest for ${q(srcChain)} must be agoric`;
            return { how: 'CCTP', src: srcChain as AxelarChain };
          }
          if (srcChain === 'agoric' && destChain === 'noble') {
            return { how: 'IBC', src: srcChain, dest: destChain };
          } else if (srcChain === 'noble' && destChain === 'agoric') {
            return { how: 'IBC', src: srcChain, dest: destChain };
          }
          throw Fail`no route between chains: ${q(moveDesc)}`;
        }

        case 'pos': {
          const poolKey = dest as PoolKey;
          // The step runs on srcChain, so the pool must live there too.
          vetInstrumentAccountChain(moveDesc);
          const { protocol } = PoolPlaces[poolKey];
          return { how: protocol, poolKey, src: srcChain };
        }

        default:
          throw Fail`unreachable: ${q(destKind)} ${q(dest)}`;
      }
    }

    default:
      throw Fail`unreachable: ${q(srcKind)} ${q(src)}`;
  }
};

/** Check every binding before Permit2 setup or any other remote dispatch. */
const assertExecutionBindings = (
  moves: MovementDesc[],
  boundSteps: ResolvedFlowPlan['boundSteps'],
  ctx: PortfolioInstanceContext,
) => {
  for (const index of keys(boundSteps ?? {})) {
    (Number.isSafeInteger(Number(index)) &&
      Number(index) >= 0 &&
      Number(index) < moves.length) ||
      Fail`bound step index out of range: ${q(index)}`;
  }
  const getEvmContracts: GetEvmContracts = chain => ctx.contracts[chain];
  for (const [i, move] of moves.entries()) {
    const boundStep = boundSteps?.[i];
    const requiresBinding =
      move.withdraw?.max === true ||
      move.withdraw?.amountOfShares !== undefined;
    if (requiresBinding && !boundStep) {
      throw Fail`withdraw options require a bound step at movement ${q(i)}`;
    }
    // Claims and swaps only execute what was derived from signed evidence.
    if ((move.claimRewards || move.swap) && !boundStep) {
      throw Fail`reward claims and swaps require a bound step at movement ${q(i)}`;
    }
    if (boundStep?.kind === 'claimRewards' || boundStep?.kind === 'swap') {
      !move.withdraw ||
        Fail`reward claims and swaps cannot withdraw at movement ${q(i)}`;
      assertRewardBinding(move, boundStep, getEvmContracts);
    }
    if (boundStep?.kind === 'recoveryPayout') {
      const chain = getWithdrawChainOfPlaceRef(move.dest);
      (chain &&
        move.src === `@${chain}` &&
        move.amount.value > 0n &&
        !move.withdraw &&
        !move.claimRewards &&
        !move.swap) ||
        Fail`recovery payout must be a positive same-chain transfer at movement ${q(i)}`;
    }
    if (boundStep?.kind === 'redeemShares') {
      isERC4626MorphoInstrumentId(move.src) ||
        Fail`share redemption requires a Morpho vault at movement ${q(i)}`;
      (move.src === boundStep.src &&
        move.dest === `@${chainOf(boundStep.src)}` &&
        ((move.withdraw?.max === true &&
          move.withdraw.amountOfShares === undefined) ||
          (move.withdraw?.max !== true &&
            move.withdraw?.amountOfShares === boundStep.shares)) &&
        move.amount.value === (boundStep.minimumProceeds ?? 0n) &&
        (move.amount.value === 0n || boundStep.shares > 0n) &&
        !move.claimRewards &&
        !move.swap) ||
        Fail`share withdrawal evidence does not match movement ${q(i)}`;
      sameEvmAddress(
        boundStep.vaultAddress,
        ctx.contracts[chainOf(boundStep.src) as AxelarChain]?.[boundStep.src],
      ) ||
        Fail`share withdrawal vault no longer matches configuration at ${q(move.src)}`;
    }
    if (boundStep?.kind === 'withdrawMax') {
      (move.src === boundStep.src &&
        move.dest === `@${chainOf(boundStep.src)}` &&
        move.withdraw?.max === true &&
        move.withdraw.amountOfShares === undefined &&
        move.amount.value === (boundStep.minimumProceeds ?? 0n) &&
        (move.amount.value === 0n || boundStep.amount > 0n) &&
        !move.claimRewards &&
        !move.swap) ||
        Fail`principal withdrawal evidence does not match movement ${q(i)}`;
      const protocol = getPrincipalWithdrawalProtocol(boundStep.src);
      const addresses = ctx.contracts[chainOf(boundStep.src) as AxelarChain];
      (protocol &&
        sameEvmAddress(
          boundStep.protocolAddress,
          addresses?.[protocol.addressKey],
        ) &&
        sameEvmAddress(boundStep.tokenAddress, addresses?.usdc)) ||
        Fail`principal withdrawal configuration no longer matches at ${q(move.src)}`;
    }
    if (
      boundStep &&
      'minimumProceeds' in boundStep &&
      (boundStep.minimumProceeds ?? 0n) > 0n
    ) {
      hasMinimumRedemptionContracts(
        move.src,
        ctx.contracts[chainOf(move.src) as AxelarChain],
      ) ||
        Fail`minimum withdrawal contracts no longer configured at ${q(move.src)}`;
    }
  }
};

const stepFlow = async (
  orch: Orchestrator,
  ctx: PortfolioInstanceContext,
  seat: ZCFSeat,
  plan: MovementDesc[] | FundsFlowPlan,
  kit: GuestInterface<PortfolioKit>,
  traceP: TraceLogger,
  flowId: number,
  flowReporter: FlowReporter,
  config?: FlowConfig,
  options?: ExecutePlanOptions & Pick<ResolvedFlowPlan, 'boundSteps'>,
) => {
  const features = config?.features;
  const { queuedSteps, evmDepositDetail } = options ?? {};
  const { flow: moves, order: maybeOrder } = Array.isArray(plan)
    ? { flow: plan }
    : plan;

  const phasesForStep: Map<TxPhase, TxId[]>[] = moves.map(
    () => new Map<TxPhase, TxId[]>(),
  );
  const todo: AssetMovement[] = [];

  const publishProvideAccountProgress = (
    progressTracker: ProgressTracker | undefined,
    step: number,
    phase: 'makeSrcAccount' | 'makeDestAccount',
  ) =>
    progressTracker &&
    reduceProgressReports(
      progressTracker,
      makeTrafficPublishingReducer(
        makeFlowStepPowers(
          {
            flowId,
            moveDescs: moves,
            step,
            phase,
          },
          {
            reporter,
            resolverClient: ctx.resolverClient,
            phasesForStep,
          },
        ),
      ),
      [] as PendingTxsEntry[],
    );

  const getQueuedStep = (move: Pick<MovementDesc, 'src' | 'dest'>) =>
    queuedSteps?.find(step => step.src === move.src && step.dest === move.dest);

  const makeEVMCtx = async (
    chain: AxelarChain,
    move: MovementDesc,
    lca: LocalAccount,
    nobleForwardingChannel: `channel-${number}`,
  ) => {
    const [axelar, feeAccount] = await Promise.all([
      orch.getChain('axelar'),
      ctx.contractAccount,
    ]);
    const { denom } = ctx.gmpFeeInfo;
    const fee = { denom, value: move.fee ? move.fee.value : 0n };
    const { axelarIds, gmpAddresses, contracts, chainMetadata } = ctx;

    const evmCtx: EVMContext = harden({
      addresses: contracts[chain],
      contracts,
      chainMetadata,
      lca,
      gmpFee: fee,
      gmpChain: axelar,
      axelarIds,
      gmpAddresses,
      resolverClient: ctx.resolverClient,
      feeAccount,
      nobleForwardingChannel,
      ...(move.detail ? { detail: move.detail } : {}),
      ...(features ? { features } : {}),
    });
    return evmCtx;
  };
  const makeEVMPoolCtx = async (
    chain: AxelarChain,
    move: MovementDesc,
    lca: LocalAccount,
    poolKey: PoolKey,
    nobleForwardingChannel: `channel-${number}`,
  ): Promise<EVMContext & { poolKey: PoolKey }> => {
    const evmCtx = await makeEVMCtx(chain, move, lca, nobleForwardingChannel);
    return harden({ ...evmCtx, poolKey });
  };

  const makeEVMProtocolStep = <
    P extends 'Compound' | 'Aave' | 'Beefy' | 'ERC4626',
  >(
    way: Way & { how: P },
    move: MovementDesc,
    boundStep?: BoundStep,
  ): AssetMovement => {
    // The pool determines where the step runs. The account side of the way
    // must agree; wayFromSrcToDest already checked, so this guards its bugs.
    const { chainName } = PoolPlaces[way.poolKey];
    const accountChain = 'src' in way ? way.src : way.dest;
    accountChain === chainName ||
      Fail`bug in wayFromSrcToDest: pool ${q(way.poolKey)} lives on ${q(chainName)}, not ${q(accountChain)}`;
    assert(keys(AxelarChain).includes(chainName));
    const evmChain = chainName as AxelarChain;

    const pImpl = {
      Compound: CompoundProtocol,
      Aave: AaveProtocol,
      Beefy: BeefyProtocol,
      ERC4626: ERC4626Protocol,
    }[way.how] as ProtocolDetail<P, AxelarChain, EVMContext>;

    const { amount } = move;
    const phases =
      features?.useProgressTracker && ({} as Record<TxPhase, TxId[]>);
    const { how, poolKey } = way;
    // XXX type-fest: const { claimRewards } = way as AllUnionFields<Way>;
    type ClaimRewardsWay = Extract<Way, { claimRewards: any }>;
    const { claimRewards } = way as Partial<ClaimRewardsWay>;
    return harden({
      how: way.how,
      amount,
      src: move.src,
      dest: move.dest,
      ...(phases && { phases }),
      ...(boundStep?.kind === 'claimRewards' && summarizeRewardStep(boundStep)),
      apply: async ({ [evmChain]: gInfo, agoric }, _traceStep, opts) => {
        assert(gInfo, evmChain);
        const accountId: AccountId = `${gInfo.chainId}:${gInfo.remoteAddress}`;
        const pos = kit.manager.providePosition(poolKey, how, accountId);
        const { lca } = agoric;
        const evmCtx = await makeEVMPoolCtx(
          evmChain,
          move,
          lca,
          poolKey,
          ctx.transferChannels.noble.counterPartyChannelId,
        );
        traceP('awaiting Wallet contract...', gInfo);
        await gInfo.ready;
        traceP('...Wallet contract ready', gInfo);
        if ('src' in way) {
          await pImpl.supply(evmCtx, amount, gInfo, opts);
          return harden({ destPos: pos });
        } else if (claimRewards) {
          if (boundStep?.kind !== 'claimRewards') {
            throw Fail`claimRewards requires bound claim evidence`;
          }
          pImpl.claimRewards || Fail`${q(how)} does not support claimRewards`;
          await pImpl.claimRewards!(evmCtx, gInfo, boundStep, opts);
          // Rewards land in the user's remote address as separate tokens;
          // the pool position is unchanged.
          return harden({});
        } else if (boundStep?.kind === 'redeemShares') {
          if (boundStep.shares === 0n) return harden({});
          pImpl.redeem || Fail`${q(how)} does not support share redemption`;
          await pImpl.redeem!(
            evmCtx,
            boundStep.shares,
            gInfo,
            boundStep.minimumProceeds ?? 0n,
            opts,
          );
          return harden({ srcPos: pos });
        } else if (boundStep?.kind === 'withdrawMax') {
          if (boundStep.amount === 0n) return harden({});
          pImpl.withdrawMax ||
            Fail`${q(how)} does not support maximum withdrawal`;
          await pImpl.withdrawMax!(
            evmCtx,
            boundStep.minimumProceeds ?? 0n,
            gInfo,
            opts,
          );
          return harden({ srcPos: pos });
        } else {
          !boundStep || Fail`unexpected bound step for exact withdrawal`;
          await pImpl.withdraw(evmCtx, amount, gInfo, opts);
          return harden({ srcPos: pos });
        }
      },
    });
  };

  const { reporter } = kit;
  const traceFlow = traceP.sub(`flow${flowId}`);

  const order = maybeOrder || fullOrder(moves.length);

  traceFlow('checking', moves.length, 'moves');
  moves.length > 0 || Fail`moves list must not be empty`;

  for (const [i, move] of moves.entries()) {
    const boundStep = options?.boundSteps?.[i];
    move.amount.value > 0n ||
      !!boundStep ||
      Fail`movement amount must be positive in ${q(move)}`;
    move.amount.value >= 0n ||
      Fail`movement amount must be non-negative in ${q(move)}`;
    const queuedStep = getQueuedStep(move);
    if (queuedStep) {
      const maybeChain =
        getChainNameOfPlaceRef(move.src) ||
        getChainNameOfPlaceRef(move.dest) ||
        getDepositChainOfPlaceRef(move.src);
      assert(maybeChain);
      assert(keys(AxelarChain).includes(maybeChain));
      const chainName = maybeChain as AxelarChain;
      todo.push({
        how: 'createAndDeposit',
        amount: move.amount,
        src: move.src,
        dest: move.dest,
        apply: async ({ [chainName]: gInfo }, _tracer, opts) => {
          assert(gInfo, chainName);
          await null;

          // Copy background queued progress to our 'apply' phase
          // `opts.progressTracker`.
          const progressTracker = opts?.progressTracker;
          const queuedProgressTracker = queuedStep.progressTracker;
          if (progressTracker && queuedProgressTracker) {
            // Transfer all the queued progress reports.
            await reduceProgressReports(
              queuedProgressTracker,
              (value, accum) => {
                value == null || progressTracker.update(value);
                return accum;
              },
              true,
            );
          }

          await Promise.all([gInfo.ready, queuedStep.done]);
          return {};
        },
      });
      continue;
    }
    const traceMove = traceFlow.sub(`move${i}`);
    const way = wayFromSrcToDest(move);
    traceMove('plan', { move, way });
    const { amount } = move;
    switch (way.how) {
      case 'localTransfer': {
        const src = { seat, keyword: 'Deposit' };
        const amounts = harden({ Deposit: amount });
        todo.push({
          how: 'localTransfer',
          src: move.src,
          dest: move.dest,
          amount,
          apply: async ({ agoric }) => {
            const { lca, lcaIn } = agoric;
            const account = move.dest === '+agoric' ? lcaIn : lca;
            await ctx.zoeTools.localTransfer(src.seat, account, amounts);
            return {};
          },
        });
        break;
      }

      case 'withdrawToSeat': {
        const amounts = { Cash: amount };
        todo.push({
          how: 'withdrawToSeat',
          src: move.src,
          dest: move.dest,
          amount,
          apply: async ({ agoric }) => {
            await ctx.zoeTools.withdrawToSeat(agoric.lca, seat, amounts);
            return harden({});
          },
        });
        break;
      }

      case 'send':
        todo.push({
          how: 'send',
          amount,
          src: move.src,
          dest: move.dest,
          apply: async ({ agoric }, _tracer, ...optsArgs) => {
            const { lca, lcaIn } = agoric;
            await lcaIn.send(lca.getAddress(), amount, ...optsArgs);
            return {};
          },
        });
        break;

      case 'IBC': {
        assert(
          (way.src === 'agoric' && way.dest === 'noble') ||
            (way.src === 'noble' && way.dest === 'agoric'),
          `bug in wayFromSrcToDest`,
        );
        const { how } = way.src === 'agoric' ? agoricToNoble : nobleToAgoric;
        const ctxI = { usdc: ctx.usdc };
        todo.push({
          how,
          amount,
          src: move.src,
          dest: move.dest,
          apply: async ({ agoric, noble }, _tracer, ...optsArgs) => {
            assert(noble, 'nobleMentioned'); // per nobleMentioned below
            await null;
            if (way.src === 'agoric') {
              await agoricToNoble.apply(
                ctxI,
                amount,
                agoric,
                noble,
                ...optsArgs,
              );
            } else {
              await nobleToAgoric.apply(
                ctxI,
                amount,
                noble,
                agoric,
                ...optsArgs,
              );
            }
            return {};
          },
        });

        break;
      }

      case 'CCTP': {
        const outbound = 'dest' in way;
        const { how } = outbound ? CCTP : CCTPfromEVM;
        const evmChain = outbound ? way.dest : way.src;

        todo.push({
          how,
          amount,
          src: move.src,
          dest: move.dest,
          apply: async (
            { [evmChain]: gInfo, noble, agoric },
            _tracer,
            ...optsArgs
          ) => {
            // Every CCTP move needs the EVM account. Only outbound CCTP uses
            // the Noble ICA; inbound CCTP sends from the EVM wallet to Agoric.
            assert(gInfo, evmChain);
            await null;
            if (outbound) {
              assert(noble, 'noble');
              await CCTP.apply(ctx, amount, noble, gInfo, ...optsArgs);
              return {};
            }
            // EVM-originated CCTP sends a GMP call from the smart wallet,
            // so the wallet contract must exist first.
            await gInfo.ready;
            const evmCtx = await makeEVMCtx(
              evmChain,
              move,
              agoric.lca,
              ctx.transferChannels.noble.counterPartyChannelId,
            );
            await CCTPfromEVM.apply(evmCtx, amount, gInfo, agoric, ...optsArgs);
            return {};
          },
        });

        break;
      }

      case 'CCTPv2': {
        const { src: srcChain, dest: destChain } = way;

        todo.push({
          how: 'CCTPv2',
          amount,
          src: move.src,
          dest: move.dest,
          apply: async (
            { [srcChain]: srcInfo, [destChain]: destInfo, agoric },
            _tracer,
            ...optsArgs
          ) => {
            assert(
              srcInfo && destInfo && agoric,
              `${srcChain} and ${destChain}`,
            );
            await null;
            const evmCtx = await makeEVMCtx(
              srcChain,
              move,
              // Use agoric LCA for paying GMP fees
              agoric.lca,
              ctx.transferChannels.noble.counterPartyChannelId,
            );
            await CCTPv2.apply(evmCtx, amount, srcInfo, destInfo, ...optsArgs);
            return {};
          },
        });

        break;
      }

      case 'swap': {
        const { chain } = way;
        features?.experimentalSwap || Fail`swap not supported: ${q(move)}`;
        if (boundStep?.kind !== 'swap') {
          throw Fail`swap requires bound swap instructions: ${q(move)}`;
        }
        const swap = boundStep;
        todo.push({
          how: 'swap',
          amount,
          src: move.src,
          dest: move.dest,
          ...summarizeRewardStep(swap),
          apply: async ({ [chain]: gInfo, agoric }, _tracer, ...optsArgs) => {
            assert(gInfo && agoric, chain);
            await gInfo.ready;
            const evmCtx = await makeEVMCtx(
              chain,
              move,
              agoric.lca,
              ctx.transferChannels.noble.counterPartyChannelId,
            );
            await swapRewardToStable(evmCtx, gInfo, swap, ...optsArgs);
            return {};
          },
        });

        break;
      }

      case 'Merkl': {
        const { chain } = way;
        if (
          boundStep?.kind !== 'claimRewards' ||
          boundStep.protocol !== 'merkl'
        ) {
          throw Fail`Merkl claim requires bound claim evidence: ${q(move)}`;
        }
        const claim = boundStep;
        todo.push({
          how: 'Merkl',
          amount,
          src: move.src,
          dest: move.dest,
          ...summarizeRewardStep(claim),
          apply: async ({ [chain]: gInfo, agoric }, _tracer, ...optsArgs) => {
            assert(gInfo && agoric, chain);
            await gInfo.ready;
            const evmCtx = await makeEVMCtx(
              chain,
              move,
              agoric.lca,
              ctx.transferChannels.noble.counterPartyChannelId,
            );
            await claimMerklRewards(evmCtx, gInfo, claim, ...optsArgs);
            // Rewards land in the account as separate tokens.
            return {};
          },
        });
        break;
      }

      case 'USDN': {
        const vault =
          way.poolKey === 'USDNVault' ? VaultType.STAKED : undefined;
        const ctxU = { usdnOut: move?.detail?.usdnOut, vault };

        const isSupply = 'src' in way;
        const isClaim = 'claimRewards' in way && way.claimRewards;

        todo.push({
          how: way.how,
          src: move.src,
          dest: move.dest,
          amount,
          apply: async ({ noble }, _tracer, ...optsArgs) => {
            assert(noble); // per nobleMentioned below
            await null;
            const acctId = coerceAccountId(noble.ica.getAddress());
            const pos = kit.manager.providePosition('USDN', 'USDN', acctId);
            if (isClaim) {
              throw new Error('claiming USDN is not supported');
            }
            if (isSupply) {
              await protocolUSDN.supply(ctxU, amount, noble, ...optsArgs);
              return harden({ destPos: pos });
            } else {
              await protocolUSDN.withdraw(ctxU, amount, noble, ...optsArgs);
              return harden({ srcPos: pos });
            }
          },
        });

        break;
      }

      case 'Compound':
        todo.push(
          makeEVMProtocolStep(
            way as Way & { how: 'Compound' },
            move,
            boundStep,
          ),
        );
        break;

      case 'Aave':
        todo.push(
          makeEVMProtocolStep(way as Way & { how: 'Aave' }, move, boundStep),
        );
        break;

      case 'Beefy':
        todo.push(
          makeEVMProtocolStep(way as Way & { how: 'Beefy' }, move, boundStep),
        );
        break;

      case 'ERC4626':
        todo.push(
          makeEVMProtocolStep(way as Way & { how: 'ERC4626' }, move, boundStep),
        );
        break;

      case 'withdrawToEVM': {
        // Same-chain EVM transfer: from portfolio's smart wallet to user's address
        const destChain = way.dest;
        const sourceAccountId = kit.reader.getSourceAccountId();
        // A wind-down withdrawal of a portfolio without an EVM owner pays the
        // recovery account instead. Best effort: this runs as the flow's
        // movements are queued, so an owner transfer completed after that,
        // while earlier steps run, doesn't stop the payout. See
        // docs-design/auto-withdraw.md.
        const recoveryAccountId =
          boundStep?.kind === 'recoveryPayout'
            ? boundStep.accountId
            : undefined;
        !(recoveryAccountId && sourceAccountId) ||
          Fail`portfolio now has an EVM owner; not paying the recovery account`;
        const payeeAccountId = recoveryAccountId ?? sourceAccountId;
        if (!payeeAccountId) {
          throw Fail`withdrawToEVM requires sourceAccountId to be set`;
        }

        todo.push({
          how: 'withdrawToEVM',
          amount,
          src: move.src,
          dest: move.dest,
          apply: async (
            { [destChain]: gInfo, agoric },
            _tracer,
            ...optsArgs
          ) => {
            assert(gInfo && agoric, destChain);

            // Build ERC20 transfer call
            const session = makeEvmAbiCallBatch();
            const usdc = session.makeContract(
              ctx.contracts[destChain].usdc,
              erc20ABI,
            );
            const { accountAddress: userAddress } =
              parseAccountId(payeeAccountId);
            usdc.transfer(userAddress as `0x${string}`, amount.value);
            const calls = session.finish();

            // Create EVM context for GMP call
            const evmCtx = await makeEVMCtx(
              destChain,
              move,
              agoric.lca,
              ctx.transferChannels.noble.counterPartyChannelId,
            );

            await sendGMPContractCall(evmCtx, gInfo, calls, ...optsArgs);
            return {};
          },
        });
        break;
      }

      case 'depositFromEVM': {
        // EVM deposit: permit2 transfer from user's EOA to portfolio's smart wallet
        const srcChain = way.src;

        // Get permit2 details - must be provided for depositFromEVM
        if (!evmDepositDetail) {
          throw Fail`depositFromEVM requires evmDepositDetail`;
        }
        if (evmDepositDetail.fromChain !== srcChain) {
          throw Fail`depositFromEVM chain mismatch: expected ${q(srcChain)}, got ${q(evmDepositDetail.fromChain)}`;
        }

        const { permit2Payload } = evmDepositDetail;

        todo.push({
          how: 'depositFromEVM',
          amount,
          src: move.src,
          dest: move.dest,
          apply: async (
            { [srcChain]: gInfo, agoric },
            _tracer,
            ...optsArgs
          ) => {
            assert(gInfo && agoric, srcChain);
            // Wait for the smart wallet to be ready (created via provideEVMAccount)
            await gInfo.ready;

            sameEvmAddress(gInfo.remoteAddress, evmDepositDetail.spender) ||
              Fail`depositFromEVM spender ${q(evmDepositDetail.spender)} must be the same as the remote account address ${q(gInfo.remoteAddress)}`;

            // Create EVM context for GMP call
            const evmCtx = await makeEVMCtx(
              srcChain,
              move,
              agoric.lca,
              ctx.transferChannels.noble.counterPartyChannelId,
            );

            // Execute permit2 transfer: wallet calls Permit2.permitWitnessTransferFrom
            // to transfer tokens from user's EOA to the wallet
            await sendPermit2GMP(
              evmCtx,
              gInfo,
              permit2Payload,
              amount.value,
              ...optsArgs,
            );
            return {};
          },
        });
        break;
      }

      case 'CCTPtoUser': {
        // Cross-chain from noble to user's EVM address via CCTP
        const destChain = way.dest;
        const sourceAccountId = kit.reader.getSourceAccountId();
        assert(sourceAccountId);
        if (!sourceAccountId) {
          throw Fail`CCTPtoUser requires sourceAccountId to be set`;
        }

        todo.push({
          how: 'CCTPtoUser',
          amount,
          src: move.src,
          dest: move.dest,
          apply: async ({ noble }, _tracer, ...optsArgs) => {
            assert(noble, 'noble');
            await null;

            const traceTransfer = traceP.sub('CCTPtoUser').sub(destChain);
            const denomAmount: DenomAmount = {
              denom: 'uusdc',
              value: amount.value,
            };
            traceTransfer('transfer', denomAmount, 'to', sourceAccountId);

            // The user's sourceAccountId is already a CAIP-10 AccountId (e.g., eip155:42161:0x...)
            const destinationAddress: AccountId = sourceAccountId;
            const { ica } = noble;

            const { txId, result } = ctx.resolverClient.registerTransaction(
              TxType.CCTP_TO_EVM,
              destinationAddress,
              amount.value,
            );
            appendTxIds(optsArgs[0]?.progressTracker, [txId]);

            const callerAndOptsArgs = (
              optsArgs.length > 0 ? [undefined, ...optsArgs] : []
            ) as [AccountId?, OrchestrationOptions?];
            await Promise.all([
              ica.depositForBurn(
                destinationAddress,
                denomAmount,
                ...callerAndOptsArgs,
              ),
              result,
            ]);
            traceTransfer('transfer complete.');
            return {};
          },
        });
        break;
      }

      default:
        throw Fail`unreachable: ${q(way)}`;
    }
  }

  const acctsDone = new Set(keys(kit.reader.accountIdByChain()));
  const acctsToDo = [
    ...new Set(
      partialMap(moves, ({ dest }) => {
        const chainName = getChainNameOfPlaceRef(dest);
        return chainName && !acctsDone.has(chainName) ? chainName : undefined;
      }),
    ),
  ];

  traceFlow('provideAccounts', ...acctsToDo);
  flowReporter.publishStatus({
    state: 'run',
    step: 0,
    how: `makeAccounts(${acctsToDo.join(', ')})`,
  });
  reporter.publishFlowSteps(flowId, todo.map(moveStatus), maybeOrder);

  const agoric = await provideCosmosAccount(
    orch,
    'agoric',
    kit,
    traceFlow,
    // Avoid circular bootstrap dependency: don't use progressTracker here.
  );

  /** run thunk(); on failure, report to vstorage */
  const forChain = async <T>(
    chain: SupportedChain,
    thunk: () => Promise<T>,
  ) => {
    await null;
    try {
      const result = await thunk();
      return result;
    } catch (err) {
      traceFlow('failed to make account for', chain, err);
      flowReporter.publishFailure({
        step: 0,
        how: `makeAccount: ${chain}`,
        error: errmsg(err),
      });
      throw err;
    }
  };

  const asEntry = <K, V>(k: K, v: V): [K, V] => [k, v];
  const axelar = await orch.getChain('axelar');
  const infoFor: Record<
    AxelarChain,
    BaseChainInfo<'eip155'>
  > = await deeplyFulfilledObject(
    objectMap(
      fromTypedEntries(
        (keys(AxelarChain) as AxelarChain[]).map(name => [name, name]),
      ),
      async name => {
        const chain = await orch.getChain(name);
        const info = await chain.getChainInfo();
        return harden(info);
      },
    ),
  );

  const evmAcctInfo: Record<string, GMPAccountStatus> = await (async () => {
    const { axelarIds } = ctx;
    const gmpCommon = { chain: axelar, axelarIds };

    const evmChains = keys(AxelarChain) as unknown[];

    const seen = new Set<AxelarChain>();
    const chainToAcctStatusP: [AxelarChain, Promise<GMPAccountStatus>][] = [];
    for (const [moveIndex, move] of moves.entries()) {
      const step = moveIndex + 1;
      const phased = { makeSrcAccount: move.src, makeDestAccount: move.dest };
      for (const [phase, ref] of typedEntries(phased)) {
        const maybeChain = getChainNameOfPlaceRef(ref);
        if (!evmChains.includes(maybeChain)) continue;
        const chain = maybeChain as AxelarChain;
        if (seen.has(chain)) continue;
        seen.add(chain);

        const gmp = {
          ...gmpCommon,
          fee: move.fee?.value || 0n,
        };

        const progressTracker = features?.useProgressTracker
          ? agoric.lca.makeProgressTracker()
          : undefined;
        const acctP = forChain(chain, async () => {
          await null;
          const optsArgs = progressTracker ? [{ progressTracker }] : [];
          void publishProvideAccountProgress(progressTracker, step, phase);
          const acctInfo = await provideEVMAccount(
            chain,
            infoFor[chain],
            gmp,
            agoric.lca,
            ctx,
            kit,
            { orchOpts: optsArgs[0] },
          );

          // Finalize only after the account has settled.
          progressTracker &&
            acctInfo.ready
              .finally(() => progressTracker.finish())
              .catch(() => {});

          return acctInfo;
        });

        chainToAcctStatusP.push(asEntry(chain, acctP));
      }
    }
    const chainToAcctStatus = await Promise.all(
      chainToAcctStatusP.map(async ([chain, acctP]) => {
        const acct = await acctP;
        return [chain, acct] as const;
      }),
    );
    return harden(fromEntries(chainToAcctStatus));
  })();

  traceFlow('EVM accounts pre-computed', keys(evmAcctInfo));
  const nobleNeeded =
    moves.some(m => [m.src, m.dest].includes('@noble')) ||
    // V1 EVM-to-Agoric CCTP mints to the portfolio's Noble forwarding address,
    // so the NFA must be registered even though Noble is not a plan endpoint.
    // Revisit if a future CCTP version transfers directly to Agoric.
    todo.some(({ how, dest }) => how === CCTP.how && dest === '@agoric');
  const nobleInfo = await (nobleNeeded
    ? forChain('noble', async () => {
        await null;
        const progressTracker = features?.useProgressTracker
          ? agoric.lca.makeProgressTracker()
          : undefined;
        const optsArgs = progressTracker ? [{ progressTracker }] : [];
        try {
          void publishProvideAccountProgress(
            progressTracker,
            SETUP_STEP,
            'makeDestAccount',
          );
          const result = await provideNobleAccount(
            orch,
            ctx,
            kit,
            traceFlow,
            ...optsArgs,
          );
          return result;
        } finally {
          progressTracker?.finish();
        }
      })
    : undefined);
  const accounts: AccountsByChain = {
    agoric,
    ...(nobleInfo && { noble: nobleInfo }),
    ...evmAcctInfo,
  };
  traceFlow('accounts for trackFlow', keys(accounts));

  const progressPowers = features?.useProgressTracker
    ? { resolverClient: ctx.resolverClient, phasesForStep }
    : undefined;
  await trackFlow(
    reporter,
    flowReporter,
    todo,
    flowId,
    traceFlow,
    accounts,
    order,
    progressPowers,
  );
  traceFlow('stepFlow done');
};

/**
 * Historical flow that ran client-supplied steps from a Rebalance offer.
 * Offers can no longer carry a plan and the Rebalance invitation
 * now waits for the planner like SimpleRebalance, so nothing starts this flow.
 * It stays registered because async-flow requires it across upgrades.
 */
export const rebalance = (async (
  _orch: Orchestrator,
  _ctx: PortfolioInstanceContext,
  _seat: ZCFSeat,
  // `flow` only for activations replaying from before AGO-1662
  offerArgs: OfferArgsFor['rebalance'] & LegacyOfferPlan,
  kit: GuestInterface<PortfolioKit>,
  startedFlow?: PortfolioStartedFlow,
  _config?: FlowConfig,
) => {
  // Tombstone. Supported clients never sent a plan, so no activation is
  // expected to still be in progress. Any that is stays stuck: none should
  // need to keep running. Replay runs this on each restart, so the log line
  // shows whether any remain.
  //
  // The legacy body's first host call was this same `getPortfolioId()`, and
  // every replay since it was added has made that call first. So it matches
  // the log of any activation that still replays.
  const id = kit.reader.getPortfolioId();
  const traceP = makeTracer('rebalance').sub(`portfolio${id}`);
  traceP('stuck legacy activation', {
    flowId: startedFlow?.flowId,
    steps: offerArgs.flow?.length,
  });
  return new Promise(() => {});
}) satisfies OrchestrationFlow;
harden(rebalance);

export const parseInboundTransfer = (async (
  _orch: Orchestrator,
  _ctx: PortfolioInstanceContext,
  _packet: VTransferIBCEvent['packet'],
  _kit: PortfolioKit,
): Promise<Awaited<ReturnType<LocalAccount['parseInboundTransfer']>>> => {
  throw Error('obsolete');
}) satisfies OrchestrationFlow;

const eventAbbr = ({ packet }: VTransferIBCEvent) => ({
  destination_channel: packet.destination_channel,
  destination_port: packet.destination_port,
  sequence: packet.sequence,
});

export type OnTransferContext = Pick<
  PortfolioInstanceContext,
  'transferChannels'
> & {
  resolverService: GuestInterface<ResolverKit['service']>;
};

/**
 * Resolve CCTP transfer completion by looking up and settling the transaction.
 *
 * @param parsed - authenticated inbound transfer data (in particular: amount)
 * @param destination - of tx to be resolved
 * @param resolverService
 * @returns Promise<boolean> - true if transaction was found and settled, false otherwise
 */
const resolveCCTPIn = (
  parsed: Awaited<ReturnType<LocalAccount['parseInboundTransfer']>>,
  destination: AccountId,
  resolverService: GuestInterface<ResolverKit['service']>,
  traceUpcall: TraceLogger,
): boolean => {
  traceUpcall('CCTPin', parsed);
  // XXX check parsed.amount is USDC-on-Agoric
  const txId = resolverService.lookupTx({
    type: TxType.CCTP_TO_AGORIC,
    destination,
    amountValue: parsed.amount.value,
  });
  if (!txId) {
    traceUpcall('lookupTx found nothing');
    return false;
  }
  resolverService.settleTransaction({ status: 'success', txId });
  return true;
};

/**
 * Handle notification of transfer in/out of agoric LCA (@agoric)
 *
 * Prompt.
 */
export const onAgoricTransfer = (async (
  _orch: Orchestrator,
  ctx: OnTransferContext,
  event: VTransferIBCEvent,
  pKit: PortfolioKit,
): Promise<boolean> => {
  const { reader } = pKit;
  const pId = reader.getPortfolioId();
  const traceUpcall = makeTracer('upcall').sub(`portfolio${pId}`);
  traceUpcall('event', eventAbbr(event));
  if (event.packet.destination_port !== 'transfer') return false;

  const { transferChannels, resolverService } = ctx;
  const { destination_channel: packetDest } = event.packet;
  const lca = reader.getLocalAccount();

  await null;

  switch (packetDest) {
    case transferChannels.noble.channelId: {
      const parsed = await lca.parseInboundTransfer(event.packet);
      return resolveCCTPIn(
        parsed,
        coerceAccountId(lca.getAddress()),
        resolverService,
        traceUpcall,
      );
    }
    default:
      switch (event.packet.source_channel) {
        case transferChannels.axelar?.channelId:
          traceUpcall('ignore packet to axelar');
          break;
        case transferChannels.noble.channelId:
          traceUpcall('ignore packet to noble');
          break;
        default: {
          const parsed = await lca.parseInboundTransfer(event.packet);
          traceUpcall('ignore packet: unknown src/dest', parsed);
        }
      }
      return false;
  }
}) satisfies OrchestrationFlow;

/**
 * Handler to make a portfolio and, optionally, open yield positions.
 * Supports opening from a cosmos or EVM wallet, with the deposit coming from
 * the Zoe seat or via an EVM-signed Permit2 transfer respectively.
 *
 * **Input Validation**: ASSUME caller validates args
 *
 * @param orch
 * @param ctx
 * @param seat - proposal guarded as per {@link makeProposalShapes}
 * @param offerArgs - guarded as per {@link makeOfferArgsShapes}
 * returns following continuing invitation pattern,
 * with a topic for the portfolio.
 */
export const openPortfolio = (async (
  orch: Orchestrator,
  ctx: PortfolioBootstrapContext,
  seat: ZCFSeat,
  // `flow` only for activations replaying from before AGO-1662
  offerArgs: OfferArgsFor['openPortfolio'] & LegacyOfferPlan,
  madeKit?: GuestInterface<PortfolioKit>,
  openConfig?: FlowConfig & {
    /**
     * A config flag for new invocations of `openPortfolio` to call `startFlow`
     * and provide `executePlan` with a `startedFlow`.
     */
    explicitStartFlow?: boolean;
  },
  evmDepositDetails?: {
    fromChain: AxelarChain;
    amount: NatAmount;
    permitDetails: PermitDetails;
  },
) => {
  const { explicitStartFlow, ...flowConfig } = openConfig ?? {};
  const config = openConfig !== undefined ? flowConfig : undefined;
  const features = config?.features;
  // The contract wrapper omits openConfig when replaying activations created
  // before flow configuration was introduced. Keep their eager provisioning
  // sequence intact; only newly-created EVM opens defer Noble provisioning.
  const needsNobleNow =
    evmDepositDetails === undefined || openConfig === undefined;
  await null; // see https://github.com/Agoric/agoric-sdk/wiki/No-Nested-Await
  const trace = makeTracer('openPortfolio');
  try {
    const { makePortfolioKit, ...ctxI } = ctx;
    const { inertSubscriber } = ctxI;
    const kit = madeKit ?? makePortfolioKit();
    const id = kit.reader.getPortfolioId();
    const traceP = trace.sub(`portfolio${id}`);
    traceP('portfolio opened');
    let initiatingOperation: OpenPortfolioInitiatingOperation | undefined;
    if (offerArgs.targetAllocation && !offerArgs.flow) {
      const { targetAllocation } = offerArgs;
      const policyVersion = kit.manager.setTargetAllocation(targetAllocation);
      // `policyVersion` replays as the historically-logged return value of
      // this host call; for flows already in flight when `setTargetAllocation`
      // was changed to return it, that's `undefined` (pre-upgrade behavior).
      // Omit `initiatingOperation` rather than publish a broken result.
      if (policyVersion != null) {
        initiatingOperation = {
          type: 'openPortfolio',
          targetAllocation,
          status: 'ok',
          result: { policyVersion },
        };
      }
    }

    // A Cosmos-wallet open provisions the Noble ICA and registers the NFA here.
    // A new ETH-wallet open defers both to the first flow step that needs a
    // Noble account, where a provisioning failure is handled as an ordinary
    // flow-step failure. Replaying legacy opens retain their eager host-call
    // sequence because openConfig is omitted by the contract wrapper.
    // TODO provide a way to recover if any of these provisionings fail
    // SEE https://github.com/Agoric/agoric-private/issues/488
    if (openConfig === undefined) {
      await setupPortfolioAccountsLegacy(orch, ctxI, kit, traceP, features);
    } else {
      await setupPortfolioAccounts(
        orch,
        ctxI,
        kit,
        traceP,
        needsNobleNow,
        features,
      );
    }

    const give = seat.getProposal()
      .give as ProposalType['openPortfolio']['give'];
    try {
      if (offerArgs.flow) {
        // Only activations from before AGO-1662 get here. The tombstone never
        // settles, so they stay stuck rather than diverge on replay. Replay
        // logs this on each restart, so we can tell whether this branch can go.
        traceP('legacy open with a plan in the offer');
        await rebalance(orch, ctxI, seat, offerArgs, kit, undefined, config);
      } else if (offerArgs.targetAllocation) {
        let depositFlowDetail: FlowDetail | undefined;
        let depositOptions: ExecutePlanOptions | undefined;

        if (evmDepositDetails) {
          const { fromChain, amount, permitDetails } = evmDepositDetails;
          depositFlowDetail = {
            type: 'deposit',
            amount,
            fromChain,
            ...(initiatingOperation && { initiatingOperation }),
          };
          depositOptions = {
            evmDepositDetail: { ...permitDetails, fromChain },
          };
        } else if (give.Deposit) {
          depositFlowDetail = {
            type: 'deposit',
            amount: give.Deposit,
            ...(initiatingOperation && { initiatingOperation }),
          };
        }

        if (depositFlowDetail) {
          // Historical openPortfolio flows would rely on the backwards compatibility of
          // `executePlan` to call `startFlow`. For new invocations (`explicitStartFlow`
          // set to `true`), we instead call `startFlow` here.
          // This approach is needed to maintain replay compatibility of historical invocations.
          const flowArgs: [
            FlowDetail | undefined,
            PortfolioStartedFlow | undefined,
          ] = explicitStartFlow
            ? [
                undefined,
                kit.manager.startFlow(depositFlowDetail, offerArgs.flow),
              ]
            : [depositFlowDetail, undefined];
          await executePlan(
            orch,
            ctxI,
            seat,
            offerArgs,
            kit,
            ...flowArgs,
            config,
            depositOptions,
          );
        }
      }
    } catch (err) {
      traceP('⚠️ initial flow failed', err);
      if (!seat.hasExited()) seat.fail(err);
    }

    const publicSubscribers: GuestInterface<PublicSubscribers> = {
      portfolio: {
        description: 'Portfolio',
        storagePath: await kit.reader.getStoragePath(),
        subscriber: inertSubscriber as any,
      },
    };
    return harden({
      invitationMakers: kit.invitationMakers,
      publicSubscribers,
    });
    /* c8 ignore start */
  } catch (err) {
    // XXX async flow DX: stack traces don't cross vow boundaries?
    trace('🚨 openPortfolio flow failed', err);
    throw err;
    /* c8 ignore end */
  } finally {
    if (!seat.hasExited()) seat.exit();
  }
}) satisfies OrchestrationFlow;
harden(openPortfolio);

/**
 * Historical Open a portfolio from an EVM-signed Permit2
 * See openPortfolio for the replacement
 */
export const openPortfolioFromPermit2 = (async () => {
  // Tombstone in favor of openPortfolio with evmDepositDetails
  return new Promise(() => {});
}) satisfies OrchestrationFlow;
harden(openPortfolioFromPermit2);

export const makeLCA = (async (orch: Orchestrator): Promise<LocalAccount> => {
  const agoricChain = await orch.getChain('agoric');
  return agoricChain.makeAccount();
}) satisfies OrchestrationFlow;
harden(makeLCA);

const queuePermit2Step = async (
  pKit: GuestInterface<PortfolioKit>,
  ctx: PortfolioInstanceContext,
  details: {
    gmpChain: Chain<{ chainId: string }>;
    steps: MovementDesc[];
    permit2Payload: PermitDetails['permit2Payload'];
    isRouterSpender: boolean;
    fromChain: AxelarChain;
    chainInfo: BaseChainInfo<'eip155'>;
    config?: FlowConfig;
  },
) => {
  const {
    gmpChain,
    steps,
    permit2Payload,
    isRouterSpender,
    fromChain,
    chainInfo,
  } = details;
  const permitStep = steps.find(
    step => step.src === `+${fromChain}` && step.dest === `@${fromChain}`,
  );
  if (!permitStep) {
    throw Fail`permit2 step missing for ${q(fromChain)}`;
  }
  if (!permitStep.fee) {
    throw Fail`permit2 step missing fee for ${q(fromChain)}`;
  }
  const feeAmount = permitStep.fee;
  const lca = pKit.reader.getLocalAccount();
  const gmp = {
    chain: gmpChain,
    fee: feeAmount.value,
  };

  const progressTracker = details.config?.features?.useProgressTracker
    ? lca.makeProgressTracker()
    : undefined;

  const provideEVMAccountWithPermit = isRouterSpender
    ? provideEVMRoutedAccountWithPermit
    : provideEVMLegacyAccountWithPermit;

  // For openPortfolio: atomic createAndDeposit via depositFactory
  const acct = provideEVMAccountWithPermit(
    fromChain,
    chainInfo,
    gmp,
    lca,
    ctx,
    pKit,
    permit2Payload,
    { progressTracker },
  );

  // We made the progressTracker above, so we must finalize it.
  const done = progressTracker
    ? acct.done.finally(() => progressTracker.finish())
    : acct.done;

  return [
    {
      src: permitStep.src,
      dest: permitStep.dest,
      done,
      ...(progressTracker ? { progressTracker } : {}),
    },
  ];
};

// XXX too many args. should use named properties
/**
 * Offer handler to execute a planned flow of asset movements. It takes
 * responsibility for the `seat` and exits it when done.
 */
export const executePlan = (async (
  orch: Orchestrator,
  ctx: PortfolioInstanceContext,
  seat: ZCFSeat,
  offerArgs: { flow?: MovementDesc[] },
  pKit: GuestInterface<PortfolioKit>,
  flowDetail?: FlowDetail,
  startedFlow?: PortfolioStartedFlow,
  config?: FlowConfig,
  options?: ExecutePlanOptions,
): Promise<`flow${number}`> => {
  const pId = pKit.reader.getPortfolioId();
  const traceP = makeTracer(`portfolio${pId}`);

  // XXX for backwards compatibility, startedFlow may be undefined
  const { stepsP, flowId } =
    startedFlow ??
    (flowDetail
      ? pKit.manager.startFlow(flowDetail, offerArgs.flow)
      : Fail`executePlan requires either startedFlow or flowDetail`);
  const traceFlow = traceP.sub(`flow${flowId}`);
  if (!offerArgs.flow) traceFlow('waiting for steps from planner');
  const flowReporter = makeFlowReporter(pKit.reporter, flowId, flowDetail);

  await null;
  try {
    // idea: race with seat.getSubscriber()
    const resolved = await (stepsP as unknown as Promise<FlowPlanResult>); // XXX Guest/Host types UNTIL #9822
    // Pure normalization only: no new host interactions or awaits on replay.
    const { plan, boundSteps } =
      !Array.isArray(resolved) && !('flow' in resolved) && 'plan' in resolved
        ? resolved
        : { plan: resolved, boundSteps: undefined };
    const steps = Array.isArray(plan) ? plan : plan.flow;
    if (Array.isArray(resolved) || 'flow' in resolved) {
      // Only pre-upgrade plans replayed from the journal have this shape.
      // This trace runs on every replay, identifying remaining legacy flows.
      // Once those flows are known to be stuck, a later upgrade can replace
      // this branch with a tombstone without stranding legitimate waits.
      traceFlow('legacy plan result', { steps: steps.length });
    }
    assertExecutionBindings(steps, boundSteps, ctx);
    let queuedSteps: ExecutePlanOptions['queuedSteps'];
    if (options?.evmDepositDetail) {
      const { fromChain, permit2Payload, spender } = options.evmDepositDetail;
      // Only use queuePermit2Step for openPortfolio (spender = depositFactory/router).
      // Deposits to existing portfolios use the depositFromEVM case in stepFlow.

      const isRouterSpender = sameEvmAddress(
        spender,
        ctx.contracts[fromChain].remoteAccountRouter,
      );
      const isRepresentativeSpender =
        isRouterSpender ||
        sameEvmAddress(spender, ctx.contracts[fromChain].depositFactory);
      if (isRepresentativeSpender) {
        const gmpChain = await orch.getChain('axelar');
        const chainInfo = await (await orch.getChain(fromChain)).getChainInfo();
        queuedSteps = await queuePermit2Step(pKit, ctx, {
          gmpChain,
          steps,
          permit2Payload,
          isRouterSpender,
          fromChain,
          chainInfo,
          config,
        });
      }
    }
    if (steps.length === 0) {
      traceFlow('no steps to execute');
      flowReporter.publishStatus({ state: 'done' });
      return `flow${flowId}`;
    }
    await stepFlow(
      orch,
      ctx,
      seat,
      plan,
      pKit,
      traceP,
      flowId,
      flowReporter,
      config,
      {
        queuedSteps,
        evmDepositDetail: options?.evmDepositDetail,
        ...(boundSteps && {
          boundSteps,
        }),
      },
    );
    return `flow${flowId}`;
  } catch (err) {
    if (!seat.hasExited()) seat.fail(err);
    // Don't overwrite the attribution of a failure published deeper in the
    // flow, e.g. which step failed.
    if (!flowReporter.failurePublished()) {
      flowReporter.publishFailure({
        step: 0,
        how: `await plan`,
        error: errmsg(err),
      });
    }
    throw err;
  } finally {
    // The seat must be exited no matter what to avoid leaks
    if (!seat.hasExited()) seat.exit();
    // XXX flow.finish() would eliminate the possibility of sending the wrong one,
    // at the cost of an exo (or Far?)
    pKit.reporter.finishFlow(flowId);
  }
}) satisfies OrchestrationFlow;
harden(executePlan);
