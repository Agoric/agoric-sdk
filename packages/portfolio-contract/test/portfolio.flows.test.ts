/**
 * @file openPortfolio flow tests; especially failure modes.
 *
 * @see {@link snapshots/portfolio-open.test.ts.md} for expected call logs.
 *
 * To facilitate review of snapshot diffs, add new tests *at the end*.
 */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';

import type { GuestInterface } from '@agoric/async-flow';
import { AmountMath, type NatAmount } from '@agoric/ertp';
import { makeTracer, mustMatch, typedEntries } from '@agoric/internal';
import { makeExpectUnhandledRejectionMacro } from '@agoric/internal/src/lib-nodejs/ava-unhandled-rejection.js';
import { documentStorageSchema } from '@agoric/internal/src/storage-test-utils.js';
import { eventLoopIteration } from '@agoric/internal/src/testing-utils.js';

import { type AccountId, type Orchestrator } from '@agoric/orchestration';
import { parseAccountId } from '@agoric/orchestration/src/utils/address.js';
import { makeZoeTools } from '@agoric/orchestration/src/utils/zoe-tools.js';
import {
  decodeFunctionData,
  encodeFunctionData,
  decodeAbiParameters,
  getAbiItem,
  getAddress,
  toFunctionSelector,
} from 'viem';
import {
  type AxelarChain,
  type FlowDetail,
  type FlowConfig,
  type FundsFlowPlan,
  type TargetAllocation,
} from '@agoric/portfolio-api';
import {
  DEFAULT_FLOW_CONFIG,
  RebalanceStrategy,
  SupportedChain,
  YieldProtocol,
} from '@agoric/portfolio-api/src/constants.js';
import type { PermitDetails } from '@agoric/portfolio-api/src/evm-wallet/message-handler-helpers.js';
import type { VTransferIBCEvent } from '@agoric/vats';
import type { ZCF, ZCFSeat } from '@agoric/zoe';
import { Far } from '@endo/far';
import { passStyleOf } from '@endo/pass-style';
import { makePromiseKit } from '@endo/promise-kit';
import { hexToBytes } from '@noble/hashes/utils';
import type { Address } from 'abitype';
import type { Assertions } from 'ava';
import { aavePoolABI } from '../src/interfaces/aave.ts';
import { compoundABI } from '../src/interfaces/compound.ts';
import { erc20ABI } from '../src/interfaces/erc20.ts';
import {
  bundler3ABI,
  generalAdapter1ABI,
} from '../src/interfaces/morpho-bundler3.ts';
import { merkleDistributorABI } from '../src/interfaces/merkle-distributor.ts';
import { oneInchRouterABI } from '../src/interfaces/one-inch.ts';
import {
  universalRouterABI,
  balanceCheckErc20Schema,
} from '../src/interfaces/universal-router.ts';
import {
  provideEVMAccount,
  provideEVMAccountWithPermit,
  sendGMPContractCall,
  sendPermit2GMP,
} from '../src/axelar-gmp-legacy.flows.ts';
import {
  provideEVMAccount as provideEVMRoutedAccount,
  provideEVMAccountWithPermit as provideEVMRoutedAccountWithPermit,
  sendPermit2GMP as sendPermit2RoutedGMP,
  sendGMPContractCall as sendRoutedGMPContractCall,
} from '../src/axelar-gmp-router.flows.ts';
import {
  type PortfolioKit,
  type ResolvedFlowPlan,
} from '../src/portfolio.exo.ts';
import {
  makeErrorList,
  provideCosmosAccount,
  provideNobleAccount,
  executePlan as rawExecutePlan,
  openPortfolio as rawOpenPortfolio,
  wayFromSrcToDest,
  type PortfolioInstanceContext,
} from '../src/portfolio.flows.ts';
import type { EVMContractAddresses } from '../src/portfolio.contract.ts';
import { CCTPv2, type EVMContext } from '../src/pos-evm.flows.ts';
import {
  agoricToNoble,
  makeSwapLockMessages,
  makeUnlockSwapMessages,
  nobleToAgoric,
  protocolUSDN,
} from '../src/pos-usdn.flows.ts';
import { type MovementDesc } from '../src/type-guards-steps.ts';
import {
  makeProposalShapes,
  PoolPlaces,
  type PoolKey,
} from '../src/type-guards.ts';
import { predictWalletAddress } from '../src/utils/evm-orch-factory.ts';
import { makePortfolioSteps } from '../tools/plan-transfers.ts';
import {
  decodeCreateAndDepositPayload,
  decodeFunctionCall,
  decodeMultiCalls,
} from './abi-utils.ts';
import {
  BLD,
  USDC,
  docOpts,
  makeMockSeat,
  makePermitDetails,
  mocks,
  silent,
  type Mocks,
} from './flow-test-kit.ts';
import {
  axelarIdsMock,
  contractsMock,
  gmpAddresses,
  planUSDNDeposit,
} from './mocks.ts';
import {
  axelarCCTPConfig,
  makeIncomingVTransferEvent,
  makeStorageTools,
} from './supports.ts';

const expectUnhandled = makeExpectUnhandledRejectionMacro({
  test,
  importMetaUrl: import.meta.url,
});

// Keep the test suite's feature defaults; bindings use resolveExecutionPlan directly.
const executePlan: typeof rawExecutePlan = (
  orch,
  ctx,
  seat,
  offerArgs,
  pKit,
  flowDetail,
  startedFlow,
  config = DEFAULT_FLOW_CONFIG,
  ...args
) =>
  rawExecutePlan(
    orch,
    ctx,
    seat,
    offerArgs,
    pKit,
    flowDetail,
    startedFlow,
    config,
    ...args,
  );

const openPortfolio: typeof rawOpenPortfolio = (
  orch,
  ctx,
  seat,
  offerArgs,
  madeKit,
  config = DEFAULT_FLOW_CONFIG,
  ...args
) => rawOpenPortfolio(orch, ctx, seat, offerArgs, madeKit, config, ...args);

/**
 * Run steps the way the planner supplies them, but given up front.
 * Unlike the tombstoned `rebalance` flow, `executePlan` rejects when a step
 * fails.
 */
const executeSteps = (
  orch: Orchestrator,
  ctx: PortfolioInstanceContext,
  seat: ZCFSeat,
  offerArgs: { flow: MovementDesc[] },
  pKit: GuestInterface<PortfolioKit>,
  config?: FlowConfig,
) =>
  executePlan(
    orch,
    ctx,
    seat,
    offerArgs,
    pKit,
    { type: 'rebalance' },
    undefined,
    config,
  );

/**
 * Run a plan with the bindings the contract derives from signed evidence, the
 * way delegated plans are resolved.
 */
const executeBoundPlan = (
  orch: Orchestrator,
  ctx: PortfolioInstanceContext,
  seat: ZCFSeat,
  plan: { flow: MovementDesc[] },
  boundSteps: NonNullable<ResolvedFlowPlan['boundSteps']>,
  pKit: GuestInterface<PortfolioKit>,
  config?: FlowConfig,
) => {
  const started = pKit.manager.startFlow({ type: 'rebalance' });
  pKit.manager.resolveExecutionPlan(
    started.flowId,
    harden({ plan, boundSteps }),
  );
  return executePlan(orch, ctx, seat, {}, pKit, undefined, started, config);
};

const REWARD_TOKEN = '0x0000000000000000000000000000000000000abc' as const;

/** A bound Aave claim, as derived from signed `aaveClaims` evidence. */
const makeAaveClaim = (chain: AxelarChain) =>
  harden({
    kind: 'claimRewards',
    protocol: 'aave',
    src: `Aave_${chain}`,
    account: `@${chain}`,
    controller: contractsMock[chain].aaveRewardsController,
    asset: contractsMock[chain].aaveUSDC,
    tokenId: REWARD_TOKEN,
    expectedAmount: 1_234_567n,
  } as const);

/** A bound 1inch swap, as derived from signed `oneInchSwaps` instructions. */
const makeOneInchSwap = (chain: AxelarChain, minAmountOut: bigint) =>
  harden({
    kind: 'swap',
    provider: '1inch',
    account: `@${chain}`,
    router: contractsMock[chain].oneInchRouter!,
    tokenIn: REWARD_TOKEN,
    tokenOut: contractsMock[chain].usdc,
    amountIn: 5_000_000n,
    quotedAmountOut: minAmountOut,
    minAmountOut,
    executor: '0x2222222222222222222222222222222222222222', // opaque to us
    srcReceiver: '0x3333333333333333333333333333333333333333', // opaque to us
    data: '0xdeadbeef', // opaque executor calldata
    calldataSuffix: '0x1a2b3c4d', // as appended by the 1inch API
  } as const);

/**
 * Open a portfolio the way production does: the offer names a target
 * allocation, then the planner supplies `flow` for the opening deposit.
 */
const openWithPlan = async (
  { orch, ctx, storage }: Pick<Mocks, 'orch' | 'ctx' | 'storage'>,
  seat: ZCFSeat,
  flow: MovementDesc[],
) => {
  const targetAllocation: TargetAllocation = {};
  for (const { dest, amount } of flow) {
    if (/^[@<+-]/.test(dest)) continue;
    const key = dest as keyof TargetAllocation;
    targetAllocation[key] = (targetAllocation[key] ?? 0n) + amount.value;
  }
  const kit = await ctx.makePortfolioKit();
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus } = makeStorageTools(storage);
  let settled = false;
  const openP = openPortfolio(
    orch,
    ctx,
    seat,
    {
      targetAllocation: keys(targetAllocation).length
        ? targetAllocation
        : { USDN: 1n },
    },
    kit,
  ).finally(() => {
    settled = true;
  });
  while (!settled) {
    await eventLoopIteration();
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId).catch(
      () => ({ flowsRunning: {} }),
    );
    const [flowKey] = keys(flowsRunning);
    if (flowKey) {
      kit.planner.resolveFlowPlan(Number(flowKey.replace('flow', '')), flow);
      break;
    }
  }
  return openP;
};

const { make } = AmountMath;
const { keys } = Object;
const vaults = {
  rwa: {
    id: 'ERC4626_morphoGauntletUsdcRwa_Ethereum',
    address: contractsMock.Ethereum.ERC4626_morphoGauntletUsdcRwa_Ethereum!,
  },
  u2: {
    id: 'ERC4626_vaultU2_Ethereum',
    address: contractsMock.Ethereum.ERC4626_vaultU2_Ethereum!,
  },
  replacement: { address: '0x0000000000000000000000000000000000000003' },
} as const;

const makeShareWithdrawalCase = ({
  minimumProceeds = 0n,
  observedShares = 50n,
} = {}) => {
  const step1: MovementDesc = {
    src: vaults.rwa.id,
    dest: '@Ethereum',
    amount: make(USDC, minimumProceeds),
    withdraw: { max: true },
  };
  const boundSteps: NonNullable<ResolvedFlowPlan['boundSteps']> = {
    0: {
      kind: 'redeemShares',
      src: vaults.rwa.id,
      vaultAddress: vaults.rwa.address,
      shares: observedShares,
      ...(minimumProceeds > 0n && { minimumProceeds }),
    },
  };
  return { step1, boundSteps };
};

const makeFullExitCase = async (
  principal?: 'Aave_Ethereum' | 'Compound_Ethereum',
) => {
  const { orch, ctx, offer, txResolver, resolverService, storage } = mocks(
    {},
    { Deposit: make(USDC, 1_000_000n) },
  );
  const kit = await ctx.makePortfolioKit();
  await provideCosmosAccount(orch, 'agoric', kit, silent);
  const accountP = provideEVMAccount(
    'Ethereum',
    axelarCCTPConfig.Ethereum,
    { chain: await orch.getChain('axelar'), fee: 100n },
    kit.reader.getLocalAccount(),
    ctx,
    kit,
  );
  await offer.factoryPK.promise;
  await txResolver.drainPending();
  const accountInfo = await accountP;
  await accountInfo.ready;
  offer.log.length = 0;
  const executeExit = ({
    observedShares,
    minimumProceeds = 0n,
    delayed = false,
  }: {
    delayed?: boolean;
    observedShares: bigint;
    minimumProceeds?: bigint;
  }) => {
    const fixture = makeShareWithdrawalCase({
      minimumProceeds,
      observedShares,
    });
    const { step1 } = fixture;
    let { boundSteps } = fixture;
    if (principal) {
      step1.src = principal;
      const protocolAddress =
        principal === 'Aave_Ethereum'
          ? contractsMock.Ethereum.aavePool
          : contractsMock.Ethereum.compound;
      boundSteps = {
        0: {
          kind: 'withdrawMax',
          src: principal,
          protocolAddress,
          tokenAddress: contractsMock.Ethereum.usdc,
          amount: observedShares,
          ...(minimumProceeds > 0n && { minimumProceeds }),
        },
      };
    }
    const started = kit.manager.startFlow({ type: 'rebalance' });
    const envelope = harden({
      plan: { flow: [{ ...step1, fee: make(BLD, 100n) }] },
      boundSteps,
    });
    const resolvePlan = () =>
      kit.manager.resolveExecutionPlan(started.flowId, envelope);
    if (!delayed) resolvePlan();
    const result = rawExecutePlan(
      orch,
      ctx,
      makeMockSeat({}, undefined, offer.log),
      {},
      kit,
      undefined,
      started,
      DEFAULT_FLOW_CONFIG,
    );
    if (delayed) void eventLoopIteration().then(resolvePlan);
    return result;
  };
  const redemptionQuantities = () =>
    offer.log.flatMap(({ _method, opts }) => {
      if (_method !== 'transfer' || typeof opts?.memo !== 'string') return [];
      const { calls } = decodeFunctionCall(opts.memo, [
        'redeem(uint256,address,address)',
      ]);
      return calls.map(call => call.args![0]);
    });
  return {
    kit,
    remoteAddress: accountInfo.remoteAddress,
    log: offer.log,
    txResolver,
    resolverService,
    storage,
    executeExit,
    redemptionQuantities,
  };
};
/* eslint-disable no-underscore-dangle */
/* We use _method to get it to sort before other properties. */

test('open portfolio with no positions', async t => {
  const { orch, ctx, offer, storage, cosmosId } = mocks();
  const { log, seat } = offer;

  const shapes = makeProposalShapes(USDC);
  mustMatch(seat.getProposal(), shapes.openPortfolio);

  const actual = await openPortfolio(orch, ctx, seat, {});
  t.log(log.map(msg => msg._method).join(', '));

  t.like(log, [
    { _method: 'monitorTransfers' },
    {
      _method: 'transfer',
      address: { chainId: await cosmosId('noble') },
    },
    { _method: 'exit' },
  ]);
  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

// XXX unlock too. use snapshot
test('Noble Dollar Swap, Lock messages', async t => {
  const { cosmosId } = mocks();
  const nobleId = await cosmosId('noble');

  const signer =
    'noble1reheu4ym85k9gktyf9vzhzt0zvqym9txwejsj4vaxdrw98wm4emsddarrd' as const;
  {
    const actual = makeSwapLockMessages(
      { value: signer, chainId: nobleId, encoding: 'bech32' },
      1200000n,
      { usdnOut: 1188000n, vault: 1 },
    );
    t.snapshot(actual, 'swap 1.2USDC for 1.188USDN');
  }

  {
    const actual = makeSwapLockMessages(
      { value: 'noble1test', chainId: nobleId, encoding: 'bech32' },
      5_000n * 1_000_000n,
      { vault: 1 },
    );
    t.snapshot(actual, 'swap 5K USDC at parity');
  }

  {
    const actual = makeUnlockSwapMessages(
      { value: 'noble1test', chainId: nobleId, encoding: 'bech32' },
      5_000n * 1_000_000n,
      { vault: 1, usdnOut: 4_900n * 1_000_000n },
    );
    t.snapshot(actual, 'un-swap 5K USDN < parity');
  }
});

test('makeSwapLockMessages uses parity amount for MsgLock when usdnOut is omitted', async t => {
  const { cosmosId } = mocks();
  const nobleId = await cosmosId('noble');

  const actual = makeSwapLockMessages(
    { value: 'noble1test', chainId: nobleId, encoding: 'bech32' },
    5_000n * 1_000_000n,
    { vault: 1 },
  );

  t.is(actual.msgSwap.min?.amount, '5000000000');
  t.is(
    actual.msgLock?.amount,
    '5000000000',
    'vaulted parity swap should not encode MsgLock amount as "undefined"',
  );
});

test('makePortfolioSteps for USDN position', async t => {
  const actual = await makePortfolioSteps({
    USDN: make(USDC, 50n * 1_000_000n),
  });

  const amount = make(USDC, 50n * 1_000_000n);
  const detail = { usdnOut: 49499999n };
  t.deepEqual(actual, {
    give: { Deposit: { brand: USDC, value: 50_000_000n } },
    steps: [
      { src: '<Deposit>', dest: '@agoric', amount },
      { src: '@agoric', dest: '@noble', amount },
      { src: '@noble', dest: 'USDNVault', amount, detail },
    ],
  });
});

test('open portfolio with USDN position', async t => {
  const { give, steps } = await makePortfolioSteps({
    USDN: make(USDC, 50_000_000n),
  });
  const { orch, ctx, offer, storage, cosmosId, txResolver } = mocks({}, give);
  const { log, seat } = offer;

  const shapes = makeProposalShapes(USDC);
  mustMatch(seat.getProposal(), shapes.openPortfolio);

  const actual = await openWithPlan({ orch, ctx, storage }, seat, steps);
  t.log(log.map(msg => msg._method).join(', '));

  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: await cosmosId('noble') } },
    { _method: 'localTransfer', sourceSeat: seat },
    { _method: 'transfer', address: { chainId: await cosmosId('noble') } },
    { _method: 'executeEncodedTx', _cap: 'noble11056' },
    { _method: 'exit' },
  ]);
  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  // Needed due to an incomplete mock of IBC ack processing.
  await txResolver.drainPending();
  await documentStorageSchema(t, storage, docOpts);

  const { getPortfolioStatus } = makeStorageTools(storage);
  const { flowsRunning = {} } = await getPortfolioStatus(1);
  t.deepEqual(flowsRunning, {}, 'all flows are done by now');
});

const openAndTransfer = test.macro(
  async (
    t,
    goal: Partial<Record<YieldProtocol, NatAmount>>,
    makeEvents: () => VTransferIBCEvent[],
  ) => {
    const { give, steps } = await makePortfolioSteps(goal, { feeBrand: BLD });
    const { orch, ctx, offer, storage, tapPK, txResolver } = mocks({}, give);
    const { log, seat } = offer;

    const [actual] = await Promise.all([
      openWithPlan({ orch, ctx, storage }, seat, steps),
      Promise.all([tapPK.promise, offer.factoryPK.promise]).then(
        async ([tap, _]) => {
          for (const event of makeEvents()) {
            t.log(`tap.receiveUpcall(${event})`);
            await tap.receiveUpcall(event);
          }
          await txResolver.drainPending();
        },
      ),
    ]);
    t.log(log.map(msg => msg._method).join(', '));

    t.snapshot(log, 'call log'); // see snapshot for call log
    t.is(passStyleOf(actual.invitationMakers), 'remotable');
    await documentStorageSchema(t, storage, docOpts);
  },
);

test(
  'open portfolio with Aave and USDN positions then inbound GMP',
  openAndTransfer,
  { Aave: make(USDC, 3_333_000_000n), USDN: make(USDC, 3_333_000_000n) },
  () => [],
);

test('open portfolio with Aave position', async t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const feeAcct = AmountMath.make(BLD, 50n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, storage, txResolver, cosmosId } = mocks(
    {},
    { Deposit: amount },
  );

  const [actual] = await Promise.all([
    openWithPlan({ orch, ctx, storage }, offer.seat, [
      { src: '<Deposit>', dest: '@agoric', amount },
      { src: '@agoric', dest: '@noble', amount },
      { src: '@noble', dest: '@Arbitrum', amount, fee: feeAcct },
      { src: '@Arbitrum', dest: 'Aave_Arbitrum', amount, fee: feeCall },
    ]),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      // Complete transactions.
      await txResolver.drainPending();
    }),
  ]);
  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  const nobleId = await cosmosId('noble');
  const axelarId = await cosmosId('axelar');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } },

    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    {
      _method: 'localTransfer',
      amounts: { Deposit: { value: 2_000_000n } },
    },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'depositForBurn' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    { _method: 'exit', _cap: 'seat' },
  ]);

  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

test.skip('reject missing fee before committing anything', t => {
  const amount = AmountMath.make(USDC, 300n);
  t.throws(() =>
    wayFromSrcToDest({ src: '@Arbitrum', dest: 'Compound_Arbitrum', amount }),
  );
});

test('open portfolio with Compound position', async t => {
  const { give, steps } = await makePortfolioSteps(
    { Compound: make(USDC, 2_000_000n) },
    { fees: { Compound: { Account: make(BLD, 300n), Call: make(BLD, 100n) } } },
  );
  const { orch, tapPK, ctx, offer, storage, txResolver, cosmosId } = mocks(
    {},
    give,
  );

  const [actual] = await Promise.all([
    openWithPlan({ orch, ctx: { ...ctx }, storage }, offer.seat, steps),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);
  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  const nobleId = await cosmosId('noble');
  const axelarId = await cosmosId('axelar');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    { _method: 'localTransfer', amounts: { Deposit: { value: 2_000_000n } } },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'depositForBurn' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    { _method: 'exit', _cap: 'seat' },
  ]);
  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

test.skip('handle failure in localTransfer from seat to local account', async t => {
  const amount = make(USDC, 100n);
  const { orch, ctx, offer, storage, cosmosId } = mocks(
    { localTransfer: Error('localTransfer from seat failed') },
    { Deposit: amount },
  );
  const { log, seat } = offer;

  const actual = await openWithPlan({ orch, ctx: { ...ctx }, storage }, seat, [
    { src: '<Deposit>', dest: '@agoric', amount },
  ]);
  t.log(log.map(msg => msg._method).join(', '));
  t.snapshot(log, 'call log');

  const nobleId = await cosmosId('noble');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'localTransfer', sourceSeat: seat },
    { _method: 'fail' },
  ]);
  t.log('we still get the invitationMakers and ICA address');
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

// IBC failure causes NFA set-up to fail
test.skip('handle failure in IBC transfer', async t => {
  const { give, steps } = await makePortfolioSteps({ USDN: make(USDC, 100n) });
  const { orch, ctx, offer, storage, cosmosId } = mocks(
    { transfer: Error('IBC is on the fritz!!') },
    give,
  );
  const { log, seat } = offer;

  const actual = await openWithPlan(
    { orch, ctx: { ...ctx }, storage },
    seat,
    steps,
  );
  t.log(log.map(msg => msg._method).join(', '));
  const nobleId = await cosmosId('noble');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'localTransfer', sourceSeat: seat },
    { _method: 'transfer', address: { chainId: nobleId } }, // failed
    { _method: 'withdrawToSeat' }, // unwind
    { _method: 'fail' },
  ]);
  t.snapshot(log, 'call log');
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

test.skip('handle failure in executeEncodedTx', async t => {
  const { give, steps } = await makePortfolioSteps({ USDN: make(USDC, 100n) });
  const { orch, ctx, offer, storage, cosmosId } = mocks(
    { executeEncodedTx: Error('exec swaplock went kerflewey') },
    give,
  );
  const { log, seat } = offer;

  const actual = await openWithPlan(
    { orch, ctx: { ...ctx }, storage },
    seat,
    steps,
  );
  t.log(log.map(msg => msg._method).join(', '));
  const nobleId = await cosmosId('noble');
  const agoricId = await cosmosId('agoric');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'localTransfer', sourceSeat: seat },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'executeEncodedTx', _cap: 'noble11056' }, // fail
    { _method: 'transfer', address: { chainId: agoricId } }, // unwind
    { _method: 'executeEncodedTx' }, // unwind
    { _method: 'withdrawToSeat' }, // unwind
    { _method: 'fail' },
  ]);
  t.snapshot(log, 'call log');
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

test.skip('handle failure in recovery from executeEncodedTx', async t => {
  const amount = make(USDC, 100n);
  const { orch, ctx, offer, storage, cosmosId } = mocks(
    {
      executeEncodedTx: Error('cannot swap. your money is no good here'),
      transfer: Error('road from noble washed out'),
    },
    { Deposit: amount },
  );
  const { log, seat } = offer;

  const detail = { usdnOut: 100n };
  const actual = await openWithPlan({ orch, ctx: { ...ctx }, storage }, seat, [
    { src: '<Deposit>', dest: '@agoric', amount },
    { src: '@agoric', dest: '@noble', amount },
    { src: '@noble', dest: 'USDNVault', amount, detail },
  ]);
  t.log(log.map(msg => msg._method).join(', '));
  const nobleId = await cosmosId('noble');
  const agoricId = await cosmosId('agoric');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'localTransfer', sourceSeat: seat },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'executeEncodedTx', _cap: 'noble11056' }, // fail
    { _method: 'transfer', address: { chainId: agoricId } }, // fail to recover
    { _method: 'fail' },
  ]);
  t.snapshot(log, 'call log');
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

test.skip('handle failure in sendGmp with Aave position', async t => {
  const amount = AmountMath.make(USDC, 300n);
  const feeAcct = AmountMath.make(BLD, 300n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, ctx, offer, storage, cosmosId } = mocks(
    { transfer: Error('ag->axelar: SOS!') },
    { Deposit: amount },
  );

  // Start the openPortfolio flow
  const portfolioPromise = openWithPlan(
    { orch, ctx: { ...ctx }, storage },
    offer.seat,
    [
      { src: '<Deposit>', dest: '@agoric', amount },
      { src: '@agoric', dest: '@noble', amount },
      { src: '@noble', dest: '@Arbitrum', amount, fee: feeAcct },
      { src: '@Arbitrum', dest: 'Aave_Arbitrum', amount, fee: feeCall },
    ],
  );

  const actual = await portfolioPromise;
  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  const axelarId = await cosmosId('axelar');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'localTransfer', amounts: { Account: { value: 300n } } },
    { _method: 'transfer', address: { chainId: axelarId } }, // fails
    { _method: 'withdrawToSeat' }, // sendGmp recovery
    { _method: 'fail' },
  ]);
  t.snapshot(log, 'call log');
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

test(
  'open portfolio with Compound and USDN positions then rebalance',
  openAndTransfer,
  { Aave: make(USDC, 3_333_000_000n), USDN: make(USDC, 3_333_000_000n) },
  () => [
    makeIncomingVTransferEvent({
      hookQuery: { rebalance: RebalanceStrategy.Preset },
      amount: 1_000_000_000n,
      denom: `transfer/channel-1/uusdc`,
    }),
  ],
);

test.skip('rebalance handles stepFlow failure correctly', async t => {
  const { orch, ctx, offer } = mocks(
    {
      // Mock a failure in IBC transfer
      transfer: Error('IBC transfer failed'),
    },
    { Deposit: make(USDC, 500n) },
  );

  const { log, seat } = offer;

  const badOfferArgs: { flow: MovementDesc[] } = {
    flow: [
      { src: '<Deposit>', dest: '@agoric', amount: make(USDC, 500n) },
      { src: '@agoric', dest: '@noble', amount: make(USDC, 500n) },
      // This will trigger the mocked transfer error
      { src: '@noble', dest: 'USDN', amount: make(USDC, 500n) },
    ],
  };

  const kit = await ctx.makePortfolioKit();
  await t.throwsAsync(() => executeSteps(orch, ctx, seat, badOfferArgs, kit));

  // Check that seat.fail() was called, not seat.exit()
  const seatCalls = log.filter(entry => entry._cap === 'seat');
  const failCall = seatCalls.find(call => call._method === 'fail');
  const exitCall = seatCalls.find(call => call._method === 'exit');

  t.truthy(failCall, 'seat.fail() should be called on error');
  t.falsy(exitCall, 'seat.exit() should not be called on error');
  t.snapshot(log, 'call log');
});

test.skip('claim rewards on Aave position', async t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const emptyAmount = AmountMath.make(USDC, 0n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, txResolver, cosmosId } = mocks(
    {},
    { Deposit: amount },
  );

  const kit = await ctx.makePortfolioKit();
  const claim = makeAaveClaim('Arbitrum');
  await Promise.all([
    executeBoundPlan(
      orch,
      ctx,
      offer.seat,
      {
        flow: [
          {
            dest: '@Arbitrum',
            src: 'Aave_Arbitrum',
            amount: emptyAmount,
            fee: feeCall,
            claimRewards: { protocol: 'aave', index: 0 },
          },
        ],
      },
      { 0: claim },
      kit,
    ),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  const axelarId = await cosmosId('axelar');
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    { _method: 'exit', _cap: 'seat' },
  ]);

  const rawMemo = log[4].opts!.memo;
  const decoded = decodeFunctionCall(rawMemo, [
    'claimRewardsToSelf(address[],uint256,address)',
  ]);
  t.is(decoded.calls.length, 1);
  const [call] = decoded.calls;
  t.is(call.functionName, 'claimRewardsToSelf');
  const [assets, claimAmount, reward] = call.args as [string[], bigint, string];
  t.is(assets.length, 1);
  t.is(assets[0].toLowerCase(), contractsMock.Arbitrum.aaveUSDC.toLowerCase());
  t.is(claimAmount, 2n ** 256n - 1n, 'claims everything accrued');
  t.is(reward.toLowerCase(), claim.tokenId.toLowerCase());
});

test('open portfolio with Beefy position', async t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const feeAcct = AmountMath.make(BLD, 50n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, storage, txResolver, cosmosId } = mocks(
    {},
    { Deposit: amount },
  );

  const nobleId = await cosmosId('noble');
  const axelarId = await cosmosId('axelar');

  const [actual] = await Promise.all([
    openWithPlan({ orch, ctx, storage }, offer.seat, [
      { src: '<Deposit>', dest: '@agoric', amount },
      { src: '@agoric', dest: '@noble', amount },
      { src: '@noble', dest: '@Avalanche', amount, fee: feeAcct },
      {
        src: '@Avalanche',
        dest: 'Beefy_re7_Avalanche',
        amount,
        fee: feeCall,
      },
    ]),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);
  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    {
      _method: 'localTransfer',
      amounts: { Deposit: { value: 2_000_000n } },
    },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'depositForBurn' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    { _method: 'exit', _cap: 'seat' },
  ]);
  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);

  const rawMemo = log[8].opts?.memo;
  const decodedCalls = decodeFunctionCall(rawMemo, [
    'approve(address,uint256)',
    'deposit(uint256)',
  ]);
  t.snapshot(decodedCalls, 'decoded calls');
});

test('wayFromSrcToDest handles +agoric -> @agoric', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const actual = wayFromSrcToDest({ src: '+agoric', dest: '@agoric', amount });
  t.deepEqual(actual, { how: 'send' });
});

test('Engine can move deposits +agoric -> @agoric', async t => {
  const { orch, ctx, offer, storage } = mocks({}, {});
  const { log } = offer;

  const amount = AmountMath.make(USDC, 2_000_000n);
  const kit = await ctx.makePortfolioKit();

  await executeSteps(
    orch,
    ctx,
    offer.seat,
    { flow: [{ src: '+agoric', dest: '@agoric', amount }] },
    kit,
  );

  t.log(log.map(msg => msg._method).join(', '));

  const lca = kit.reader.getLocalAccount();
  t.is(lca.getAddress().value, 'agoric11028');
  t.like(log, [
    { _cap: 'agoric11028', _method: 'monitorTransfers' },
    {
      _cap: 'agoric11042',
      _method: 'send',
      toAccount: { value: 'agoric11028' },
    },
    { _method: 'exit' },
  ]);

  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  await documentStorageSchema(t, storage, docOpts);
});

test('client can move to deposit LCA', async t => {
  const { orch, ctx, offer, storage } = mocks({}, {});
  const { log } = offer;

  const amount = AmountMath.make(USDC, 2_000_000n);
  const kit = await ctx.makePortfolioKit();

  await executeSteps(
    orch,
    ctx,
    offer.seat,
    { flow: [{ src: '<Deposit>', dest: '+agoric', amount }] },
    kit,
  );
  t.like(log, [{ _method: 'monitorTransfers' }, { _method: 'localTransfer' }]);
  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  await documentStorageSchema(t, storage, docOpts);
});

test('handle failure in provideCosmosAccount makeAccount', async t => {
  const amount = make(USDC, 100n);
  const chainToErr = new Map([['noble', Error('timeout creating ICA')]]);

  const { give, steps } = await makePortfolioSteps({ USDN: amount });
  const { orch, ctx, offer, storage } = mocks(
    { makeAccount: chainToErr },
    give,
  );
  const { log } = offer;

  // Create portfolio once for both attempts
  const kit = await ctx.makePortfolioKit();

  // First attempt - will fail creating noble account
  const seat1 = makeMockSeat({ Deposit: amount }, undefined, log);

  const attempt1 = executeSteps(orch, ctx, seat1, { flow: steps }, kit);

  await t.throwsAsync(attempt1, { message: /timeout creating ICA/ });

  // Check failure evidence
  const failCall = log.find(entry => entry._method === 'fail');
  t.truthy(
    failCall,
    'seat.fail() should be called when noble account creation fails',
  );
  t.deepEqual(
    failCall?.reason,
    Error('timeout creating ICA'),
    'rebalance should fail when noble account creation fails',
  );

  const { getPortfolioStatus } = makeStorageTools(storage);

  // Check portfolio status shows limited accounts (only agoric, no noble due to failure)
  {
    const { accountIdByChain: byChain } = await getPortfolioStatus(1);
    t.true('agoric' in byChain, 'agoric account should be present');
    t.false(
      'noble' in byChain,
      'noble account should not be present due to failure',
    );
  }

  // Recovery attempt - clear the error and use same portfolio
  chainToErr.delete('noble');

  const seat2 = makeMockSeat({ Deposit: amount }, undefined, log);

  await executeSteps(orch, ctx, seat2, { flow: steps }, kit);

  const exitCall = log.find(entry => entry._method === 'exit');
  t.truthy(exitCall, 'seat.exit() should be called on successful recovery');

  {
    const { accountIdByChain: byChain } = await getPortfolioStatus(1);
    t.deepEqual(
      Object.keys(byChain),
      ['agoric', 'noble'],
      'portfolio includes noble account',
    );
  }
});

test(
  'handle failure in provideEVMAccount sendMakeAccountCall',
  expectUnhandled(1),
  async t => {
    const unlucky = make(BLD, 13n);
    const { give, steps } = await makePortfolioSteps(
      { Compound: make(USDC, 2_000_000n) },
      {
        fees: { Compound: { Account: unlucky, Call: make(BLD, 100n) } },
        evm: 'Arbitrum',
      },
    );
    const { orch, ctx, offer, storage, tapPK, txResolver } = mocks(
      { send: Error('Insufficient funds - piggy bank sprang a leak') },
      give,
    );
    const { log } = offer;

    // Create portfolio once for both attempts
    const pKit = await ctx.makePortfolioKit();

    // First attempt - will fail when trying to send 13n BLD (unlucky amount)
    const seat1 = makeMockSeat(give, undefined, log);

    const attempt1P = executeSteps(orch, ctx, seat1, { flow: steps }, pKit);
    const testDonePK = makePromiseKit();
    void txResolver.settleUntil(testDonePK.promise);
    await t.throwsAsync(attempt1P, { message: /Insufficient funds/ });

    const seatFails = log.find(e => e._method === 'fail' && e._cap === 'seat');
    t.like(
      seatFails?.reason,
      {
        message:
          'step 4 (Compound) failed: Insufficient funds - piggy bank sprang a leak',
      },
      'rebalance should fail when EVM account creation fails',
    );

    const { getPortfolioStatus, getFlowStatus } = makeStorageTools(storage);

    {
      const { accountIdByChain: byChain, accountsPending } =
        await getPortfolioStatus(1);
      // addresses of all requested accounts are available
      t.deepEqual(Object.keys(byChain), ['Arbitrum', 'agoric', 'noble']);
      // attempt to install Arbitrum account is no longer pending
      t.deepEqual(accountsPending, []);

      const fs = await getFlowStatus(1, 1);
      t.log(fs);
      t.deepEqual(
        fs,
        {
          type: 'rebalance',
          state: 'fail',
          step: 4,
          how: 'Compound',
          error: 'Insufficient funds - piggy bank sprang a leak',
          next: undefined,
        },
        '"Insufficient funds" error should be visible in vstorage',
      );
    }

    // Recovery attempt - avoid the unlucky 13n fee using same portfolio
    const { give: giveGood, steps: stepsGood } = await makePortfolioSteps(
      { Compound: make(USDC, 2_000_000n) },
      {
        fees: { Compound: { Account: make(BLD, 300n), Call: make(BLD, 100n) } },
      },
    );
    const seat2 = makeMockSeat(giveGood, undefined, log);
    const attempt2P = executeSteps(orch, ctx, seat2, { flow: stepsGood }, pKit);

    await Promise.all([
      attempt2P,
      Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
        await txResolver.drainPending();
      }),
    ]);
    t.truthy(log.find(entry => entry._method === 'exit'));

    {
      const { accountIdByChain: byChain } = await getPortfolioStatus(1);
      t.deepEqual(Object.keys(byChain), ['Arbitrum', 'agoric', 'noble']);
    }

    testDonePK.resolve(undefined);
  },
);

test.todo('recover from send step');

test('withdraw in coordination with planner', async t => {
  const { orch, ctx, offer, storage, tapPK, txResolver, cosmosId } = mocks({});

  const nobleId = await cosmosId('noble');
  const axelarId = await cosmosId('axelar');

  const { getPortfolioStatus } = makeStorageTools(storage);

  const kit = await ctx.makePortfolioKit();
  const portfolioId = kit.reader.getPortfolioId();

  {
    const amount = make(USDC, 50_000_000n);
    const seat = makeMockSeat({ Deposit: amount }, {}, offer.log);
    const feeAcct = AmountMath.make(BLD, 50n);
    const feeCall = AmountMath.make(BLD, 100n);
    const depositP = executeSteps(
      orch,
      ctx,
      seat,
      {
        flow: [
          { src: '<Deposit>', dest: '@agoric', amount },
          { src: '@agoric', dest: '@noble', amount },
          { src: '@noble', dest: '@Arbitrum', amount, fee: feeAcct },
          { src: '@Arbitrum', dest: 'Aave_Arbitrum', amount, fee: feeCall },
        ],
      },
      kit,
    );
    await Promise.all([
      depositP,
      Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
        await txResolver.drainPending();
      }),
    ]);
  }

  const webUiDone = (async () => {
    const Cash = make(USDC, 2_000_000n);
    const wSeat = makeMockSeat({}, { Cash }, offer.log);
    await executePlan(orch, ctx, wSeat, {}, kit, {
      type: 'withdraw',
      amount: Cash,
    });
  })();

  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    t.log('planner found', { portfolioId, flowId, detail });

    if (detail.type !== 'withdraw') throw t.fail(detail.type);
    // XXX brand from vstorage isn't suitable for use in call to kit
    const amount = make(USDC, detail.amount.value);
    const feeCall = AmountMath.make(BLD, 100n);
    const steps: MovementDesc[] = [
      { src: 'Aave_Arbitrum', dest: '@Arbitrum', amount, fee: feeCall },
      { src: '@Arbitrum', dest: '@agoric', amount },
      { src: '@agoric', dest: '<Cash>', amount },
    ];

    kit.planner.resolveFlowPlan(Number(flowId.replace('flow', '')), steps);
  })();
  await Promise.all([webUiDone, plannerP, txResolver.settleUntil(webUiDone)]);

  const { log } = offer;
  t.log('calls:', log.map(msg => msg._method).join(', '));
  t.like(log, [
    // deposit calls
    { _method: 'monitorTransfers' },
    { _method: 'send', _cap: 'agoric11014' }, // from fee account
    { _method: 'transfer' }, // makeAccount
    { _method: 'transfer', address: { chainId: nobleId } }, // NFA registration
    { _method: 'localTransfer', amounts: { Deposit: { value: 50000000n } } },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'depositForBurn' },
    { _method: 'send' },
    { _method: 'transfer' }, // supply call
    { _method: 'exit' },

    // withdraw calls
    { _method: 'send' },
    {
      _cap: 'agoric11028',
      _method: 'transfer',
      address: { chainId: axelarId },
      amount: { value: 100n },
    },
    { _method: 'send', _cap: 'agoric11014' },
    { _method: 'transfer' }, // depositForBurn
    { _method: 'withdrawToSeat', amounts: { Cash: { value: 2_000_000n } } },
    { _method: 'exit' },
  ]);
  t.snapshot(log, 'call log'); // see snapshot for remaining arg details

  await documentStorageSchema(t, storage, docOpts);
});

test('deposit in coordination with planner', async t => {
  const { orch, ctx, offer, storage, cosmosId, txResolver } = mocks({});

  const nobleId = await cosmosId('noble');

  const { getPortfolioStatus } = makeStorageTools(storage);

  const kit = await ctx.makePortfolioKit();
  const portfolioId = kit.reader.getPortfolioId();

  const webUiDone = (async () => {
    const Deposit = make(USDC, 1_000_000n);
    const dSeat = makeMockSeat({ Deposit }, {}, offer.log);
    return executePlan(orch, ctx, dSeat, {}, kit, {
      type: 'deposit',
      amount: Deposit,
    });
  })();

  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    t.log('planner found', { portfolioId, flowId, detail });

    if (detail.type !== 'deposit') throw t.fail(detail.type);
    // XXX brand from vstorage isn't suitable for use in call to kit
    const amount = make(USDC, detail.amount.value);

    const steps = planUSDNDeposit(amount);
    kit.planner.resolveFlowPlan(Number(flowId.replace('flow', '')), steps);
  })();

  const [result] = await Promise.all([webUiDone, plannerP]);
  t.log('result', result);
  t.is(result, 'flow1');

  const { log } = offer;
  t.log('calls:', log.map(msg => msg._method).join(', '));
  t.like(log, [
    // deposit calls
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: nobleId } }, // NFA registration
    { _method: 'localTransfer', amounts: { Deposit: { value: 1000000n } } },
    { _method: 'transfer', address: { chainId: nobleId } },
    { msgs: [{ typeUrl: '/noble.swap.v1.MsgSwap' }] },
    { _method: 'exit' },
  ]);
  t.snapshot(log, 'call log'); // see snapshot for remaining arg details

  await txResolver.drainPending();
  await documentStorageSchema(t, storage, docOpts);
});

test('simple rebalance in coordination with planner', async t => {
  const { orch, ctx, offer, storage, txResolver } = mocks({});

  const { getPortfolioStatus } = makeStorageTools(storage);

  // Create portfolio with initial allocation
  const initialKit = await ctx.makePortfolioKit();
  const portfolioId = initialKit.reader.getPortfolioId();

  // First deposit funds into USDN position
  {
    const depositAmount = make(USDC, 10_000n);
    const depositSeat = makeMockSeat({ Deposit: depositAmount }, {}, offer.log);
    await executeSteps(
      orch,
      ctx,
      depositSeat,
      {
        flow: [
          { src: '<Deposit>', dest: '@agoric', amount: depositAmount },
          { src: '@agoric', dest: '@noble', amount: depositAmount },
          { src: '@noble', dest: 'USDN', amount: depositAmount },
        ],
      },
      initialKit,
    );
  }

  // Set initial allocation (100% USDN in basis points)
  initialKit.manager.setTargetAllocation({ USDN: 10000n }); // 100% = 10000 basis points

  // Now test simpleRebalance flow with different allocation
  const webUiDone = (async () => {
    const newAllocation = { USDN: 5000n, Aave_Arbitrum: 5000n }; // 50% each = 5000 basis points each
    const srSeat = makeMockSeat({}, {}, offer.log);
    initialKit.manager.setTargetAllocation(newAllocation);
    await executePlan(orch, ctx, srSeat, {}, initialKit, { type: 'rebalance' });
  })();

  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    t.log('planner found', { portfolioId, flowId, detail });

    if (detail.type !== 'rebalance') throw t.fail(detail.type);

    // Planner provides steps to move from USDN to mixed allocation
    const steps: MovementDesc[] = [
      { src: 'USDN', dest: '@noble', amount: make(USDC, 5_000_000n) },
      {
        src: '@noble',
        dest: '@Arbitrum',
        amount: make(USDC, 5_000_000n),
        fee: make(BLD, 100n),
      },
      {
        src: '@Arbitrum',
        dest: 'Aave_Arbitrum',
        amount: make(USDC, 5_000_000n),
        fee: make(BLD, 50n),
      },
    ];

    initialKit.planner.resolveFlowPlan(
      Number(flowId.replace('flow', '')),
      steps,
    );
  })();

  // Simulate external system responses for cross-chain operations
  const simulationP = (async () => {
    await txResolver.drainPending();
  })();

  await Promise.all([webUiDone, plannerP, simulationP]);

  const { log } = offer;
  t.log('calls:', log.map(msg => msg._method).join(', '));
  t.snapshot(log, 'call log');

  await documentStorageSchema(t, storage, docOpts);
});

test('parallel execution with scheduler', async t => {
  const { orch, ctx, offer, storage, txResolver, cosmosId } = mocks({});

  const nobleId = await cosmosId('noble');
  const axelarId = await cosmosId('axelar');

  const trace = makeTracer('PExec');
  const kit = await ctx.makePortfolioKit();
  await provideCosmosAccount(orch, 'agoric', kit, trace);
  const portfolioId = kit.reader.getPortfolioId();

  const { getPortfolioStatus, getFlowHistory } = makeStorageTools(storage);

  const webUiDone = (async () => {
    const Deposit = make(USDC, 40_000_000n);
    const dSeat = makeMockSeat({ Deposit }, {}, offer.log);

    return executePlan(orch, ctx, dSeat, {}, kit, {
      type: 'deposit',
      amount: Deposit,
    });
  })();

  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);

    if (detail.type !== 'deposit') throw t.fail(detail.type);
    // XXX brand from vstorage isn't suitable for use in call to kit
    const amount = make(USDC, detail.amount.value);
    const amt60 = make(USDC, (amount.value * 60n) / 100n);
    const amt40 = make(USDC, (amount.value * 40n) / 100n);
    const feeAcct = AmountMath.make(BLD, 50n);
    const steps: MovementDesc[] = [
      { src: '<Deposit>', dest: '@agoric', amount },
      { src: '@agoric', dest: '@noble', amount },
      { src: '@noble', dest: 'USDN', amount: amt40 },
      { src: '@noble', dest: '@Arbitrum', amount: amt60, fee: feeAcct },
      { src: '@Arbitrum', dest: 'Aave_Arbitrum', amount: amt60 },
    ];

    const plan: FundsFlowPlan = {
      flow: steps,
      order: [
        [1, [0]],
        [2, [1]],
        [3, [1]],
        [4, [3]],
      ],
    };
    kit.planner.resolveFlowPlan(Number(flowId.replace('flow', '')), plan);
  })();

  const resolverP = txResolver.settleUntil(webUiDone);

  // Simulate external system responses for cross-chain operations
  const simulationP = (async () => {
    await offer.factoryPK.promise;
  })();

  const [result] = await Promise.all([
    webUiDone,
    plannerP,
    resolverP,
    simulationP,
  ]);

  const { log } = offer;
  t.log('calls:', log.map(msg => msg._method).join(', '));
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: axelarId } },
    { _method: 'transfer', address: { chainId: nobleId } }, // NFA registration
    {
      _method: 'localTransfer',
      amounts: { Deposit: { value: 40_000_000n } },
    },
    { _method: 'transfer', address: { chainId: nobleId } },
    {
      _method: 'executeEncodedTx',
      msgs: [{ typeUrl: '/noble.swap.v1.MsgSwap' }],
    }, // USDN swap (parallel)
    { _method: 'depositForBurn', denomAmount: { value: 24_000_000n } },
    { _method: 'send' },
    { _method: 'transfer' }, // Aave supply call
    { _method: 'exit' },
  ]);

  t.log('result', result);
  t.is(result, 'flow1');

  const flowHistory = {
    [`portfolio${portfolioId}.flows.flow1`]: await getFlowHistory(
      portfolioId,
      1,
    ),
  };
  t.log(flowHistory);
  const parallel = Object.values(flowHistory)[0].flatMap(s =>
    s.state === 'run' && (s.steps || []).length > 1 ? [s] : [],
  );
  t.log('parallel', parallel);
  t.true(parallel.length > 0);

  t.snapshot(flowHistory, 'parallel flow history');
});

/** turn boundaries in provideEVMAccount (except awaiting feeAccount and getChainInfo) */
const ProvideSteps = [
  'predict',
  'send',
  'register',
  'txfr',
  'resolve',
] as const;
type EStep = (typeof ProvideSteps)[number];
const ProvideStepsOrder = Object.fromEntries(
  ProvideSteps.map((s, i) => [s, i]),
) as { [K in EStep]: number };

type ProvideEVMAccountFn = (
  ...args: Parameters<typeof provideEVMAccount>
) => ReturnType<typeof provideEVMAccount>;

const makeProvideEVMAccountWithPermitStub =
  (
    provideEVMWithPermit: typeof provideEVMAccountWithPermit,
  ): ProvideEVMAccountFn =>
  (chainName, chainInfo, gmp, lca, ctx, pk, { orchOpts } = {}) =>
    provideEVMWithPermit(
      chainName,
      chainInfo,
      gmp,
      lca,
      ctx,
      pk,
      {
        permit: {
          permitted: {
            token: '0x0000000000000000000000000000000000000001',
            amount: 1n,
          },
          nonce: 1n,
          deadline: 1n,
        },
        owner: '0x1111111111111111111111111111111111111111',
        witness:
          '0x0000000000000000000000000000000000000000000000000000000000000000',
        witnessTypeString: 'OpenPortfolioWitness',
        signature: '0x1234' as `0x${string}`,
      },
      orchOpts,
    );

const provideEVMAccountWithPermitStub = makeProvideEVMAccountWithPermitStub(
  provideEVMAccountWithPermit,
);
const provideEVMRoutedAccountWithPermitStub =
  makeProvideEVMAccountWithPermitStub(provideEVMRoutedAccountWithPermit);

type MakeAccountEVMRaceParams = {
  provide: ProvideEVMAccountFn;
  provideB?: ProvideEVMAccountFn;
  headStart: EStep;
  errAt?: Exclude<EStep, 'predict' | 'register'>;
  BHasDeposit?: boolean;
};

/**
 * make 2 attempts A, and B, to provideEVMAccount.
 * Give A a headStart and then pause it.
 * Optionally, fail A at some step.
 * If A succeeds, B should re-use its result.
 * Otherwise, B should succeed after recovering.
 */
const makeAccountEVMRace = test.macro({
  title: (providedTitle = '', _params: MakeAccountEVMRaceParams) =>
    `EVM makeAccount race: ${providedTitle}`,
  async exec(
    t,
    {
      provide,
      provideB,
      headStart,
      errAt,
      BHasDeposit,
    }: MakeAccountEVMRaceParams,
  ) {
    const {
      orch,
      ctx,
      offer,
      txResolver,
      resolverService,
      makeProgressTracker,
    } = mocks({});

    const pKit = await ctx.makePortfolioKit();
    await provideCosmosAccount(orch, 'agoric', pKit, silent);
    const lca = pKit.reader.getLocalAccount();

    const chainName = 'Arbitrum';
    const { [chainName]: chainInfo } = axelarCCTPConfig;
    const gmp = { chain: await orch.getChain('axelar'), fee: 123n };

    const attempt = (p: ProvideEVMAccountFn = provide) => {
      const progressTracker = makeProgressTracker();
      const info = p(chainName, chainInfo, gmp, lca, ctx, pKit, {
        orchOpts: { progressTracker },
      });
      return { info, progressTracker };
    };

    const { log, kinks } = offer;
    type Kink = typeof kinks extends Set<infer U> ? U : never;
    const { info: Ap, progressTracker: AProgressTracker } = attempt();

    const resolveAfterBStarts: ((r: unknown) => void)[] = [];
    const removeKink = (kink: Kink) => {
      const removed = kinks.delete(kink);
      if (!removed) throw Error('kink not found');
      t.log('removed kink', kink.name);
    };
    const waitDuring = (method: string) => {
      const sync = makePromiseKit();
      resolveAfterBStarts.push(sync.resolve);
      const waitKink: Kink = async ev => {
        if (ev._method === method) {
          removeKink(waitKink);
          t.log('wait for B before:', method);
          await sync.promise;
        }
      };
      kinks.add(waitKink);
    };
    const failedMethods: string[] = [];
    const failDuring = (method: string, msg = 'no joy') => {
      const failKink: Kink = async ev => {
        if (ev._method === method) {
          t.log('fail in A during:', method);
          failedMethods.push(method);
          removeKink(failKink);
          throw Error(msg);
        }
      };
      kinks.add(failKink);
    };

    const startSettlingPK = makePromiseKit();
    const doSettle = async () => {
      await startSettlingPK.promise;
      t.log('settle A txs');
      const [txStatus, txReason] =
        errAt === 'resolve'
          ? (['failed', 'oops!'] as const)
          : (['success', undefined] as const);

      const txIds = AProgressTracker.getCurrentProgressReport().appendedTxIds;
      for (const txId of txIds) {
        const tx = txResolver.getPublished(txId);
        if (tx?.status === 'pending') {
          resolverService.settleTransaction({
            txId,
            status: txStatus,
            rejectionReason: txReason,
          });
        }
      }
    };

    const settleKink: Kink = async ev => {
      if (ev._method === 'transfer') {
        removeKink(settleKink);
        void doSettle();
      }
    };

    const ASettledAt = errAt ?? 'resolve';
    const BOverlapsA =
      ProvideStepsOrder[headStart] < ProvideStepsOrder[ASettledAt];

    if (ASettledAt === 'resolve') {
      kinks.add(settleKink);
    }

    if (BOverlapsA && BHasDeposit) {
      throw new Error(
        'Invalid test configuration: B cannot have a deposit if it overlaps with A',
      );
    }

    switch (headStart) {
      case 'predict': {
        waitDuring('send');
        resolveAfterBStarts.push(startSettlingPK.resolve);
        break;
      }

      case 'send': {
        waitDuring('transfer');
        resolveAfterBStarts.push(startSettlingPK.resolve);
        break;
      }

      case 'register': {
        waitDuring('transfer');
        resolveAfterBStarts.push(startSettlingPK.resolve);
        break;
      }

      case 'txfr':
        resolveAfterBStarts.push(startSettlingPK.resolve);
        break;

      case 'resolve': {
        void eventLoopIteration().then(() => {
          startSettlingPK.resolve(null);
        });
        break;
      }

      default:
        throw Error('unreachable');
    }

    switch (errAt) {
      case 'send': {
        failDuring('send', 'insufficient funds: need moar!');
        break;
      }
      case 'txfr': {
        failDuring('transfer', 'timeout: coach is not happy');
        break;
      }
      case 'resolve': {
        // handled by doSettle
        break;
      }
      case undefined:
        break;
      default:
        throw Error(`unexpected errAt value: ${errAt}`);
    }

    const A = await Ap;
    const { remoteAddress } = A;
    t.log('promptly available address', remoteAddress);

    await eventLoopIteration(); // A runs until paused
    const getMethods = () => log.map(msg => msg._method);
    const methodsBeforeB = getMethods();
    t.log('calls before B:', methodsBeforeB.join(', '));

    const { info: Bp, progressTracker: BProgressTracker } = attempt(provideB);

    for (const resolve of resolveAfterBStarts) {
      resolve(null);
    }

    const B = await Bp;
    t.is(B.remoteAddress, remoteAddress, 'same address for both racers');

    const AErr = await (errAt
      ? t.throwsAsync(A.ready)
      : t.notThrowsAsync(A.ready));
    t.snapshot(
      { methodsBeforeB, failedMethods },
      JSON.stringify({ headStart, errAt, BHasDeposit, BOverlapsA }),
    );

    t.log('calls after A:', getMethods().join(', '));

    // If A fails:
    // - overlap should expect failure of B
    // - no overlap should expect recovery
    // NB: deposit in B is not expected and disallowed by test config if there is overlap.

    if (BOverlapsA && errAt) {
      const BErr = await t.throwsAsync(B.ready);
      t.is(BErr, AErr as Error);
      t.not(
        pKit.reader.getGMPInfo(chainName).err,
        undefined,
        'account is failed',
      );
    } else {
      await eventLoopIteration(); // B runs until any resolve;

      const BShouldRecover = !!errAt;
      const BHasWorkToDo = BHasDeposit || BShouldRecover;
      const readyRaceResult = Promise.race([
        B.ready.then(() => false),
        Promise.resolve().then(() => true),
      ]);
      await t.notThrowsAsync(readyRaceResult);

      t.is(
        await readyRaceResult,
        BShouldRecover,
        'B should be ready immediately iif it does not have to recover',
      );

      if (!BHasWorkToDo) {
        // XXX: can we assert somehow that B doesn't do any work if there is an overlap?
        if (!BOverlapsA) {
          t.deepEqual(
            methodsBeforeB,
            getMethods(),
            'B should do no work if not a deposit and A succeeded',
          );
        }
      } else {
        t.log('settle B txs');
        await eventLoopIteration();
        const txIds = BProgressTracker.getCurrentProgressReport().appendedTxIds;
        for (const txId of txIds) {
          const tx = txResolver.getPublished(txId);
          if (tx?.status === 'pending') {
            resolverService.settleTransaction({
              txId,
              status: 'success',
            });
          }
        }

        await t.notThrowsAsync(Promise.all([B.ready, B.done]));
      }

      t.is(pKit.reader.getGMPInfo(chainName).err, undefined, 'account is ok');
    }

    t.log('calls after A,B:', getMethods().join(', '));
    t.snapshot(getMethods(), 'total sequence of completed methods');
  },
});

test('A and B arrive together; A wins the race; B adopts', makeAccountEVMRace, {
  provide: provideEVMAccount,
  headStart: 'predict',
});
test('A pays fee; B adopts', makeAccountEVMRace, {
  provide: provideEVMAccount,
  headStart: 'send',
});
test(
  'A fails to pay fee; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMAccount,
    headStart: 'send',
    errAt: 'send',
  },
);
test('A registers txN; B adopts', makeAccountEVMRace, {
  provide: provideEVMAccount,
  headStart: 'register',
});
test('A transfers to axelar; B adopts', makeAccountEVMRace, {
  provide: provideEVMAccount,
  headStart: 'txfr',
});
test(
  'A times out on axelar; B adopts',
  expectUnhandled(1, makeAccountEVMRace),
  { provide: provideEVMAccount, headStart: 'register', errAt: 'txfr' },
);
test(
  'A times out on axelar; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  { provide: provideEVMAccount, headStart: 'txfr', errAt: 'txfr' },
);
test('A gets rejected txN; B adopts', expectUnhandled(1, makeAccountEVMRace), {
  provide: provideEVMAccount,
  headStart: 'txfr',
  errAt: 'resolve',
});
test(
  'A gets rejected txN; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMAccount,
    headStart: 'resolve',
    errAt: 'resolve',
  },
);
test('A finishes before attempt B starts', makeAccountEVMRace, {
  provide: provideEVMAccount,
  headStart: 'resolve',
});

test(
  'withPermit: A and B arrive together; A wins the race; B adopts',
  makeAccountEVMRace,
  {
    provide: provideEVMAccountWithPermitStub,
    provideB: provideEVMAccount,
    headStart: 'predict',
  },
);
test('withPermit: A registers txN; B adopts', makeAccountEVMRace, {
  provide: provideEVMAccountWithPermitStub,
  provideB: provideEVMAccount,
  headStart: 'register',
});
test('withPermit: A transfers to axelar; B adopts', makeAccountEVMRace, {
  provide: provideEVMAccountWithPermitStub,
  provideB: provideEVMAccount,
  headStart: 'txfr',
});
test(
  'withPermit: A times out on axelar; B adopts',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMAccountWithPermitStub,
    provideB: provideEVMAccount,
    headStart: 'register',
    errAt: 'txfr',
  },
);
test(
  'withPermit: A times out on axelar; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMAccountWithPermitStub,
    headStart: 'txfr',
    errAt: 'txfr',
    BHasDeposit: true,
  },
);
test(
  'withPermit: A gets rejected txN; B adopts',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMAccountWithPermitStub,
    provideB: provideEVMAccount,
    headStart: 'txfr',
    errAt: 'resolve',
  },
);
test(
  'withPermit: A gets rejected txN; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMAccountWithPermitStub,
    headStart: 'resolve',
    errAt: 'resolve',
    BHasDeposit: true,
  },
);
test('withPermit: A finishes before attempt B starts', makeAccountEVMRace, {
  provide: provideEVMAccountWithPermitStub,
  headStart: 'resolve',
  BHasDeposit: true,
});

test(
  'routed: A and B arrive together; A wins the race; B adopts',
  makeAccountEVMRace,
  {
    provide: provideEVMRoutedAccount,
    headStart: 'predict',
  },
);
test('routed: A pays fee; B adopts', makeAccountEVMRace, {
  provide: provideEVMRoutedAccount,
  headStart: 'send',
});
test(
  'routed: A fails to pay fee; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMRoutedAccount,
    headStart: 'send',
    errAt: 'send',
  },
);
test('routed: A registers txN; B adopts', makeAccountEVMRace, {
  provide: provideEVMRoutedAccount,
  headStart: 'register',
});
test('routed: A transfers to axelar; B adopts', makeAccountEVMRace, {
  provide: provideEVMRoutedAccount,
  headStart: 'txfr',
});
test(
  'routed: A times out on axelar; B adopts',
  expectUnhandled(1, makeAccountEVMRace),
  { provide: provideEVMRoutedAccount, headStart: 'register', errAt: 'txfr' },
);
test(
  'routed: A times out on axelar; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  { provide: provideEVMRoutedAccount, headStart: 'txfr', errAt: 'txfr' },
);
test(
  'routed: A gets rejected txN; B adopts',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMRoutedAccount,
    headStart: 'txfr',
    errAt: 'resolve',
  },
);
test(
  'routed: A gets rejected txN; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMRoutedAccount,
    headStart: 'resolve',
    errAt: 'resolve',
  },
);
test('routed: A finishes before attempt B starts', makeAccountEVMRace, {
  provide: provideEVMRoutedAccount,
  headStart: 'resolve',
});

test(
  'routed: withPermit: A and B arrive together; A wins the race; B adopts',
  makeAccountEVMRace,
  {
    provide: provideEVMRoutedAccountWithPermitStub,
    provideB: provideEVMRoutedAccount,
    headStart: 'predict',
  },
);
test('routed: withPermit: A registers txN; B adopts', makeAccountEVMRace, {
  provide: provideEVMRoutedAccountWithPermitStub,
  provideB: provideEVMRoutedAccount,
  headStart: 'register',
});
test(
  'routed: withPermit: A transfers to axelar; B adopts',
  makeAccountEVMRace,
  {
    provide: provideEVMRoutedAccountWithPermitStub,
    provideB: provideEVMRoutedAccount,
    headStart: 'txfr',
  },
);
test(
  'routed: withPermit: A times out on axelar; B adopts',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMRoutedAccountWithPermitStub,
    provideB: provideEVMRoutedAccount,
    headStart: 'register',
    errAt: 'txfr',
  },
);
test(
  'routed: withPermit: A times out on axelar; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMRoutedAccountWithPermitStub,
    headStart: 'txfr',
    errAt: 'txfr',
    BHasDeposit: true,
  },
);
test(
  'routed: withPermit: A gets rejected txN; B adopts',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMRoutedAccountWithPermitStub,
    provideB: provideEVMRoutedAccount,
    headStart: 'txfr',
    errAt: 'resolve',
  },
);
test(
  'routed: withPermit: A gets rejected txN; B arrives and recovers',
  expectUnhandled(1, makeAccountEVMRace),
  {
    provide: provideEVMRoutedAccountWithPermitStub,
    headStart: 'resolve',
    errAt: 'resolve',
    BHasDeposit: true,
  },
);
test(
  'routed: withPermit: A finishes before attempt B starts',
  makeAccountEVMRace,
  {
    provide: provideEVMRoutedAccountWithPermitStub,
    headStart: 'resolve',
    BHasDeposit: true,
  },
);

const provideFailsOnIncompatibleAccount = test.macro({
  title: (providedTitle = '') =>
    `EVM makeAccount with incompatible existing account: ${providedTitle}`,
  async exec(t, provide: ProvideEVMAccountFn, withRouter: boolean) {
    const { orch, ctx, makeProgressTracker } = mocks({});

    const pKit = await ctx.makePortfolioKit();
    await provideCosmosAccount(orch, 'agoric', pKit, silent);
    const lca = pKit.reader.getLocalAccount();

    const chainName = 'Arbitrum';
    const { [chainName]: chainInfo } = axelarCCTPConfig;
    const gmp = { chain: await orch.getChain('axelar'), fee: 123n };

    pKit.manager.resolveAccount({
      chainName,
      namespace: 'eip155',
      chainId: `eip155:${chainInfo.reference}`,
      remoteAddress: '0xExistingIncompatibleAccount',
      ...(withRouter ? { routerFactory: '0xRouterFactoryAddress' } : {}),
    });

    const progressTracker = makeProgressTracker();

    t.throws(() =>
      provide(chainName, chainInfo, gmp, lca, ctx, pKit, {
        orchOpts: { progressTracker },
      }),
    );
  },
});

test(
  'router account with legacy provide',
  provideFailsOnIncompatibleAccount,
  provideEVMAccount,
  true,
);
test(
  'router account with legacy provideWithPermit',
  provideFailsOnIncompatibleAccount,
  provideEVMAccountWithPermitStub,
  true,
);

test(
  'legacy account with routed provide',
  provideFailsOnIncompatibleAccount,
  provideEVMRoutedAccount,
  false,
);
test(
  'legacy account with routed provideWithPermit',
  provideFailsOnIncompatibleAccount,
  provideEVMRoutedAccountWithPermitStub,
  false,
);

test('planner rejects plan and flow fails gracefully', async t => {
  const { orch, ctx, offer, storage } = mocks({});

  const { getPortfolioStatus } = makeStorageTools(storage);

  const kit = await ctx.makePortfolioKit();
  const portfolioId = kit.reader.getPortfolioId();

  // Set up portfolio with initial allocation
  kit.manager.setTargetAllocation({ USDN: 10000n }); // 100% USDN

  const webUiDone = (async () => {
    const Cash = make(USDC, 1_000_000n);
    const dSeat = makeMockSeat({}, { Cash }, offer.log);

    // This should fail when planner rejects the plan
    await t.throwsAsync(
      () =>
        executePlan(orch, ctx, dSeat, {}, kit, {
          type: 'withdraw',
          amount: Cash,
        }),
      { message: 'insufficient funds for this operation' },
    );
  })();

  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    t.log('planner found running flow', { portfolioId, flowId, detail });

    if (detail.type !== 'withdraw')
      throw t.fail(`Expected withdraw, got ${detail.type}`);

    // Planner rejects the plan due to insufficient funds
    const flowIdNum = Number(flowId.replace('flow', ''));

    kit.planner.rejectFlowPlan(
      flowIdNum,
      'insufficient funds for this operation',
    );
  })();

  await Promise.all([webUiDone, plannerP]);

  const { log } = offer;
  t.log('calls:', log.map(msg => msg._method).join(', '));

  // Verify the seat failed rather than exited successfully
  const seatCalls = log.filter(entry => entry._cap === 'seat');
  const failCall = seatCalls.find(call => call._method === 'fail');
  const exitCall = seatCalls.find(call => call._method === 'exit');

  t.truthy(failCall, 'seat.fail() should be called when plan is rejected');
  t.falsy(exitCall, 'seat.exit() should not be called when plan is rejected');
  t.is(
    `${failCall?.reason}`,
    'Error: insufficient funds for this operation',
    'failure reason should match rejection message',
  );

  // Verify flow is cleaned up from running flows
  const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
  t.deepEqual(flowsRunning, {}, 'flow should be cleaned up after rejection');

  t.snapshot(log, 'call log');
  await documentStorageSchema(t, storage, docOpts);
});

test('failed transaction publishes rejectionReason to vstorage', async t => {
  const { storage, resolverClient, resolverService, vowTools } = mocks({});

  const { result, txId } = resolverClient.registerTransaction(
    'GMP',
    'eip155:137:0x9e1028F5F1D5eDE59748FFceC5532509976840E0',
  );
  await eventLoopIteration();

  const rejectionReason = 'remote account does not have enough USDC';

  // Settle the transaction as failed with a rejection reason
  resolverService.settleTransaction({
    txId,
    status: 'failed',
    rejectionReason,
  });
  await eventLoopIteration();

  // Verify the vow is rejected with the correct reason
  await t.throwsAsync(() => vowTools.when(result), {
    message: rejectionReason,
  });
  await documentStorageSchema(t, storage, docOpts);
});

test('CCTP from EVM waits for source wallet readiness before sending GMP call', async t => {
  const { orch, ctx, offer, txResolver, cosmosId } = mocks({});
  const { log } = offer;
  const kit = await ctx.makePortfolioKit();
  const amount = make(USDC, 2_000_000n);
  const fee = AmountMath.make(BLD, 100n);
  const seat = makeMockSeat({}, {}, log);
  const axelarId = await cosmosId('axelar');

  const flowP = executeSteps(
    orch,
    ctx,
    seat,
    {
      flow: [{ src: '@Base', dest: '@agoric', amount, fee }],
    },
    kit,
  );

  await eventLoopIteration();
  const transfersToAxelar = log.filter(
    (entry: any) =>
      entry._method === 'transfer' && entry.address?.chainId === axelarId,
  );
  t.is(
    transfersToAxelar.length,
    1,
    'only makeAccount GMP transfer should be sent before wallet is ready',
  );

  await txResolver.drainPending();
  await flowP;
});

test('asking to relay less than 1 USDC over CCTP is refused by contract', async t => {
  const amount = make(USDC, 250_000n);
  const { orch, tapPK, ctx, offer, storage, txResolver, cosmosId } = mocks(
    {},
    { Deposit: amount },
  );

  const feeAcct = AmountMath.make(BLD, 150n);
  const feeCall = AmountMath.make(BLD, 100n);
  const steps: MovementDesc[] = [
    { src: '<Deposit>', dest: '@agoric', amount },
    { src: '@agoric', dest: '@noble', amount },
    { src: '@noble', dest: '@Arbitrum', amount, fee: feeAcct },
    { src: '@Arbitrum', dest: 'Aave_Arbitrum', amount, fee: feeCall },
  ];

  const nobleId = await cosmosId('noble');

  const [actual] = await Promise.all([
    openWithPlan({ orch, ctx, storage }, offer.seat, steps),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);
  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer' },
    { _method: 'send' },
    { _method: 'transfer' },
    { _method: 'localTransfer' },
    { _method: 'transfer', address: { chainId: nobleId } },
    { _method: 'fail' },
  ]);

  t.snapshot(log, 'call log');
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);
});

test('makeErrorList collects any number of errors', t => {
  {
    const fromNoRejections = makeErrorList(
      [{ status: 'fulfilled', value: undefined }],
      [],
    );
    t.is(fromNoRejections, undefined, 'no errors');
  }

  {
    const fromOneRejection = makeErrorList(
      [
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: Error('insufficient funds') },
      ],
      [{ how: 'IBC' }, { how: 'Aave' }],
    );
    t.log('single error', fromOneRejection);
    t.deepEqual(
      fromOneRejection,
      {
        error: 'insufficient funds',
        how: 'Aave',
        next: undefined,
        step: 2,
      },
      'single error',
    );
  }

  {
    const fromSeveralRejections = makeErrorList(
      [
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: Error('insufficient funds') },
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: Error('no route') },
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: Error('prereq 4 failed') },
      ],
      [
        { how: 'IBC' },
        { how: 'Aave' },
        { how: 'send' },
        { how: 'pidgeon' },
        { how: 'IBC' },
        { how: 'Compound' },
      ],
    );
    t.log('several errors', fromSeveralRejections);
    t.deepEqual(
      fromSeveralRejections,
      {
        error: 'insufficient funds',
        how: 'Aave',
        next: {
          error: 'no route',
          how: 'pidgeon',
          next: {
            error: 'prereq 4 failed',
            how: 'Compound',
            next: undefined,
            step: 6,
          },
          step: 4,
        },
        step: 2,
      },
      'several errors',
    );
  }
});

test('open portfolio with ERC4626 position', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const feeAcct = AmountMath.make(BLD, 50n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, storage, txResolver } = mocks(
    {},
    { Deposit: amount },
  );

  const [actual] = await Promise.all([
    openWithPlan({ orch, ctx, storage }, offer.seat, [
      { src: '<Deposit>', dest: '@agoric', amount },
      { src: '@agoric', dest: '@noble', amount },
      { src: '@noble', dest: '@Ethereum', amount, fee: feeAcct },
      {
        src: '@Ethereum',
        dest: 'ERC4626_vaultU2_Ethereum',
        amount,
        fee: feeCall,
      },
    ]),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);
  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: 'noble-1' } },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    {
      _method: 'localTransfer',
      amounts: { Deposit: { value: 1_000_000n } },
    },
    { _method: 'transfer', address: { chainId: 'noble-1' } },
    { _method: 'depositForBurn' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    { _method: 'exit', _cap: 'seat' },
  ]);

  t.snapshot(log, 'call log'); // see snapshot for remaining arg details
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  await documentStorageSchema(t, storage, docOpts);

  const rawMemo = log[8].opts!.memo;
  const decodedCalls = decodeFunctionCall(rawMemo, [
    'approve(address,uint256)',
    'deposit(uint256,address)',
  ]);
  t.snapshot(decodedCalls, 'decoded calls');
});

test('withdraw from ERC4626 position', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, storage, txResolver } = mocks(
    {},
    { Deposit: amount },
  );

  const kit = await ctx.makePortfolioKit();

  await Promise.all([
    executePlan(
      orch,
      ctx,
      offer.seat,
      {
        flow: [
          {
            dest: '@Ethereum',
            src: 'ERC4626_vaultU2_Ethereum',
            amount,
            fee: feeCall,
          },
        ],
      },
      kit,
      { type: 'withdraw', amount },
    ),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    { _method: 'exit', _cap: 'seat' },
  ]);
  t.snapshot(log, 'call log');

  const rawMemo = log[4].opts!.memo;
  const decodedCalls = decodeFunctionCall(rawMemo, [
    'withdraw(uint256,address,address)',
  ]);
  t.snapshot(decodedCalls, 'decoded calls');

  await documentStorageSchema(t, storage, docOpts);
});

test('withdraw from Beefy position', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, storage, txResolver } = mocks(
    {},
    { Deposit: amount },
  );

  const kit = await ctx.makePortfolioKit();

  await Promise.all([
    executeSteps(
      orch,
      ctx,
      offer.seat,
      {
        flow: [
          {
            dest: '@Avalanche',
            src: 'Beefy_re7_Avalanche',
            amount,
            fee: feeCall,
          },
        ],
      },
      kit,
    ),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    { _method: 'exit', _cap: 'seat' },
  ]);
  t.snapshot(log, 'call log');

  const rawMemo = log[4].opts!.memo;
  const decodedCalls = decodeFunctionCall(rawMemo, [
    'approve(address,uint256)',
    'beefyWithdrawUSDC(address,uint256)',
    'approve(address,uint256)',
  ]);
  t.snapshot(decodedCalls, 'decoded calls');

  await documentStorageSchema(t, storage, docOpts);
});

test('swap reward token to stable token via 1inch', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const feeAcct = AmountMath.make(BLD, 50n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, storage, txResolver } = mocks(
    {},
    { Deposit: amount },
  );
  const { log } = offer;

  const kit = await ctx.makePortfolioKit();

  // Phase 1: provision the Avalanche remote account so we know the address the
  // swap proceeds must return to (`dstReceiver`).
  await Promise.all([
    executeSteps(
      orch,
      ctx,
      offer.seat,
      {
        flow: [
          { src: '<Deposit>', dest: '@agoric', amount },
          { src: '@agoric', dest: '@noble', amount },
          { src: '@noble', dest: '@Avalanche', amount, fee: feeAcct },
        ],
      },
      kit,
    ),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  const { getPortfolioStatus } = makeStorageTools(storage);
  const { accountIdByChain } = await getPortfolioStatus(1);
  const avalancheAccountId = accountIdByChain.Avalanche;
  assert(avalancheAccountId, 'Avalanche remote account provisioned');
  const receiver = parseAccountId(avalancheAccountId).accountAddress;

  // Phase 2: signed swap instructions are bound to the step; the contract
  // reconstructs the swap() calldata, pinning dstReceiver to our own account.
  // Run the swap step and check the reconstructed call.
  const { oneInchRouter } = contractsMock.Avalanche;
  const swap = makeOneInchSwap('Avalanche', amount.value);
  const { tokenIn, amountIn, tokenOut } = swap;
  // The router's min USDC out is the signed minimum, also the movement amount.
  const minReturnAmount = swap.minAmountOut;
  // The contract must reconstruct this, filling dstToken/dstReceiver itself.
  // viem returns checksummed addresses from decodeFunctionData.
  const expectedSwap = {
    functionName: 'swap',
    args: [
      getAddress(swap.executor),
      {
        srcToken: getAddress(tokenIn),
        dstToken: getAddress(tokenOut),
        srcReceiver: getAddress(swap.srcReceiver),
        dstReceiver: getAddress(receiver as `0x${string}`),
        amount: amountIn,
        minReturnAmount,
        flags: 0n,
      },
      swap.data,
    ],
  };

  const seat2 = makeMockSeat({ Deposit: amount }, undefined, log);
  const swapP = executeBoundPlan(
    orch,
    ctx,
    seat2,
    {
      flow: [
        {
          src: '@Avalanche',
          dest: '@Avalanche',
          amount,
          fee: feeCall,
          swap: { provider: '1inch', index: 0 },
        },
      ],
    },
    { 0: swap },
    kit,
    {
      ...DEFAULT_FLOW_CONFIG,
      features: {
        ...DEFAULT_FLOW_CONFIG?.features,
        experimentalSwap: true,
      },
    },
  );
  await Promise.all([swapP, txResolver.settleUntil(swapP)]);

  t.log(log.map(msg => msg._method).join(', '));

  const router = oneInchRouter!.toLowerCase();

  // Find the GMP transfer whose multicall is the approve -> 1inch swap.
  const swapMemo = log
    .filter((e: any) => e._method === 'transfer' && e.opts?.memo)
    .map((e: any) => {
      try {
        return decodeMultiCalls(e.opts.memo);
      } catch {
        return undefined;
      }
    })
    .find(
      decoded =>
        decoded?.calls.length === 3 &&
        decoded.calls[1].target.toLowerCase() === router,
    );
  t.truthy(swapMemo, 'found 1inch swap multicall');
  assert(swapMemo);

  const [approveIn, swapCall, approveReset] = swapMemo.calls;
  // approve(router, amountIn) on the reward token, the verbatim 1inch router
  // call, then approve(router, 0) to clear any residual allowance.
  const decodeApprove = (data: `0x${string}`) => {
    const decoded = decodeFunctionData({ abi: erc20ABI, data });
    assert(decoded.functionName === 'approve');
    const [spender, value] = decoded.args;
    return {
      functionName: decoded.functionName,
      spender: spender.toLowerCase(),
      value,
    };
  };

  t.is(approveIn.target.toLowerCase(), tokenIn);
  t.deepEqual(decodeApprove(approveIn.data), {
    functionName: 'approve',
    spender: router,
    value: amountIn,
  });

  const decodeSwap = (data: `0x${string}`) =>
    decodeFunctionData({ abi: oneInchRouterABI, data });
  const swapSelector = toFunctionSelector(
    getAbiItem({ abi: oneInchRouterABI, name: 'swap' }),
  );

  t.is(swapCall.target.toLowerCase(), router);
  t.is(swapCall.data.slice(0, 10), swapSelector, 'swap() selector from ABI');
  t.deepEqual(
    decodeSwap(swapCall.data),
    expectedSwap,
    'contract reconstructed the swap() args with pinned dstToken/dstReceiver',
  );
  t.is(
    swapCall.data,
    `${encodeFunctionData({ abi: oneInchRouterABI, ...expectedSwap } as any)}${swap.calldataSuffix.slice(2)}`,
    'the signed suffix follows the encoded arguments, as 1inch appends it',
  );

  t.is(approveReset.target.toLowerCase(), tokenIn);
  t.deepEqual(decodeApprove(approveReset.data), {
    functionName: 'approve',
    spender: router,
    value: 0n,
  });

  await documentStorageSchema(t, storage, docOpts);
});

test('swap fails when experimentalSwap feature is disabled', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, ctx, offer } = mocks({}, { Deposit: amount });
  const { log } = offer;

  const kit = await ctx.makePortfolioKit();

  const seat = makeMockSeat({ Deposit: amount }, undefined, log);
  // DEFAULT_FLOW_CONFIG has no `experimentalSwap` feature flag set, so the
  // swap step must be rejected before any GMP calls are made.
  await t.throwsAsync(() =>
    executeBoundPlan(
      orch,
      ctx,
      seat,
      {
        flow: [
          {
            src: '@Avalanche',
            dest: '@Avalanche',
            amount,
            fee: feeCall,
            swap: { provider: '1inch', index: 0 },
          },
        ],
      },
      { 0: makeOneInchSwap('Avalanche', amount.value) },
      kit,
      DEFAULT_FLOW_CONFIG,
    ),
  );

  t.falsy(
    log.some((e: any) => e._method === 'transfer'),
    'no GMP transfer should be attempted',
  );

  const failCall = log.find((e: any) => e._method === 'fail');
  t.truthy(
    failCall,
    'seat.fail() should be called when experimentalSwap is disabled',
  );
  t.regex(`${failCall?.reason}`, /swap not supported/);
});

test('reward claims and swaps execute only bound evidence', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const feeCall = AmountMath.make(BLD, 100n);
  const config = {
    ...DEFAULT_FLOW_CONFIG,
    features: { ...DEFAULT_FLOW_CONFIG?.features, experimentalSwap: true },
  };
  const swapStep: MovementDesc = {
    src: '@Avalanche',
    dest: '@Avalanche',
    amount,
    fee: feeCall,
    swap: { provider: '1inch', index: 0 },
  };
  const claimStep: MovementDesc = {
    src: 'Aave_Avalanche',
    dest: '@Avalanche',
    amount: make(USDC, 0n),
    fee: feeCall,
    claimRewards: { protocol: 'aave', index: 0 },
  };
  const swap = makeOneInchSwap('Avalanche', amount.value);
  const claim = makeAaveClaim('Avalanche');
  const cases: Array<
    [
      string,
      MovementDesc,
      NonNullable<ResolvedFlowPlan['boundSteps']>,
      RegExp,
      Partial<PortfolioInstanceContext>?,
    ]
  > = [
    ['unbound swap', swapStep, {}, /require a bound step at movement 0/],
    ['unbound claim', claimStep, {}, /require a bound step at movement 0/],
    [
      'swap bound to a claim',
      swapStep,
      { 0: claim },
      /claim evidence does not match movement/,
    ],
    [
      'claim bound to a swap',
      claimStep,
      { 0: swap },
      /swap instructions do not match movement/,
    ],
    [
      'swap amount other than its minimum',
      { ...swapStep, amount: make(USDC, amount.value - 1n) },
      { 0: swap },
      /swap instructions do not match movement/,
    ],
    [
      'claim with an amount',
      { ...claimStep, amount: make(USDC, 1n) },
      { 0: claim },
      /claim evidence does not match movement/,
    ],
    [
      'claim evidence for another instrument',
      claimStep,
      { 0: { ...claim, src: 'Aave_Arbitrum' } },
      /claim evidence does not match movement/,
    ],
    [
      'protected swap input',
      swapStep,
      { 0: { ...swap, tokenIn: contractsMock.Avalanche.aaveUSDC } },
      /is a protected token of "Avalanche"/,
    ],
  ];
  const changed = (addresses: Partial<EVMContractAddresses>) => ({
    contracts: {
      ...contractsMock,
      Avalanche: { ...contractsMock.Avalanche, ...addresses },
    },
  });
  cases.push(
    [
      'changed router',
      swapStep,
      { 0: swap },
      /swap configuration no longer matches on "Avalanche"/,
      changed({ oneInchRouter: '0x0000000000000000000000000000000000000001' }),
    ],
    [
      'changed USDC',
      swapStep,
      { 0: swap },
      /swap configuration no longer matches on "Avalanche"/,
      changed({ usdc: '0x0000000000000000000000000000000000000001' }),
    ],
    [
      'changed rewards controller',
      claimStep,
      { 0: claim },
      /"aave" claim configuration no longer matches on "Avalanche"/,
      changed({
        aaveRewardsController: '0x0000000000000000000000000000000000000001',
      }),
    ],
  );
  for (const [name, step, boundSteps, message, ctxChange] of cases) {
    const { orch, ctx, offer } = mocks({}, { Deposit: amount });
    const kit = await ctx.makePortfolioKit();
    await t.throwsAsync(
      executeBoundPlan(
        orch,
        { ...ctx, ...ctxChange },
        offer.seat,
        { flow: [step] },
        boundSteps,
        kit,
        config,
      ),
      { message },
      name,
    );
    t.false(
      offer.log.some(({ _method }) => _method === 'transfer'),
      `${name}: no GMP transfer`,
    );
  }
});

// EVM wallet integration flow
test('openPortfolio from EVM with Permit2 completes a deposit flow', async t => {
  // Use a mixed-case spender to ensure case-insensitive address checks.
  const mixedCaseSpender =
    contractsMock.Arbitrum.depositFactory.toUpperCase() as Address;
  const permitDetails: PermitDetails = {
    chainId: BigInt(axelarCCTPConfig.Arbitrum.reference),
    token: contractsMock.Arbitrum.usdc,
    amount: 1_000_000_000n,
    spender: mixedCaseSpender,
    permit2Payload: {
      permit: {
        deadline: 1357923600n,
        nonce: 7115368379195441n,
        permitted: {
          amount: 1_000_000_000n,
          token: contractsMock.Arbitrum.usdc,
        },
      },
      owner: '0x1111111111111111111111111111111111111111',
      witness:
        '0x0000000000000000000000000000000000000000000000000000000000000000',
      witnessTypeString: 'OpenPortfolioWitness',
      signature: '0x1234' as `0x${string}`,
    },
  };
  const amount = make(USDC, permitDetails.amount);
  const targetAllocation = {
    Aave_Arbitrum: 6000n, // 60% in basis points
    Compound_Arbitrum: 4000n, // 40% in basis points
  };

  const { orch, ctx, offer, cosmosId, storage, txResolver } = mocks();
  const { log, seat } = offer;
  // EVM-opened portfolios have a sourceAccountId (cf. openPortfolioFromEVM)
  const kit = await ctx.makePortfolioKit({
    sourceAccountId: 'eip155:42161:0x1111111111111111111111111111111111111111',
  });
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus, getFlowHistory } = makeStorageTools(storage);
  let flowNum: number | undefined;

  const webUiDone = openPortfolio(
    orch,
    ctx,
    seat,
    { targetAllocation },
    kit,
    {
      features: {
        useProgressTracker: true,
      },
    },
    { fromChain: 'Arbitrum', permitDetails, amount },
  );

  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    if (detail.type !== 'deposit') throw t.fail(detail.type);
    flowNum = Number(flowId.replace('flow', ''));
    const fee = make(BLD, 100n);
    const fromChain = detail.fromChain as AxelarChain;
    const steps: MovementDesc[] = [
      { src: `+${fromChain}`, dest: `@${fromChain}`, amount, fee },
    ];
    kit.planner.resolveFlowPlan(flowNum, steps);

    // Complete GMP transaction
    await txResolver.drainPending();
  })();

  await Promise.all([webUiDone, plannerP, offer.factoryPK.promise]);

  await eventLoopIteration();
  const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
  t.deepEqual(flowsRunning, {}, 'flow should be cleaned up after completion');
  if (flowNum === undefined) {
    throw new Error('flow number not captured');
  }
  const flowHistory = await getFlowHistory(portfolioId, flowNum);
  t.is(flowHistory.at(-1)?.state, 'done');

  t.log(log.map(msg => msg._method).join(', '));
  const axelarId = await cosmosId('axelar');
  const setupCalls = [{ _method: 'monitorTransfers' }];
  const gmpCalls = [{ _method: 'transfer', address: { chainId: axelarId } }];
  t.like(log, [...setupCalls, ...gmpCalls, { _method: 'exit', _cap: 'seat' }]);
  t.snapshot(log, 'call log');

  const axelarTransfer = log.find(
    (e: any) => e._method === 'transfer' && e.address?.chainId === axelarId,
  );
  const rawMemo = axelarTransfer?.opts?.memo;
  t.truthy(rawMemo);
  const decodedPayload = decodeCreateAndDepositPayload(rawMemo as string);
  const lca = kit.reader.getLocalAccount();
  t.is(decodedPayload.lcaOwner, lca.getAddress().value);
  t.is(
    decodedPayload.tokenOwner.toLowerCase(),
    permitDetails.permit2Payload.owner.toLowerCase(),
  );
  t.is(
    decodedPayload.permit.permitted.token,
    permitDetails.permit2Payload.permit.permitted.token,
  );
  t.is(
    decodedPayload.permit.permitted.amount,
    permitDetails.permit2Payload.permit.permitted.amount,
  );
  t.is(decodedPayload.permit.nonce, permitDetails.permit2Payload.permit.nonce);
  t.is(
    decodedPayload.permit.deadline,
    permitDetails.permit2Payload.permit.deadline,
  );
  t.is(decodedPayload.signature, permitDetails.permit2Payload.signature);

  t.snapshot(decodedPayload, 'decoded payload');
});

test.todo(
  'openPortfolio from EVM with Permit2 retries when sendCreateAndDepositCall/Factory.execute fails',
);

test.todo(
  'openPortfolio from EVM with Permit2 handles subsequent deposits without skipping +Base -> @Base',
);

test.todo(
  'openPortfolio from EVM with Permit2 rejects permit with unexpected token for fromChain',
);

test.todo(
  'openPortfolio from EVM with Permit2 rejects deposit for unsupported chain',
);

test.todo(
  'openPortfolio from EVM with Permit2 rejects deposit with wrong spender',
);

test.todo(
  'openPortfolio from EVM with Permit2 rejects permit with zero amount',
);

test('the inert seat refuses a payout before the LCA is debited', async t => {
  const { orch, ctx, inertSeat } = mocks({});
  // Real zoeTools, so its seat checks are what's under test. Only
  // `hasExited()` should be reached, so zcf is a bare stub.
  const zoeTools = makeZoeTools(
    {} as ZCF,
    {
      when: async p => p,
      allVows: ps => Promise.all(ps),
      allSettled: ps => Promise.allSettled(ps),
      asVow: async thunk => thunk(),
    } as any,
  );
  // Spy on withdrawals from the portfolio's Agoric LCA.
  const withdrawals: unknown[] = [];
  const spyOrch = harden({
    ...orch,
    async getChain(name: string) {
      const chain = await orch.getChain(name);
      if (name !== 'agoric') return chain;
      return harden({
        ...chain,
        async makeAccount(): Promise<unknown> {
          const account = await chain.makeAccount();
          return Far('SpiedAccount', {
            ...account,
            async withdraw(amount) {
              withdrawals.push(amount);
              return harden({});
            },
          });
        },
      });
    },
  }) as Orchestrator;
  const kit = await ctx.makePortfolioKit({
    sourceAccountId: 'eip155:42161:0x1111111111111111111111111111111111111111',
  });

  const amount = make(USDC, 1_000_000n);
  // A user-supplied flow skips plan vetting, isolating the seat itself.
  await t.throwsAsync(
    executePlan(
      spyOrch,
      { ...ctx, zoeTools: zoeTools as any },
      inertSeat,
      { flow: [{ src: '@agoric', dest: '<Cash>', amount }] },
      kit,
      { type: 'rebalance' },
    ),
    { message: /withdrawToSeat.*seat cannot have exited/ },
  );
  t.deepEqual(withdrawals, [], 'no withdrawal from the LCA');
});

// #region wayFromSrcToDest withdraw tests

test('wayFromSrcToDest reaches an instrument only from its own chain', t => {
  // AGO-1656: a step runs on its account's chain, so a mismatch would act on
  // a different instrument than the one named and recorded.
  const amount = AmountMath.make(USDC, 2_000_000n);
  const fee = make(BLD, 100n);
  for (const [poolKey, { chainName: poolChain }] of Object.entries(
    PoolPlaces,
  ) as [PoolKey, (typeof PoolPlaces)[PoolKey]][]) {
    for (const chain of Object.keys(SupportedChain) as SupportedChain[]) {
      const account = `@${chain}` as const;
      const moves = [
        { src: account, dest: poolKey, amount, fee },
        { src: poolKey, dest: account, amount, fee },
      ];
      for (const move of moves) {
        const label = `${move.src} -> ${move.dest}`;
        if (chain === poolChain) {
          t.notThrows(() => wayFromSrcToDest(move), label);
        } else {
          t.throws(
            () => wayFromSrcToDest(move),
            {
              message: `pool ${JSON.stringify(poolKey)} lives on ${JSON.stringify(poolChain)}, not ${JSON.stringify(chain)}`,
            },
            label,
          );
        }
      }
    }
  }
});

test('wayFromSrcToDest handles @Arbitrum -> -Arbitrum (same-chain withdraw)', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const actual = wayFromSrcToDest({
    src: '@Arbitrum',
    dest: '-Arbitrum',
    amount,
  });
  t.deepEqual(actual, { how: 'withdrawToEVM', dest: 'Arbitrum' });
});

test('wayFromSrcToDest handles @noble -> -Arbitrum (CCTP to user)', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const actual = wayFromSrcToDest({ src: '@noble', dest: '-Arbitrum', amount });
  t.deepEqual(actual, { how: 'CCTPtoUser', dest: 'Arbitrum' });
});

test('wayFromSrcToDest rejects @agoric -> -Arbitrum (invalid src for withdraw)', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  t.throws(
    () => wayFromSrcToDest({ src: '@agoric', dest: '-Arbitrum', amount }),
    { message: /src for withdraw to "Arbitrum" must be same chain or noble/ },
  );
});

test('wayFromSrcToDest handles @agoric -> <Cash>', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const actual = wayFromSrcToDest({ src: '@agoric', dest: '<Cash>', amount });
  t.deepEqual(actual, { how: 'withdrawToSeat' });
});

test('wayFromSrcToDest rejects @Arbitrum -> <Cash> (seat is fed from @agoric)', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  t.throws(
    () => wayFromSrcToDest({ src: '@Arbitrum', dest: '<Cash>', amount }),
    { message: /src for "<Cash>" must be @agoric, not "@Arbitrum"/ },
  );
});

// #endregion

// #region wayFromSrcToDest swap tests

test('wayFromSrcToDest handles @Avalanche -> @Avalanche (reward swap)', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const actual = wayFromSrcToDest({
    src: '@Avalanche',
    dest: '@Avalanche',
    amount,
    swap: { provider: '1inch', index: 0 },
  });
  t.deepEqual(actual, { how: 'swap', chain: 'Avalanche' });
});

test('wayFromSrcToDest handles @Base -> @Base (Merkl claim)', t => {
  const amount = AmountMath.make(USDC, 0n);
  const actual = wayFromSrcToDest({
    src: '@Base',
    dest: '@Base',
    amount,
    claimRewards: { protocol: 'merkl', index: 0 },
  });
  t.deepEqual(actual, { how: 'Merkl', chain: 'Base' });
});

test('wayFromSrcToDest rejects instrument claims from an account', t => {
  const amount = AmountMath.make(USDC, 0n);
  t.throws(
    () =>
      wayFromSrcToDest({
        src: '@Base',
        dest: '@Base',
        amount,
        claimRewards: { protocol: 'aave', index: 0 },
      }),
    { message: /"aave" claims must come from an instrument/ },
  );
});

test('wayFromSrcToDest rejects @Avalanche -> @Avalanche without swap params', t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  t.throws(
    () => wayFromSrcToDest({ src: '@Avalanche', dest: '@Avalanche', amount }),
    { message: /must be noble/ },
  );
});

// #endregion

// #region evmHandler.rebalance tests

// XXX: These tests should exercise the flows directly without evmHandler
//      `portfolio.exos.test.ts` should test that executePlan gets called

test('evmHandler.rebalance completes a rebalance flow', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const fee = AmountMath.make(BLD, 100n);

  // Valid checksummed Ethereum address (42161 is Arbitrum chain ID)
  const sourceAccountId =
    'eip155:42161:0x1234567890AbcdEF1234567890aBcdef12345678';

  const { ctx, offer, storage, txResolver } = mocks({}, {});
  const { log } = offer;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus, getFlowHistory } = makeStorageTools(storage);
  let flowNum: number | undefined;

  // Invoke rebalance via evmHandler with target allocation
  const allocations = [
    { instrument: 'Aave_Arbitrum', portion: 60n },
    { instrument: 'Compound_Arbitrum', portion: 40n },
  ];
  const flowKey = kit.evmHandler.rebalance(allocations);
  t.regex(flowKey, /^flow\d+$/);

  // Planner provides a rebalance plan
  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    if (detail.type !== 'rebalance')
      throw t.fail(`expected rebalance, got ${detail.type}`);
    flowNum = Number(flowId.replace('flow', ''));

    // Simple rebalance: move from one position to another
    const steps: MovementDesc[] = [
      { src: 'Aave_Arbitrum', dest: '@Arbitrum', amount, fee },
      { src: '@Arbitrum', dest: 'Compound_Arbitrum', amount, fee },
    ];
    kit.planner.resolveFlowPlan(flowNum, steps);
    await txResolver.drainPending();
  })();

  await plannerP;
  await eventLoopIteration();

  t.log(log.map(msg => msg._method).join(', '));

  // Verify the flow completed and was cleaned up
  const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
  t.deepEqual(flowsRunning, {}, 'flow should be cleaned up after completion');
  if (flowNum === undefined) throw new Error('flow number not captured');
  const flowHistory = await getFlowHistory(portfolioId, flowNum);
  t.is(flowHistory.at(-1)?.state, 'done');
});

test('evmHandler.rebalance rejects when sourceAccountId is not set', async t => {
  const { ctx } = mocks({}, {});

  // Create kit WITHOUT sourceAccountId
  const kit = await ctx.makePortfolioKit();

  t.throws(
    () =>
      kit.evmHandler.rebalance([
        { instrument: 'Aave_Arbitrum', portion: 100n },
      ]),
    { message: /rebalance requires sourceAccountId to be set/ },
  );
});

// #endregion evmHandler.rebalance tests

// #region evmHandler.withdraw step execution tests

// XXX: These tests should exercise the flows directly without evmHandler
//      portfolio.exos.test.ts should test that executePlan gets called

test('evmHandler.withdraw via CCTPtoUser sends depositForBurn to user address', async t => {
  const withdrawAmount = 2_000_000n;
  const amount = AmountMath.make(USDC, withdrawAmount);

  // Valid checksummed Ethereum address (42161 is Arbitrum chain ID)
  const sourceAccountId =
    'eip155:42161:0x1234567890AbcdEF1234567890aBcdef12345678';

  const { ctx, offer, storage, txResolver } = mocks({}, {});
  const { log } = offer;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus } = makeStorageTools(storage);

  // Invoke withdraw via evmHandler
  const flowKey = kit.evmHandler.withdraw({
    withdrawDetails: {
      amount: withdrawAmount,
      token: contractsMock.Arbitrum.usdc,
    },
    domain: { chainId: 42161n },
  });
  t.regex(flowKey, /^flow\d+$/);

  // Planner provides a CCTPtoUser step (funds routed through Noble)
  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId]] = Object.entries(flowsRunning);
    const flowNum = Number(flowId.replace('flow', ''));

    const steps: MovementDesc[] = [
      { src: '@noble', dest: '-Arbitrum', amount },
    ];
    kit.planner.resolveFlowPlan(flowNum, steps);
    await txResolver.drainPending();
  })();

  await plannerP;
  await eventLoopIteration();

  t.log(log.map(msg => msg._method).join(', '));

  // Verify depositForBurn was called with user's address
  const depositForBurnCall = log.find(
    (entry: any) => entry._method === 'depositForBurn',
  );
  t.truthy(depositForBurnCall, 'depositForBurn should be called');
  t.is(
    depositForBurnCall?.destinationAddress,
    sourceAccountId,
    'destination should be user address from sourceAccountId',
  );

  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'transfer', address: { chainId: 'noble-1' } },
    { _method: 'depositForBurn' },
  ]);

  t.snapshot(log, 'call log');
  await documentStorageSchema(t, storage, docOpts);
});

test('evmHandler.withdraw via GMP sends ERC20 transfer to user address', async t => {
  const withdrawAmount = 2_000_000n;
  const amount = AmountMath.make(USDC, withdrawAmount);
  const fee = AmountMath.make(BLD, 100n);

  // Valid checksummed Ethereum address (42161 is Arbitrum chain ID)
  const sourceAccountId =
    'eip155:42161:0x1234567890AbcdEF1234567890aBcdef12345678';

  const { ctx, offer, storage, txResolver, cosmosId } = mocks({}, {});
  const { log } = offer;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus, getFlowHistory } = makeStorageTools(storage);
  let flowNum: number | undefined;

  // Invoke withdraw via evmHandler
  const flowKey = kit.evmHandler.withdraw({
    withdrawDetails: {
      amount: withdrawAmount,
      token: contractsMock.Arbitrum.usdc,
    },
    domain: { chainId: 42161n },
  });
  t.regex(flowKey, /^flow\d+$/);

  // Planner provides a GMP withdrawToEVM step (same-chain withdraw)
  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    if (detail.type !== 'withdraw')
      throw t.fail(`expected withdraw, got ${detail.type}`);
    flowNum = Number(flowId.replace('flow', ''));
    t.is(detail.toChain, 'Arbitrum', 'toChain should be Arbitrum');
    t.deepEqual(detail.amount, amount, 'amount should match');

    const steps: MovementDesc[] = [
      { src: '@Arbitrum', dest: '-Arbitrum', amount, fee },
    ];
    kit.planner.resolveFlowPlan(flowNum, steps);
    await txResolver.drainPending();
  })();

  await plannerP;
  await eventLoopIteration();

  t.log(log.map(msg => msg._method).join(', '));

  // Should have GMP transfers for the ERC20 transfer call
  const axelarId = await cosmosId('axelar');
  const gmpTransfers = log.filter(
    (entry: any) =>
      entry._method === 'transfer' && entry.address?.chainId === axelarId,
  );
  t.true(
    gmpTransfers.length > 0,
    'GMP transfer should be made for withdrawToEVM',
  );

  // Verify the flow completes successfully (no fail call)
  const failCall = log.find((entry: any) => entry._method === 'fail');
  t.falsy(failCall, 'seat should not fail');

  // Verify the flow completed and was cleaned up
  const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
  t.deepEqual(flowsRunning, {}, 'flow should be cleaned up after completion');
  if (flowNum === undefined) throw new Error('flow number not captured');
  const flowHistory = await getFlowHistory(portfolioId, flowNum);
  t.is(flowHistory.at(-1)?.state, 'done');

  t.snapshot(log, 'call log');
  await documentStorageSchema(t, storage, docOpts);
});

test('evmHandler.withdraw rejects when sourceAccountId is not set', async t => {
  const { ctx } = mocks({}, {});

  // Create kit WITHOUT sourceAccountId
  const kit = await ctx.makePortfolioKit();

  t.throws(
    () =>
      kit.evmHandler.withdraw({
        withdrawDetails: {
          amount: 2_000_000n,
          token: contractsMock.Arbitrum.usdc,
        },
        domain: { chainId: 42161n },
      }),
    { message: /withdraw requires sourceAccountId to be set/ },
  );
});

// #endregion evmHandler.withdraw tests

// #region evmHandler.deposit tests

/**
 * Execute an EVM Permit2 deposit flow and wait for completion.
 */
const doDeposit = async ({
  t,
  kit,
  storage,
  txResolver,
  permitDetails,
  orch,
  ctx,
  expectedFlowOutcome = 'done',
  planSteps,
}: Pick<Mocks, 'txResolver' | 'storage'> & {
  t: Assertions;
  kit: GuestInterface<PortfolioKit>;
  orch: Orchestrator;
  ctx: PortfolioInstanceContext;
  permitDetails: PermitDetails;
  expectedFlowOutcome?: 'done' | 'fail';
  planSteps?: MovementDesc[];
}) => {
  const fromChain = 'Arbitrum';
  // XXX: Support arbistrary chain
  assert(`${permitDetails.chainId}` === axelarCCTPConfig[fromChain].reference);

  const amount = AmountMath.make(USDC, permitDetails.amount);
  const flowDetail: FlowDetail = { type: 'deposit', amount, fromChain };
  const startedFlow = kit.manager.startFlow(flowDetail);
  const seat = makeMockSeat({}, {}, []);

  void executePlan(
    orch,
    ctx,
    seat,
    {},
    kit,
    flowDetail,
    startedFlow,
    undefined,
    { evmDepositDetail: { ...permitDetails, fromChain } },
  ).catch(() => {}); // check outcome through flowStatus

  const flowNum = startedFlow.flowId;
  const portfolioId = kit.reader.getPortfolioId();
  const { getFlowStatus } = makeStorageTools(storage);

  const fee = make(BLD, 100n);
  const steps: MovementDesc[] = planSteps ?? [
    {
      src: `+${fromChain}`,
      dest: `@${fromChain}`,
      amount,
      fee,
    },
  ];
  kit.planner.resolveFlowPlan(flowNum, steps);
  await txResolver.drainPending();
  await eventLoopIteration();

  const flowStatus = await getFlowStatus(portfolioId, flowNum);
  t.is(flowStatus?.state, expectedFlowOutcome);
  return flowStatus;
};

test('evmHandler.deposit via Permit2 rejects an empty plan', async t => {
  const { orch, ctx, storage, txResolver } = mocks({}, {});
  const { getPortfolioStatus } = makeStorageTools(storage);
  const permitDetails = makePermitDetails();
  const sourceAccountId =
    `eip155:${permitDetails.chainId}:${permitDetails.permit2Payload.owner.toLowerCase()}` as AccountId;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  await provideCosmosAccount(orch, 'agoric', kit, silent);

  const flowStatus = await doDeposit({
    t,
    kit,
    orch,
    ctx,
    storage,
    txResolver,
    permitDetails,
    expectedFlowOutcome: 'fail',
    planSteps: [],
  });
  if (!flowStatus || !('error' in flowStatus)) {
    throw t.fail('expected failed flow status with an error');
  }
  t.regex(flowStatus.error, /permit2 step missing/);

  const { accountIdByChain } = await getPortfolioStatus(
    kit.reader.getPortfolioId(),
  );
  t.deepEqual(Object.keys(accountIdByChain), ['agoric']);
});

test('evmHandler.deposit via Permit2 with unknown spender is rejected', async t => {
  const { orch, ctx, storage, txResolver } = mocks({}, {});
  const { getPortfolioStatus } = makeStorageTools(storage);

  const existingWallet =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Address;
  const permitDetails = makePermitDetails({
    spender: '0x0000000000000000000000000000000000009999' as Address,
  });
  const sourceAccountId =
    `eip155:${permitDetails.chainId}:${permitDetails.permit2Payload.owner.toLowerCase()}` as AccountId;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  await provideCosmosAccount(orch, 'agoric', kit, silent);

  assert(
    axelarCCTPConfig.Arbitrum.reference === `${permitDetails.chainId}`,
    'chainId should match axelarCCTPConfig',
  );
  kit.manager.resolveAccount({
    namespace: 'eip155',
    chainName: 'Arbitrum',
    chainId: `eip155:${permitDetails.chainId}`,
    remoteAddress: existingWallet,
  });

  const { accountIdByChain: byChain } = await getPortfolioStatus(
    kit.reader.getPortfolioId(),
  );
  // agoric and Arbitrum account have been pre-created
  t.deepEqual(Object.keys(byChain), ['Arbitrum', 'agoric']);

  await doDeposit({
    t,
    kit,
    orch,
    ctx,
    storage,
    txResolver,
    permitDetails,
    expectedFlowOutcome: 'fail',
  });

  await documentStorageSchema(t, storage, docOpts);
});

/**
 * This test uses the depositFactory contract as the spender address.
 */
test('evmHandler.deposit via Permit2 to missing and existing wallet with depositFactory as spender succeeds', async t => {
  const { orch, ctx, storage, txResolver } = mocks({}, {});
  const { getPortfolioStatus } = makeStorageTools(storage);

  const permitDetails = makePermitDetails();
  const depositFactoryAccountId =
    `eip155:${permitDetails.chainId}:${contractsMock.Arbitrum.depositFactory}` as AccountId;
  const sourceAccountId =
    `eip155:${permitDetails.chainId}:${permitDetails.permit2Payload.owner.toLowerCase()}` as AccountId;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  await provideCosmosAccount(orch, 'agoric', kit, silent);
  const contractAddress = (await ctx.contractAccount).getAddress();
  const contractAccountId =
    `cosmos:${contractAddress.chainId}:${contractAddress.value}` as AccountId;

  const { accountIdByChain: byChainBefore } = await getPortfolioStatus(
    kit.reader.getPortfolioId(),
  );
  // Only agoric, no Arbitrum account yet since we haven't done any flows
  t.deepEqual(Object.keys(byChainBefore), ['agoric']);

  // Do an initial deposit, then do another deposit with the same permit details
  // to ensure we can use the `createAndDeposit` logic on an existing account.
  await doDeposit({ t, kit, orch, ctx, storage, txResolver, permitDetails });
  t.like(
    storage.getDeserialized('published.ymax0.pendingTxs.tx0').at(-1),
    {
      type: 'MAKE_ACCOUNT',
      status: 'success',
      sourceAddress: contractAccountId,
      destinationAddress: depositFactoryAccountId,
      factoryAddr: contractsMock.Arbitrum.factory,
    },
    'check first deposit creates and deposits via the depositFactory',
  );

  const { accountIdByChain: byChainAfter, accountsPending } =
    await getPortfolioStatus(kit.reader.getPortfolioId());
  t.deepEqual(Object.keys(byChainAfter), ['Arbitrum', 'agoric']);
  t.deepEqual(accountsPending, []);

  await doDeposit({ t, kit, orch, ctx, storage, txResolver, permitDetails });
  t.like(
    storage.getDeserialized('published.ymax0.pendingTxs.tx2').at(-1),
    {
      type: 'MAKE_ACCOUNT',
      status: 'success',
      sourceAddress: contractAccountId,
      destinationAddress: depositFactoryAccountId,
      factoryAddr: contractsMock.Arbitrum.factory,
      expectedAddr: byChainAfter.Arbitrum!.split(':').at(-1),
    },
    'check second deposit goes through same flow and hits the depositFactory address again',
  );

  await documentStorageSchema(t, storage, docOpts);
});

/**
 * This test uses the router contract as the spender address.
 */
test('evmHandler.deposit via Permit2 to missing and existing wallet with router as spender succeeds', async t => {
  const { orch, ctx, storage, txResolver } = mocks({}, {});
  const { getPortfolioStatus } = makeStorageTools(storage);

  const permitDetails = makePermitDetails({
    spender: contractsMock.Arbitrum.remoteAccountRouter,
  });
  const destinationAccountId =
    `eip155:${permitDetails.chainId}:${contractsMock.Arbitrum.remoteAccountRouter}` as AccountId;
  const sourceAccountId =
    `eip155:${permitDetails.chainId}:${permitDetails.permit2Payload.owner.toLowerCase()}` as AccountId;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  await provideCosmosAccount(orch, 'agoric', kit, silent);
  const contractAddress = (await ctx.contractAccount).getAddress();
  const contractAccountId =
    `cosmos:${contractAddress.chainId}:${contractAddress.value}` as AccountId;

  const { accountIdByChain: byChainBefore } = await getPortfolioStatus(
    kit.reader.getPortfolioId(),
  );
  // Only agoric, no Arbitrum account yet since we haven't done any flows
  t.deepEqual(Object.keys(byChainBefore), ['agoric']);

  const lca = kit.reader.getLocalAccount();
  const principalAccount = lca.getAddress().value;

  // Do an initial deposit, then do another deposit with the same permit details
  // to ensure we can use the provide with permit logic on an existing account.
  await doDeposit({ t, kit, orch, ctx, storage, txResolver, permitDetails });
  t.like(
    storage.getDeserialized('published.ymax0.pendingTxs.tx0').at(-1),
    {
      type: 'ROUTED_GMP',
      status: 'success',
      sourceAddress: contractAccountId,
      destinationAddress: destinationAccountId,
      details: {
        instructionType: 'ProvideRemoteAccount',
        expectedRemoteTargetAddress:
          contractsMock.Arbitrum.remoteAccountFactory,
        principalAccount,
      },
    },
    'check first deposit creates and deposits via the router',
  );

  const {
    accountIdByChain: byChainAfter,
    accountsPending,
    accountStateByChain = {},
  } = await getPortfolioStatus(kit.reader.getPortfolioId());
  t.deepEqual(Object.keys(byChainAfter), ['Arbitrum', 'agoric']);
  t.deepEqual(accountsPending, []);
  t.like(accountStateByChain.Arbitrum, {
    state: 'active',
    routerFactory: contractsMock.Arbitrum.remoteAccountFactory,
  });

  await doDeposit({ t, kit, orch, ctx, storage, txResolver, permitDetails });
  t.like(
    storage.getDeserialized('published.ymax0.pendingTxs.tx2').at(-1),
    {
      type: 'ROUTED_GMP',
      status: 'success',
      sourceAddress: contractAccountId,
      destinationAddress: destinationAccountId,
      details: {
        instructionType: 'ProvideRemoteAccount',
        expectedRemoteTargetAddress:
          contractsMock.Arbitrum.remoteAccountFactory,
        principalAccount,
        remoteAccountAddress: accountStateByChain.Arbitrum!.address,
      },
    },
    'check second deposit goes through same flow and hits the router address again',
  );

  await documentStorageSchema(t, storage, docOpts);
});

test('evmHandler.deposit via Permit2 with existing remote account as spender succeeds', async t => {
  const { orch, ctx, storage, txResolver } = mocks({}, {});
  const { getPortfolioStatus } = makeStorageTools(storage);

  const existingWallet =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Address;
  const permitDetails = makePermitDetails({
    spender: existingWallet,
  });
  const existingWalletAccountId =
    `eip155:${permitDetails.chainId}:${existingWallet}` as AccountId;
  const sourceAccountId =
    `eip155:${permitDetails.chainId}:${permitDetails.permit2Payload.owner.toLowerCase()}` as AccountId;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  await provideCosmosAccount(orch, 'agoric', kit, silent);
  const lcaAddress = kit.reader.getLocalAccount().getAddress();
  const lcaAccountId =
    `cosmos:${lcaAddress.chainId}:${lcaAddress.value}` as AccountId;

  kit.manager.resolveAccount({
    namespace: 'eip155',
    chainName: 'Arbitrum',
    chainId: `eip155:${permitDetails.chainId}`,
    remoteAddress: existingWallet,
  });

  const { accountIdByChain: byChain } = await getPortfolioStatus(
    kit.reader.getPortfolioId(),
  );
  // agoric and Arbitrum account have been pre-created
  t.deepEqual(Object.keys(byChain), ['Arbitrum', 'agoric']);

  // Do one deposit and ensure it deposits to the existing wallet address
  // through the remote account directly, without any factory interaction.
  await doDeposit({ t, kit, orch, ctx, storage, txResolver, permitDetails });
  t.like(
    storage.getDeserialized('published.ymax0.pendingTxs.tx0').at(-1),
    {
      type: 'GMP',
      status: 'success',
      sourceAddress: lcaAccountId,
      destinationAddress: existingWalletAccountId,
    },
    'check deposits via the existing wallet',
  );

  await documentStorageSchema(t, storage, docOpts);
});

test('evmHandler.deposit via Permit2 to a nonexisting (predicted) spender wallet succeeds', async t => {
  const { orch, ctx, storage, txResolver } = mocks({}, {});
  const { getPortfolioStatus } = makeStorageTools(storage);

  const {
    chainId,
    permit2Payload: { owner },
  } = makePermitDetails();
  const sourceAccountId =
    `eip155:${chainId}:${owner.toLowerCase()}` as AccountId;
  const kit = await ctx.makePortfolioKit({
    sourceAccountId,
  });
  await provideCosmosAccount(orch, 'agoric', kit, silent);

  const lcaAddress = kit.reader.getLocalAccount().getAddress();
  const nonexistingWallet = predictWalletAddress({
    owner: lcaAddress.value,
    factoryAddress: contractsMock.Arbitrum.factory,
    gatewayAddress: contractsMock.Arbitrum.gateway,
    gasServiceAddress: contractsMock.Arbitrum.gasService,
    walletBytecode: hexToBytes(ctx.walletBytecode.replace(/^0x/, '')),
  });

  const permitDetails = makePermitDetails({
    spender: nonexistingWallet,
    permit2Payload: {
      signature: '0x5678',
    },
  });

  const lcaAccountId =
    `cosmos:${lcaAddress.chainId}:${lcaAddress.value}` as AccountId;
  const nonexistingWalletAccountId =
    `eip155:${permitDetails.chainId}:${nonexistingWallet}` as AccountId;
  const factoryAccountId =
    `eip155:${permitDetails.chainId}:${contractsMock.Arbitrum.factory}` as AccountId;

  const { accountIdByChain: byChainBefore } = await getPortfolioStatus(
    kit.reader.getPortfolioId(),
  );
  // Only agoric, no Arbitrum account yet since we haven't done any flows
  t.deepEqual(Object.keys(byChainBefore), ['agoric']);

  await doDeposit({ t, kit, orch, ctx, storage, txResolver, permitDetails });
  t.deepEqual(
    storage.getDeserialized('published.ymax0.pendingTxs.tx0').at(-1),
    {
      type: 'MAKE_ACCOUNT',
      status: 'success',
      sourceAddress: lcaAccountId,
      destinationAddress: factoryAccountId,
      factoryAddr: contractsMock.Arbitrum.factory,
      expectedAddr: nonexistingWallet,
    },
    'create dispatches to the factory for predicted wallets',
  );

  // Check that the deposit GMP was also performed.
  t.deepEqual(
    storage.getDeserialized('published.ymax0.pendingTxs.tx2').at(-1),
    {
      type: 'GMP',
      status: 'success',
      sourceAddress: lcaAccountId,
      destinationAddress: nonexistingWalletAccountId,
    },
    'deposit flow should also perform GMP to the predicted wallet address',
  );

  const portfolioId = kit.reader.getPortfolioId();
  const { accountIdByChain: byChainAfter } =
    await getPortfolioStatus(portfolioId);
  t.deepEqual(Object.keys(byChainAfter), ['Arbitrum', 'agoric']);
  t.is(
    byChainAfter.Arbitrum,
    nonexistingWalletAccountId,
    'predicted wallet is recorded',
  );

  await documentStorageSchema(t, storage, docOpts);
});

test('evmHandler.deposit via Permit2 with depositFactory as spender to existing wallet fails when expected address mismatch', async t => {
  const { orch, ctx, storage, txResolver } = mocks({}, {});
  const { getPortfolioStatus } = makeStorageTools(storage);

  const existingWallet =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Address;
  const permitDetails = makePermitDetails();
  const sourceAccountId =
    `eip155:${permitDetails.chainId}:${permitDetails.permit2Payload.owner.toLowerCase()}` as AccountId;
  const kit = await ctx.makePortfolioKit({ sourceAccountId });
  await provideCosmosAccount(orch, 'agoric', kit, silent);

  assert(
    axelarCCTPConfig.Arbitrum.reference === `${permitDetails.chainId}`,
    'chainId should match axelarCCTPConfig',
  );
  kit.manager.resolveAccount({
    namespace: 'eip155',
    chainName: 'Arbitrum',
    chainId: `eip155:${permitDetails.chainId}`,
    remoteAddress: existingWallet,
  });

  const { accountIdByChain: byChain } = await getPortfolioStatus(
    kit.reader.getPortfolioId(),
  );
  // agoric and Arbitrum account have been pre-created
  t.deepEqual(Object.keys(byChain), ['Arbitrum', 'agoric']);

  await doDeposit({
    t,
    kit,
    orch,
    ctx,
    storage,
    txResolver,
    permitDetails,
    expectedFlowOutcome: 'fail',
  });

  await documentStorageSchema(t, storage, docOpts);
});

// #endregion evmHandler.deposit tests

test('move Aave position Base -> Optimism via CCTPv2', async t => {
  const { orch, ctx, offer, storage, tapPK, txResolver } = mocks({});
  const { getPortfolioStatus } = makeStorageTools(storage);

  const kit = await ctx.makePortfolioKit();
  const portfolioId = kit.reader.getPortfolioId();

  // Seed a Base Aave position.
  {
    const amount = make(USDC, 50_000_000n);
    const seat = makeMockSeat({ Deposit: amount }, {}, offer.log);
    const feeAcct = AmountMath.make(BLD, 50n);
    const feeCall = AmountMath.make(BLD, 100n);
    const depositP = executeSteps(
      orch,
      ctx,
      seat,
      {
        flow: [
          { src: '<Deposit>', dest: '@agoric', amount },
          { src: '@agoric', dest: '@noble', amount },
          { src: '@noble', dest: '@Base', amount, fee: feeAcct },
          { src: '@Base', dest: 'Aave_Base', amount, fee: feeCall },
        ],
      },
      kit,
    );
    await Promise.all([
      depositP,
      Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
        await txResolver.drainPending();
      }),
    ]);
  }

  const webUiDone = (async () => {
    const seat = makeMockSeat({}, {}, offer.log);
    await executePlan(orch, ctx, seat, {}, kit, { type: 'rebalance' });
  })();

  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    t.log('planner found', { portfolioId, flowId, detail });

    if (detail.type !== 'rebalance') throw t.fail(detail.type);

    const amount = make(USDC, 20_000_000n);
    const feeCall = AmountMath.make(BLD, 100n);
    const feeGmp = AmountMath.make(BLD, 50n);
    const steps: MovementDesc[] = [
      { src: 'Aave_Base', dest: '@Base', amount, fee: feeCall },
      {
        src: '@Base',
        dest: '@Optimism',
        amount,
        fee: feeGmp,
        detail: { cctpVersion: 2n, maxFee: 3n, minFinalityThreshold: 1000n },
      },
      { src: '@Optimism', dest: 'Aave_Optimism', amount, fee: feeCall },
    ];

    t.deepEqual(wayFromSrcToDest(steps[1]), {
      how: 'CCTPv2',
      src: 'Base',
      dest: 'Optimism',
    });

    kit.planner.resolveFlowPlan(Number(flowId.replace('flow', '')), steps);
  })();

  await Promise.all([webUiDone, plannerP, txResolver.drainPending()]);

  const { log } = offer;
  t.log('calls:', log.map(msg => msg._method).join(', '));
  t.snapshot(log, 'call log');

  // Verify destinationCaller in the CCTPv2 depositForBurn memo
  const memoEntries = log.filter(
    (e: any) => e._method === 'transfer' && e.opts?.memo,
  );
  let verified = false;
  for (const entry of memoEntries) {
    let decoded;
    try {
      decoded = decodeFunctionCall(entry.opts!.memo, [
        'approve(address,uint256)',
        'depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)',
      ]);
    } catch {
      continue;
    }
    const depositCall = decoded.calls[1];
    if (depositCall.functionName !== 'depositForBurn') {
      continue;
    }
    // destinationCaller is arg[4] in CCTPv2 depositForBurn
    const destCaller = depositCall.args[4];
    const configuredCaller = contractsMock.Optimism.cctpRelayer
      .toLowerCase()
      .replace(/^0x/, '');
    const expectedCaller = `0x${'0'.repeat(24)}${configuredCaller}`;
    t.is(
      destCaller.toLowerCase(),
      expectedCaller,
      'CCTPv2 depositForBurn destinationCaller matches managed relayer address',
    );
    verified = true;
    break;
  }
  t.true(verified, 'found CCTPv2 depositForBurn call with destinationCaller');

  const { remoteAddress } = kit.reader.getGMPInfo('Optimism');
  t.is(remoteAddress, '0x817f059a7fe5b130f9a331e326f63f3edb3d8214');

  const cctpV2Tx = [...storage.data.keys()]
    .filter(k => k.includes('published.ymax0.pendingTxs.'))
    .map(k => storage.getDeserialized(k).at(-1) as any)
    .find(
      tx =>
        tx.type === 'CCTP_TO_EVM' &&
        tx.amount === 20_000_000n &&
        tx.sourceAddress === `eip155:8453:${remoteAddress}` &&
        tx.destinationAddress === `eip155:10:${remoteAddress}`,
    );
  t.truthy(cctpV2Tx, 'found CCTPv2 pending tx metadata');
  t.is(cctpV2Tx.cctpVersion, 2);
  t.is(
    cctpV2Tx.destinationCaller,
    `eip155:10:${contractsMock.Optimism.cctpRelayer}`,
  );
  t.regex(cctpV2Tx.burnTxId, /^tx\d+$/, 'CCTPv2 tx links its burn tx');
  const [burnTx] = storage
    .getDeserialized(`published.ymax0.pendingTxs.${cctpV2Tx.burnTxId}`)
    .slice(-1) as any[];
  t.true(
    ['GMP', 'ROUTED_GMP'].includes(burnTx.type),
    `burn tx is a GMP: ${burnTx.type}`,
  );
  t.is(burnTx.status, 'success');
  await documentStorageSchema(t, storage, docOpts);
});

const cctpV2BurnFailureTest = test.macro({
  title: (_providedTitle = '', trackCctpBurn: boolean, useRouter: boolean) =>
    `CCTPv2 ${trackCctpBurn ? 'fails' : 'leaves pending'} its tx when the burn GMP fails (${useRouter ? 'routed' : 'legacy'})`,
  async exec(t, trackCctpBurn: boolean, useRouter: boolean) {
    const { resolverClient, storage, makeProgressTracker } = mocks({});
    const lcaAddress = harden({ chainId: 'agoric-3', value: 'agoric1test' });
    const ctx = {
      feeAccount: {
        getAddress: () => lcaAddress,
        send: async () => {
          throw Error('fee send failed');
        },
      },
      lca: { getAddress: () => lcaAddress, transfer: async () => {} },
      gmpFee: { denom: 'uaxl', value: 100n },
      gmpChain: {
        getChainInfo: async () => ({ chainId: 'axelar-testnet-lisbon-3' }),
      },
      gmpAddresses,
      resolverClient,
      axelarIds: axelarIdsMock,
      addresses: contractsMock.Base,
      contracts: contractsMock,
      nobleForwardingChannel: 'channel-0',
      ...(trackCctpBurn ? { features: { trackCctpBurn } } : {}),
    } as unknown as EVMContext;

    const remoteAddress = '0x1234567890AbcdEF1234567890aBcdef12345678';
    const src = {
      namespace: 'eip155',
      chainName: 'Base',
      remoteAddress,
      chainId: 'eip155:8453',
      ...(useRouter
        ? { routerFactory: contractsMock.Base.remoteAccountFactory }
        : {}),
    } as const;
    const dest = {
      namespace: 'eip155',
      chainName: 'Optimism',
      remoteAddress,
      chainId: 'eip155:10',
    } as const;

    await t.throwsAsync(
      () =>
        CCTPv2.apply(ctx, make(USDC, 1_000_000n), src as any, dest as any, {
          progressTracker: makeProgressTracker(),
        }),
      { message: 'fee send failed' },
    );
    await eventLoopIteration();

    const cctpTxs = storage.getDeserialized(
      'published.ymax0.pendingTxs.tx0',
    ) as any[];
    const gmpTx = (
      storage.getDeserialized('published.ymax0.pendingTxs.tx1') as any[]
    ).at(-1);
    t.is(cctpTxs[0].type, 'CCTP_TO_EVM');
    t.is(gmpTx.type, useRouter ? 'ROUTED_GMP' : 'GMP');
    t.is(gmpTx.status, 'failed');

    const last = cctpTxs.at(-1);
    if (trackCctpBurn) {
      t.is(last.burnTxId, 'tx1', 'links the burn GMP tx');
      t.is(last.status, 'failed', 'CCTP tx failed with its burn');
      t.regex(last.rejectionReason, /burn failed: .*fee send failed/);
    } else {
      t.false('burnTxId' in last, 'no link without trackCctpBurn');
      t.is(last.status, 'pending', 'pre-feature behavior preserved');
      t.is(cctpTxs.length, 1, 'no extra writes without trackCctpBurn');
    }
  },
});

test(expectUnhandled(1, cctpV2BurnFailureTest), true, false);
test(cctpV2BurnFailureTest, true, true);
test(expectUnhandled(1, cctpV2BurnFailureTest), false, false);
test(cctpV2BurnFailureTest, false, true);

const sendGMPContractCallTest = test.macro({
  title: (providedTitle = '', useRouter: boolean) =>
    `sendGMPContractCall unsubscribes resolver on send failure (${providedTitle || (useRouter ? 'routed' : 'legacy')})`,
  async exec(t, useRouter: boolean) {
    const { resolverClient, storage, makeProgressTracker } = mocks({});
    const lcaAddress = harden({ chainId: 'agoric-3', value: 'agoric1test' });
    const ctx = {
      feeAccount: {
        getAddress: () => lcaAddress,
        send: async () => {
          throw Error('fee send failed');
        },
      },
      lca: { getAddress: () => lcaAddress, transfer: async () => {} },
      gmpFee: { denom: 'uaxl', value: 100n },
      gmpChain: {
        getChainInfo: async () => ({ chainId: 'axelar-testnet-lisbon-3' }),
      },
      gmpAddresses,
      resolverClient,
      axelarIds: axelarIdsMock,
      addresses: contractsMock.Avalanche,
      nobleForwardingChannel: 'channel-0',
    } as unknown as EVMContext;

    const gmpAcct = {
      namespace: 'eip155',
      chainName: 'Avalanche',
      remoteAddress: '0x1234567890AbcdEF1234567890aBcdef12345678',
      chainId: 'eip155:43114',
      ...(useRouter
        ? { routerFactory: contractsMock.Avalanche.remoteAccountFactory }
        : {}),
    } as const;

    const calls = [
      {
        target: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2' as const,
        functionSignature: 'supply(address,uint256,address,uint16)',
        args: [
          '0xCaC7Ffa82c0f43EBB0FC11FCd32123EcA46626cf',
          1_000_000n,
          '0x1234567890AbcdEF1234567890aBcdef12345678',
          0,
        ],
      },
    ];

    const send = useRouter ? sendRoutedGMPContractCall : sendGMPContractCall;

    await t.throwsAsync(
      () =>
        send(ctx, gmpAcct, calls, {
          progressTracker: makeProgressTracker(),
        }),
      { message: 'fee send failed' },
    );

    await eventLoopIteration();
    const values = storage.getDeserialized('published.ymax0.pendingTxs.tx0');
    const last = values.at(-1) as any;
    t.is(last.status, 'failed', 'transaction settled as failed');
    t.truthy(last.rejectionReason, 'includes rejection reason');
  },
});

test(expectUnhandled(1, sendGMPContractCallTest), false);
test(sendGMPContractCallTest, true);

const sendPermit2GMPTest = test.macro({
  title: (providedTitle = '', useRouter: boolean) =>
    `sendPermit2GMP unsubscribes resolver on send failure (${providedTitle || (useRouter ? 'routed' : 'legacy')})`,
  async exec(t, useRouter: boolean) {
    const { resolverClient, storage, makeProgressTracker } = mocks({});
    const lcaAddress = harden({ chainId: 'agoric-3', value: 'agoric1test' });
    const ctx = {
      feeAccount: {
        getAddress: () => lcaAddress,
        send: async () => {
          throw Error('fee send failed');
        },
      },
      lca: { getAddress: () => lcaAddress, transfer: async () => {} },
      gmpFee: { denom: 'uaxl', value: 100n },
      gmpChain: {
        getChainInfo: async () => ({ chainId: 'axelar-testnet-lisbon-3' }),
      },
      gmpAddresses,
      resolverClient,
      axelarIds: axelarIdsMock,
      addresses: contractsMock.Avalanche,
      nobleForwardingChannel: 'channel-0',
    } as unknown as EVMContext;

    const gmpAcct = {
      namespace: 'eip155',
      chainName: 'Avalanche',
      remoteAddress: '0x1234567890AbcdEF1234567890aBcdef12345678',
      chainId: 'eip155:43114',
      ...(useRouter
        ? { routerFactory: contractsMock.Avalanche.remoteAccountFactory }
        : {}),
    } as const;

    const permit2Payload = {
      permit: {
        permitted: {
          token: contractsMock.Avalanche.usdc,
          amount: 1_000_000_000n,
        },
        nonce: 7115368379195441n,
        deadline: 1357923600n,
      },
      owner: '0x1111111111111111111111111111111111111111' as `0x${string}`,
      witness:
        '0x0000000000000000000000000000000000000000000000000000000000000000' as `0x${string}`,
      witnessTypeString: 'OpenPortfolioWitness',
      signature: '0x1234' as `0x${string}`,
    };

    const send = useRouter ? sendPermit2RoutedGMP : sendPermit2GMP;

    await t.throwsAsync(
      () =>
        send(ctx, gmpAcct, permit2Payload, 1_000_000n, {
          progressTracker: makeProgressTracker(),
        }),
      { message: 'fee send failed' },
    );

    await eventLoopIteration();
    const values = storage.getDeserialized('published.ymax0.pendingTxs.tx0');
    const last = values.at(-1) as any;
    t.is(last.status, 'failed', 'transaction settled as failed');
    t.truthy(last.rejectionReason, 'includes rejection reason');
  },
});
test(expectUnhandled(1, sendPermit2GMPTest), false);
test(sendPermit2GMPTest, true);

test('protocolUSDN.supply executes swap+lock on Noble ICA', async t => {
  const calls: unknown[][] = [];
  const ica = {
    getAddress: () =>
      harden({
        value: 'noble1test',
        chainId: 'noble-1',
        encoding: 'bech32',
      }),
    executeEncodedTx: async (...args: unknown[]) => {
      calls.push(args);
      return undefined;
    },
  };

  await protocolUSDN.supply(
    { usdnOut: 9_900_000n, vault: 1 },
    make(USDC, 10_000_000n),
    { ica } as any,
    { timeoutHeight: 123n } as any,
  );

  t.is(calls.length, 1);
  const [protoMessages, options] = calls[0];
  t.is((protoMessages as unknown[]).length, 2);
  t.deepEqual(options, { timeoutHeight: 123n });
});

test('agoricToNoble.apply transfers USDC denom to Noble ICA', async t => {
  const calls: unknown[][] = [];
  const src = {
    lca: {
      transfer: async (...args: unknown[]) => {
        calls.push(args);
      },
    },
  };
  const destAddress = harden({
    value: 'noble1dest',
    chainId: 'noble-1',
    encoding: 'bech32',
  });

  await agoricToNoble.apply(
    { usdc: { denom: 'ibc/USDC' as any } },
    make(USDC, 7_000_000n),
    src as any,
    { ica: { getAddress: () => destAddress } } as any,
    { timeoutRelativeSeconds: 30 } as any,
  );

  t.deepEqual(calls, [
    [
      destAddress,
      { value: 7_000_000n, denom: 'ibc/USDC' },
      { timeoutRelativeSeconds: 30 },
    ],
  ]);
});

test('nobleToAgoric.apply transfers uusdc from Noble ICA', async t => {
  const calls: unknown[][] = [];
  const destAddress = harden({
    value: 'agoric1dest',
    chainId: 'agoric-3',
    encoding: 'bech32',
  });

  await nobleToAgoric.apply(
    {} as any,
    make(USDC, 8_000_000n),
    {
      ica: {
        transfer: async (...args: unknown[]) => {
          calls.push(args);
        },
      },
    } as any,
    { lca: { getAddress: () => destAddress } } as any,
    { timeoutRelativeSeconds: 60 } as any,
  );

  t.deepEqual(calls, [
    [
      destAddress,
      { value: 8_000_000n, denom: 'uusdc' },
      { timeoutRelativeSeconds: 60 },
    ],
  ]);
});

test('wayFromSrcToDest handles claimRewards for a Compound position', t => {
  const amount = AmountMath.make(USDC, 0n);
  const feeCall = AmountMath.make(BLD, 100n);
  const claimRewards = { protocol: 'compound', index: 0 } as const;
  const actual = wayFromSrcToDest({
    src: 'Compound_Arbitrum',
    dest: '@Arbitrum',
    amount,
    fee: feeCall,
    claimRewards,
  });
  t.deepEqual(actual, {
    claimRewards,
    how: 'Compound',
    poolKey: 'Compound_Arbitrum',
    dest: 'Arbitrum',
  });
});

test('wayFromSrcToDest with different dest and poolKey should fail', t => {
  const amount = AmountMath.make(USDC, 0n);
  const feeCall = AmountMath.make(BLD, 100n);
  t.throws(() =>
    wayFromSrcToDest({
      src: 'ERC4626_morphoGauntletUsdcRwa_Ethereum',
      dest: '@Arbitrum',
      amount,
      fee: feeCall,
    }),
  );
});

test('claim Merkl rewards for a chain account', async t => {
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, txResolver } = mocks(
    {},
    { Deposit: AmountMath.make(USDC, 1_000_000n) },
  );

  const kit = await ctx.makePortfolioKit();
  const emptyAmount = AmountMath.make(USDC, 0n);

  const claim = harden({
    kind: 'claimRewards',
    protocol: 'merkl',
    account: '@Ethereum',
    distributor: contractsMock.Ethereum.merkleDistributor!,
    tokenId: '0x0000000000000000000000000000000000000002',
    cumulativeAmount: 3_000_000n,
    expectedAmount: 2_000_000n,
    proofs: [
      '0x1111111111111111111111111111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222222222222222222222222222',
    ],
  } as const);

  await Promise.all([
    executeBoundPlan(
      orch,
      ctx,
      offer.seat,
      {
        flow: [
          {
            src: '@Ethereum',
            dest: '@Ethereum',
            amount: emptyAmount,
            fee: feeCall,
            claimRewards: { protocol: 'merkl', index: 0 },
          },
        ],
      },
      { 0: claim },
      kit,
    ),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  const claimMemo = log
    .filter((e: any) => e._method === 'transfer' && e.opts?.memo)
    .map((e: any) => {
      try {
        return decodeMultiCalls(e.opts.memo);
      } catch {
        return undefined;
      }
    })
    .find(
      decoded =>
        decoded?.calls.length === 1 &&
        decoded.calls[0].target.toLowerCase() ===
          claim.distributor.toLowerCase(),
    );
  assert(claimMemo, 'found Merkl claim call');
  const call = decodeFunctionData({
    abi: merkleDistributorABI,
    data: claimMemo.calls[0].data,
  });
  t.is(call.functionName, 'claim');
  const [users, tokens, amounts, proofs] = call.args as unknown as [
    string[],
    string[],
    bigint[],
    string[][],
  ];
  // The claim is for the account's own address; the decoder returns EIP-55
  // checksummed addresses, so compare case-insensitively.
  const { remoteAddress } = kit.reader.getGMPInfo('Ethereum');
  t.deepEqual(
    users.map(u => u.toLowerCase()),
    [remoteAddress.toLowerCase()],
  );
  t.deepEqual(tokens, [claim.tokenId]);
  t.deepEqual(amounts, [claim.cumulativeAmount], 'cumulative, not expected');
  t.deepEqual(proofs, [claim.proofs]);
});

test('claim rewards from Compound position', async t => {
  const amount = AmountMath.make(USDC, 1_000_000n);
  const feeCall = AmountMath.make(BLD, 100n);
  const { orch, tapPK, ctx, offer, txResolver } = mocks(
    {},
    { Deposit: amount },
  );

  const kit = await ctx.makePortfolioKit();
  const emptyAmount = AmountMath.make(USDC, 0n);

  await Promise.all([
    executeBoundPlan(
      orch,
      ctx,
      offer.seat,
      {
        flow: [
          {
            dest: '@Arbitrum',
            src: 'Compound_Arbitrum',
            amount: emptyAmount,
            fee: feeCall,
            claimRewards: { protocol: 'compound', index: 0 },
          },
        ],
      },
      {
        0: {
          kind: 'claimRewards',
          protocol: 'compound',
          src: 'Compound_Arbitrum',
          account: '@Arbitrum',
          controller: contractsMock.Arbitrum.compoundRewardsController,
          comet: contractsMock.Arbitrum.compound,
          tokenId: REWARD_TOKEN,
          expectedAmount: 1n,
        },
      },
      kit,
    ),
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  const { log } = offer;
  t.log(log.map(msg => msg._method).join(', '));
  t.like(log, [
    { _method: 'monitorTransfers' },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    { _method: 'send' },
    { _method: 'transfer', address: { chainId: 'axelar-dojo-1' } },
    { _method: 'exit', _cap: 'seat' },
  ]);

  const rawMemo = log[4].opts!.memo;
  const decoded = decodeFunctionCall(rawMemo, ['claim(address,address,bool)']);
  t.is(decoded.calls.length, 1);
  const [call] = decoded.calls;
  t.is(call.functionName, 'claim');
  const { remoteAddress } = kit.reader.getGMPInfo('Arbitrum');
  const [comet, to, shouldAccrue] = call.args as [string, string, boolean];
  t.is(comet.toLowerCase(), contractsMock.Arbitrum.compound.toLowerCase());
  t.is(to.toLowerCase(), remoteAddress.toLowerCase());
  t.is(shouldAccrue, true);
});

test('provideNobleAccount reserves once under concurrency', async t => {
  const { orch, ctx, offer, cosmosId } = mocks();
  const { log } = offer;
  const kit = await ctx.makePortfolioKit();
  await provideCosmosAccount(orch, 'agoric', kit, silent);
  const nobleId = await cosmosId('noble');

  // Two concurrent callers within one portfolio.
  const [first, second] = await Promise.all([
    provideNobleAccount(orch, ctx, kit, silent),
    provideNobleAccount(orch, ctx, kit, silent),
  ]);

  t.is(first.chainName, 'noble');
  t.is(
    first.ica.getAddress().value,
    second.ica.getAddress().value,
    'both callers must observe the same Noble ICA',
  );

  const nobleTransfers = log.filter(
    (e: any) => e._method === 'transfer' && e.address?.chainId === nobleId,
  );
  t.is(
    nobleTransfers.length,
    1,
    'two callers must not attempt multiple NFA registrations',
  );
});

test('provideNobleAccount registers the ICA and NFA before resolving', async t => {
  const { orch, ctx, offer, cosmosId } = mocks();
  const { log } = offer;
  const kit = await ctx.makePortfolioKit();
  await provideCosmosAccount(orch, 'agoric', kit, silent);
  const nobleId = await cosmosId('noble');

  t.false(
    'noble' in kit.reader.accountIdByChain(),
    'there must be no Noble account before provisioning',
  );

  const info = await provideNobleAccount(orch, ctx, kit, silent);
  t.is(info.chainName, 'noble');

  // The NFA registration transfer was sent as part of the same operation.
  const nfaTransfer = log.find(
    (e: any) => e._method === 'transfer' && e.address?.chainId === nobleId,
  );
  t.truthy(nfaTransfer, 'NFA registration transfer must be sent');
  const memo = JSON.parse((nfaTransfer as any).opts.memo);
  t.truthy(memo.noble.forwarding, 'transfer must carry the forwarding memo');

  // The reservation resolved only after both the ICA and the NFA were in place.
  t.true(
    'noble' in kit.reader.accountIdByChain(),
    'Noble account must be resolved after ICA + NFA',
  );
});

test('provideNobleAccount releases on makeAccount failure and a retry re-attempts', async t => {
  const chainToErr = new Map([['noble', Error('timeout creating ICA')]]);
  const { orch, ctx } = mocks({ makeAccount: chainToErr });
  const kit = await ctx.makePortfolioKit();
  await provideCosmosAccount(orch, 'agoric', kit, silent);

  await t.throwsAsync(() => provideNobleAccount(orch, ctx, kit, silent), {
    message: /timeout creating ICA/,
  });
  t.false(
    'noble' in kit.reader.accountIdByChain(),
    'reservation must be released after the failure',
  );

  // The injected error fires once; the retry re-attempts the whole sequence.
  const info = await provideNobleAccount(orch, ctx, kit, silent);
  t.is(info.chainName, 'noble');
  t.true(
    'noble' in kit.reader.accountIdByChain(),
    'retry must provision the Noble account',
  );
});

test('provideNobleAccount releases on NFA registration failure and a retry re-attempts', async t => {
  // A transfer error whose message does not name the destination chain fails
  // the NFA registration transfer (see flow-test-kit `transfer` mock).
  const { orch, ctx, offer, cosmosId } = mocks({
    transfer: Error('IBC is on the fritz'),
  });
  const kit = await ctx.makePortfolioKit();
  await provideCosmosAccount(orch, 'agoric', kit, silent);

  await t.throwsAsync(() => provideNobleAccount(orch, ctx, kit, silent));
  const nobleId = await cosmosId('noble');
  const firstRegistration = offer.log.find(
    (event: any) =>
      event._method === 'transfer' && event.address?.chainId === nobleId,
  );
  t.truthy(firstRegistration, 'the first ICA registration must be attempted');
  t.false(
    'noble' in kit.reader.accountIdByChain(),
    'reservation must be released after the registration failure',
  );

  const info = await provideNobleAccount(orch, ctx, kit, silent);
  t.is(info.chainName, 'noble');
  t.true(
    'noble' in kit.reader.accountIdByChain(),
    'retry must provision the Noble account',
  );
  t.is(
    info.ica.getAddress().value,
    (firstRegistration as any).address.value,
    'retry must register the existing ICA instead of leaking it and creating another',
  );
});

test('pure EVM deposit does not provision an unused Noble account', async t => {
  const permitDetails = makePermitDetails();
  const amount = make(USDC, permitDetails.amount);
  const targetAllocation = { Aave_Arbitrum: 10_000n };
  const { orch, ctx, offer, storage, txResolver } = mocks();
  const { seat } = offer;
  // EVM-opened portfolios have a sourceAccountId (cf. openPortfolioFromEVM)
  const kit = await ctx.makePortfolioKit({
    sourceAccountId: 'eip155:42161:0x1111111111111111111111111111111111111111',
  });
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus } = makeStorageTools(storage);

  const webUiDone = openPortfolio(
    orch,
    ctx,
    seat,
    { targetAllocation },
    kit,
    { features: { useProgressTracker: true } },
    { fromChain: 'Arbitrum', permitDetails, amount },
  );

  const plannerP = (async () => {
    const status = await getPortfolioStatus(portfolioId);
    const {
      flowsRunning = {},
      accountStateByChain = {},
      nobleForwardingAddress,
    } = status;
    const [[flowId, detail]] = Object.entries(flowsRunning);
    if (detail.type !== 'deposit') throw t.fail(detail.type);

    // The open path creates only the Agoric LCA; Noble is not provisioned
    // until the deposit flow's step needs it.
    t.true(
      'agoric' in kit.reader.accountIdByChain(),
      'Agoric LCA must be present',
    );
    t.false(
      'noble' in kit.reader.accountIdByChain(),
      'Noble account must not be present immediately after open',
    );
    t.is(
      accountStateByChain.noble,
      undefined,
      'accountStateByChain.noble must be absent immediately after open',
    );
    t.is(
      nobleForwardingAddress,
      undefined,
      'unregistered Noble forwarding address must not be published',
    );

    const fromChain = detail.fromChain as AxelarChain;
    const steps: MovementDesc[] = [
      {
        src: `+${fromChain}`,
        dest: `@${fromChain}`,
        amount,
        fee: make(BLD, 100n),
      },
    ];
    kit.planner.resolveFlowPlan(Number(flowId.replace('flow', '')), steps);
    await txResolver.drainPending();
  })();

  await Promise.all([webUiDone, plannerP, offer.factoryPK.promise]);
  await eventLoopIteration();

  // A Permit2 deposit directly into the same EVM chain has no Noble leg.
  t.false(
    'noble' in kit.reader.accountIdByChain(),
    'a +Arbitrum to @Arbitrum flow must not create a Noble account',
  );
});

test('openPortfolio replay path keeps eager Noble provisioning for EVM', async t => {
  const permitDetails = makePermitDetails();
  const amount = make(USDC, permitDetails.amount);
  const { orch, ctx, offer } = mocks();
  const kit = await ctx.makePortfolioKit();
  const reserveCalls: string[] = [];
  const manager = {
    reserveAccount: (chainName: any) => {
      reserveCalls.push(chainName);
      return kit.manager.reserveAccount(chainName);
    },
    resolveAccount: (info: any) => kit.manager.resolveAccount(info),
    releaseAccount: (chainName: any, reason: any) =>
      kit.manager.releaseAccount(chainName, reason),
  } as any;
  const observedKit = {
    ...Object.fromEntries(
      Reflect.ownKeys(kit).map(property => [property, kit[property]]),
    ),
    manager,
  } as typeof kit;

  await rawOpenPortfolio(orch, ctx, offer.seat, {}, observedKit, undefined, {
    fromChain: 'Arbitrum',
    permitDetails,
    amount,
  });

  t.true(
    'noble' in kit.reader.accountIdByChain(),
    'config-less legacy invocation must preserve eager Noble provisioning',
  );
  t.deepEqual(
    reserveCalls,
    ['agoric', 'noble'],
    'legacy replay must preserve the original host-call sequence',
  );
});

test('openPortfolio from EVM: Noble registration failure fails the flow, not the open', async t => {
  const permitDetails = makePermitDetails();
  const amount = make(USDC, permitDetails.amount);
  const targetAllocation = { Aave_Arbitrum: 10_000n };
  // Fail the Noble Forwarding Account registration transfer (destination chain
  // 'noble') while leaving the Axelar GMP transfers ('axelar') healthy. The
  // flow-test-kit `transfer` mock throws when the injected error's message does
  // not name the transfer's destination chain.
  const { orch, ctx, offer, storage, txResolver } = mocks({
    transfer: Error('forwarding registration refused; axelar relay healthy'),
  });
  const { seat } = offer;
  // EVM-opened portfolios have a sourceAccountId (cf. openPortfolioFromEVM)
  const kit = await ctx.makePortfolioKit({
    sourceAccountId: 'eip155:42161:0x1111111111111111111111111111111111111111',
  });
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus, getFlowStatus } = makeStorageTools(storage);

  const webUiDone = openPortfolio(
    orch,
    ctx,
    seat,
    { targetAllocation },
    kit,
    { features: { useProgressTracker: true } },
    { fromChain: 'Arbitrum', permitDetails, amount },
  );

  let flowNum: number | undefined;
  const plannerP = (async () => {
    const { flowsRunning = {} } = await getPortfolioStatus(portfolioId);
    const [[flowId, detail]] = Object.entries(flowsRunning);
    if (detail.type !== 'deposit') throw t.fail(detail.type);
    flowNum = Number(flowId.replace('flow', ''));
    const fromChain = detail.fromChain as AxelarChain;
    const steps: MovementDesc[] = [
      {
        src: `+${fromChain}`,
        dest: `@${fromChain}`,
        amount,
        fee: make(BLD, 100n),
      },
      { src: `@${fromChain}`, dest: '@agoric', amount },
      { src: '@agoric', dest: '@noble', amount },
    ];
    kit.planner.resolveFlowPlan(flowNum, steps);
    await txResolver.drainPending();
  })();

  await Promise.all([webUiDone, plannerP, offer.factoryPK.promise]);
  await eventLoopIteration();

  // The portfolio itself stays open: the Agoric LCA is provisioned and the
  // continuing invitation is available.
  const actual = await webUiDone;
  t.is(passStyleOf(actual.invitationMakers), 'remotable');
  t.true(
    'agoric' in kit.reader.accountIdByChain(),
    'Agoric LCA must be present',
  );
  t.false(
    'noble' in kit.reader.accountIdByChain(),
    'Noble reservation must be released after registration failure',
  );

  // The failure surfaces as an ordinary flow failure (the deposit flow reaches
  // state: 'fail'), rather than as a failure of the open handler itself, which
  // still returns its continuing invitation above.
  if (flowNum === undefined) throw new Error('flow number not captured');
  const fs = await getFlowStatus(portfolioId, flowNum);
  t.is(fs?.state, 'fail', 'deposit flow must reach state: fail');
});

test('EVM-to-Agoric CCTP provisions the Noble forwarding account', async t => {
  const amount = make(USDC, 2_000_000n);
  const fee = make(BLD, 100n);
  const { orch, ctx, offer, storage, tapPK, txResolver, cosmosId } = mocks();
  const kit = await ctx.makePortfolioKit();
  const portfolioId = kit.reader.getPortfolioId();
  const { getPortfolioStatus } = makeStorageTools(storage);

  const flowP = executeSteps(
    orch,
    ctx,
    offer.seat,
    {
      flow: [{ src: '@Arbitrum', dest: '@agoric', amount, fee }],
    },
    kit,
  );

  await Promise.all([
    flowP,
    Promise.all([tapPK.promise, offer.factoryPK.promise]).then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  t.true(
    'noble' in kit.reader.accountIdByChain(),
    'the CCTP mint recipient must be registered before the EVM burn',
  );
  const [nobleId, axelarId] = await Promise.all([
    cosmosId('noble'),
    cosmosId('axelar'),
  ]);
  const registrationIndex = offer.log.findIndex(
    (event: any) =>
      event._method === 'transfer' && event.address?.chainId === nobleId,
  );
  const burnIndex = offer.log.findLastIndex(
    (event: any) =>
      event._method === 'transfer' && event.address?.chainId === axelarId,
  );
  t.true(registrationIndex >= 0, 'NFA registration transfer must be sent');
  t.true(registrationIndex < burnIndex, 'NFA registration must precede burn');

  const { nobleForwardingAddress } = await getPortfolioStatus(portfolioId);
  t.truthy(
    nobleForwardingAddress,
    'nobleForwardingAddress must appear in vstorage after NFA registration',
  );
});

test('EVM-to-EVM CCTP does not provision a Noble forwarding account', async t => {
  const amount = make(USDC, 2_000_000n);
  const fee = make(BLD, 100n);
  const { orch, ctx, offer, tapPK, txResolver, cosmosId } = mocks();
  const kit = await ctx.makePortfolioKit();

  const flowP = executeSteps(
    orch,
    ctx,
    offer.seat,
    {
      flow: [
        {
          src: '@Base',
          dest: '@Optimism',
          amount,
          fee,
          detail: { cctpVersion: 2n },
        },
      ],
    },
    kit,
  );

  await Promise.all([
    flowP,
    tapPK.promise.then(async () => {
      await txResolver.drainPending();
    }),
  ]);

  t.false(
    'noble' in kit.reader.accountIdByChain(),
    'direct EVM-to-EVM CCTP must not create a Noble account',
  );
  const nobleId = await cosmosId('noble');
  const registration = offer.log.find(
    (event: any) =>
      event._method === 'transfer' && event.address?.chainId === nobleId,
  );
  t.falsy(registration, 'direct EVM-to-EVM CCTP must not register an NFA');
});

test('A withdrawal cannot use another position’s observed shares', async t => {
  const { orch, ctx, offer } = mocks();
  const kit = await ctx.makePortfolioKit();
  const { step1 } = makeShareWithdrawalCase({ minimumProceeds: 1n });
  const boundSteps: NonNullable<ResolvedFlowPlan['boundSteps']> = {
    0: {
      kind: 'redeemShares',
      src: vaults.u2.id,
      vaultAddress: vaults.u2.address,
      shares: 50n,
      minimumProceeds: 1n,
    },
  };
  const started = kit.manager.startFlow({ type: 'rebalance' });
  kit.manager.resolveExecutionPlan(
    started.flowId,
    harden({ plan: { flow: [step1] }, boundSteps }),
  );
  await t.throwsAsync(
    executePlan(
      orch,
      ctx,
      offer.seat,
      {},
      kit,
      undefined,
      started,
      DEFAULT_FLOW_CONFIG,
    ),
    { message: /share withdrawal evidence does not match movement/ },
  );
  t.false(
    offer.log.some(
      ({ _method }) => _method === 'send' || _method === 'transfer',
    ),
  );
});

test('A zero proceeds minimum requires authenticated share instructions', async t => {
  const { orch, ctx, offer } = mocks();
  const kit = await ctx.makePortfolioKit();
  const { step1, boundSteps } = makeShareWithdrawalCase({
    minimumProceeds: 0n,
  });
  const submittedStep = {
    ...step1,
    boundSteps,
  };
  await t.throwsAsync(
    executePlan(orch, ctx, offer.seat, { flow: [submittedStep] }, kit, {
      type: 'rebalance',
    }),
    { message: /withdraw options require a bound step/ },
  );
  t.false(
    offer.log.some(
      ({ _method }) => _method === 'send' || _method === 'transfer',
    ),
  );
});

test('Vault changes invalidate a pending share withdrawal before any transfer', async t => {
  const { orch, ctx, offer } = mocks();
  const kit = await ctx.makePortfolioKit();
  const { step1, boundSteps } = makeShareWithdrawalCase({
    minimumProceeds: 0n,
  });
  const changedContext = {
    ...ctx,
    contracts: {
      ...ctx.contracts,
      Ethereum: {
        ...ctx.contracts.Ethereum,
        [vaults.rwa.id]: vaults.replacement.address,
      },
    },
  };
  const started = kit.manager.startFlow({ type: 'rebalance' });
  kit.manager.resolveExecutionPlan(
    started.flowId,
    harden({ plan: { flow: [step1] }, boundSteps }),
  );
  await t.throwsAsync(
    executePlan(
      orch,
      changedContext,
      offer.seat,
      {},
      kit,
      undefined,
      started,
      DEFAULT_FLOW_CONFIG,
    ),
    { message: /share withdrawal vault no longer matches configuration/ },
  );
  t.false(
    offer.log.some(
      ({ _method }) => _method === 'send' || _method === 'transfer',
    ),
  );
});

test('An observed empty position exits without a redemption transaction', async t => {
  const { executeExit, redemptionQuantities } = await makeFullExitCase();
  await executeExit({
    observedShares: 0n,
    minimumProceeds: 0n,
  });
  t.deepEqual(redemptionQuantities(), []);
});

test('A failed full exit can be retried with refreshed share evidence', async t => {
  const {
    kit,
    txResolver,
    resolverService,
    storage,
    executeExit,
    redemptionQuantities,
  } = await makeFullExitCase();
  const failed = t.throwsAsync(executeExit({ observedShares: 50n }), {
    message: /Transaction failed/,
  });
  // Delivery succeeds; the remote redemption itself fails.
  for (;;) {
    const pending = await txResolver.findPending();
    if (!pending.length) break;
    for (const txId of pending) {
      resolverService.settleTransaction({
        txId,
        status:
          txResolver.getPublished(txId)?.type === 'GMP' ? 'failed' : 'success',
      });
    }
  }
  await failed;
  const { getPortfolioStatus, getFlowStatus } = makeStorageTools(storage);
  const portfolioId = kit.reader.getPortfolioId();
  t.is((await getFlowStatus(portfolioId, 1))?.state, 'fail');
  t.deepEqual((await getPortfolioStatus(portfolioId)).flowsRunning, {});

  t.deepEqual(redemptionQuantities(), [50n], 'no automatic partial retry');
  t.deepEqual(await txResolver.findPending(), []);

  const retry = executeExit({ observedShares: 30n });
  await txResolver.drainPending();
  t.is(await retry, 'flow2');
  t.is((await getFlowStatus(portfolioId, 2))?.state, 'done');
  t.deepEqual((await getPortfolioStatus(portfolioId)).flowsRunning, {});
  t.deepEqual(redemptionQuantities(), [50n, 30n]);
  t.deepEqual(await txResolver.findPending(), []);
});

test('A positive redemption minimum is checked in the remote account batch', async t => {
  const { executeExit, txResolver, log } = await makeFullExitCase();
  const done = executeExit({ observedShares: 50n, minimumProceeds: 25n });
  await txResolver.drainPending();
  await done;

  const memo = log.findLast(
    ({ _method, opts }) =>
      _method === 'transfer' && typeof opts?.memo === 'string',
  )?.opts?.memo;
  t.truthy(memo);
  const { calls } = decodeMultiCalls(memo!);
  t.is(calls.length, 2);
  t.is(calls[0].target.toLowerCase(), vaults.rwa.address.toLowerCase());
  const approval = decodeFunctionData({ abi: erc20ABI, data: calls[0].data });
  t.is(approval.functionName, 'approve');
  t.deepEqual(approval.args, [
    contractsMock.Ethereum.morphoGeneralAdapter1,
    50n,
  ]);

  t.is(
    calls[1].target.toLowerCase(),
    contractsMock.Ethereum.morphoBundler3.toLowerCase(),
  );
  t.true(calls[1].data.startsWith('0x374f435d'));
  const multicall = decodeFunctionData({
    abi: bundler3ABI,
    data: calls[1].data,
  });
  t.is(multicall.functionName, 'multicall');
  const [bundle] = multicall.args;
  t.is(bundle.length, 1);
  const [call] = bundle;
  t.is(
    call.to.toLowerCase(),
    contractsMock.Ethereum.morphoGeneralAdapter1.toLowerCase(),
  );
  t.is(call.value, 0n);
  t.false(call.skipRevert);
  t.is(call.callbackHash, `0x${'0'.repeat(64)}`);
  t.true(call.data.startsWith('0xa7f6e606'));
  const redeem = decodeFunctionData({
    abi: generalAdapter1ABI,
    data: call.data,
  });
  t.deepEqual(redeem.args?.slice(0, 3), [
    vaults.rwa.address,
    50n,
    5n * 10n ** 26n,
  ]);
  t.is(redeem.args?.[3], redeem.args?.[4]);
});

const principalFullExits = {
  Aave_Ethereum: {
    token: contractsMock.Ethereum.aaveUSDC,
    protocolAddress: contractsMock.Ethereum.aavePool,
    abi: aavePoolABI,
    getArgs: owner => [
      getAddress(contractsMock.Ethereum.usdc),
      2n ** 256n - 1n,
      owner,
    ],
  },
  Compound_Ethereum: {
    token: contractsMock.Ethereum.compound,
    protocolAddress: contractsMock.Ethereum.compound,
    abi: compoundABI,
    getArgs: _owner => [
      getAddress(contractsMock.Ethereum.usdc),
      2n ** 256n - 1n,
    ],
  },
};
for (const [src, expectations] of typedEntries(principalFullExits)) {
  test(`${src} guarded full withdrawal batches balance check before max`, async t => {
    const { executeExit, txResolver, log, remoteAddress } =
      await makeFullExitCase(src);
    const done = executeExit({ observedShares: 100n, minimumProceeds: 99n });
    await txResolver.drainPending();
    await done;
    const memo = log.findLast(
      ({ _method, opts }) =>
        _method === 'transfer' && typeof opts?.memo === 'string',
    )?.opts?.memo;
    t.truthy(memo);
    const { calls } = decodeMultiCalls(memo!);
    t.is(calls.length, 2);
    t.is(
      calls[0].target.toLowerCase(),
      contractsMock.Ethereum.universalRouter.toLowerCase(),
    );
    const check = decodeFunctionData({
      abi: universalRouterABI,
      data: calls[0].data,
    });
    t.is(check.functionName, 'execute');
    const [commands, inputs] = check.args;
    t.is(commands, '0x0e', 'BALANCE_CHECK_ERC20');
    const [owner, token, minimum] = decodeAbiParameters(
      balanceCheckErc20Schema.inputs,
      inputs[0],
    );
    t.is(
      owner,
      getAddress(remoteAddress),
      'balance check reads the portfolio account',
    );
    t.is(token.toLowerCase(), expectations.token.toLowerCase());
    t.is(minimum, 99n);
    t.is(
      calls[1].target.toLowerCase(),
      expectations.protocolAddress.toLowerCase(),
    );
    const withdrawal = decodeFunctionData({
      abi: expectations.abi,
      data: calls[1].data,
    });
    t.is(withdrawal.functionName, 'withdraw');
    t.deepEqual(withdrawal.args, expectations.getArgs(owner));
  });

  test(`${src} empty full withdrawal completes with no transaction`, async t => {
    const { executeExit, log } = await makeFullExitCase(src);
    await executeExit({ observedShares: 0n });
    t.false(log.some(({ _method }) => _method === 'transfer'));
  });

  test(`${src} rejects mismatched bound minimum before sending`, async t => {
    const { orch, ctx, offer } = mocks();
    const kit = await ctx.makePortfolioKit();
    const move: MovementDesc = {
      src,
      dest: '@Ethereum',
      amount: make(USDC, 2n),
      fee: make(BLD, 100n),
      withdraw: { max: true },
    };
    const bound = {
      kind: 'withdrawMax' as const,
      src,
      tokenAddress: contractsMock.Ethereum.usdc,
      protocolAddress: expectations.protocolAddress,
      amount: 100n,
      minimumProceeds: 1n,
    };
    for (const change of [
      {},
      { minimumProceeds: 2n, tokenAddress: vaults.replacement.address },
    ]) {
      const started = kit.manager.startFlow({ type: 'rebalance' });
      kit.manager.resolveExecutionPlan(
        started.flowId,
        harden({
          plan: { flow: [move] },
          boundSteps: { 0: { ...bound, ...change } },
        }),
      );
      await t.throwsAsync(
        executePlan(
          orch,
          ctx,
          offer.seat,
          {},
          kit,
          undefined,
          started,
          DEFAULT_FLOW_CONFIG,
        ),
        { message: /principal withdrawal (evidence|configuration)/ },
      );
    }
    t.false(offer.log.some(({ _method }) => _method === 'transfer'));
  });
}

for (const legacyShape of ['array', 'plan'] as const) {
  // Capture the flow tracer without interleaving other tests' console output.
  test.serial(
    `legacy ${legacyShape} vow results retain exact-amount execution and trace their origin`,
    async t => {
      const { orch, ctx, offer } = mocks();
      const kit = await ctx.makePortfolioKit();
      const { promise, resolve } = makePromiseKit<any>();
      const step: MovementDesc = {
        src: 'USDN',
        dest: '@noble',
        amount: make(USDC, 10n),
      };
      const legacy = legacyShape === 'array' ? [step] : { flow: [step] };
      const { flowId } = kit.manager.startFlow({ type: 'rebalance' });
      const logs: unknown[][] = [];
      const originalConsole = console;
      globalThis.console = {
        ...originalConsole,
        info: (...args) => {
          logs.push(args);
        },
      };
      try {
        const result = rawExecutePlan(
          orch,
          ctx,
          offer.seat,
          {},
          kit,
          undefined,
          { flowId, stepsP: promise as any },
          DEFAULT_FLOW_CONFIG,
        );
        resolve(harden(legacy));
        t.is(await result, `flow${flowId}`);
      } finally {
        globalThis.console = originalConsole;
      }
      t.true(
        offer.log.some(
          ({ _method }) => _method === 'send' || _method === 'transfer',
        ),
      );
      const legacyLogs = logs.filter(
        ([, message]) => message === 'legacy plan result',
      );
      t.is(legacyLogs.length, 1);
      t.regex(
        String(legacyLogs[0]?.[0]),
        new RegExp(`portfolio[0-9]+\\.flow${flowId},`),
      );
      t.deepEqual(legacyLogs[0]?.[2], { steps: 1 });
    },
  );
}

test('new plan envelopes retain exact-amount execution with no-op withdrawal options', async t => {
  for (const withdraw of [{}, { max: false }] as const) {
    const { orch, ctx, offer } = mocks();
    const kit = await ctx.makePortfolioKit();
    const started = kit.manager.startFlow({ type: 'rebalance' });
    const result = rawExecutePlan(
      orch,
      ctx,
      offer.seat,
      {},
      kit,
      undefined,
      started,
      DEFAULT_FLOW_CONFIG,
    );
    kit.manager.resolveExecutionPlan(
      started.flowId,
      harden({
        plan: {
          flow: [
            { src: 'USDN', dest: '@noble', amount: make(USDC, 10n), withdraw },
          ],
        },
      }),
    );
    t.is(await result, `flow${started.flowId}`);
    t.true(
      offer.log.some(
        ({ _method }) => _method === 'send' || _method === 'transfer',
      ),
    );
  }
});

for (const mutation of ['index', 'protocol', 'minimum'] as const) {
  test(`invalid delayed binding (${mutation}) fails before dispatch`, async t => {
    const { ctx, offer } = mocks();
    const kit = await ctx.makePortfolioKit();
    const { step1, boundSteps } = makeShareWithdrawalCase();
    const started = kit.manager.startFlow({ type: 'rebalance' });
    const result = rawExecutePlan(
      {
        getChain: () => {
          throw Error('Permit2 setup must not start');
        },
      } as unknown as Orchestrator,
      ctx,
      offer.seat,
      {},
      kit,
      undefined,
      started,
      DEFAULT_FLOW_CONFIG,
      { evmDepositDetail: { ...makePermitDetails(), fromChain: 'Arbitrum' } },
    );
    const bound = boundSteps![0]!;
    const binding =
      mutation === 'minimum' ? { ...bound, minimumProceeds: 1n } : bound;
    kit.manager.resolveExecutionPlan(
      started.flowId,
      harden({
        plan: {
          flow: [
            mutation === 'protocol'
              ? { ...step1, src: 'ERC4626_vaultU2_Ethereum' }
              : step1,
          ],
        },
        boundSteps: { [mutation === 'index' ? 1 : 0]: binding },
      }) as any,
    );
    await t.throwsAsync(result, {
      message: /bound step index|requires a Morpho|does not match movement/,
    });
    t.false(
      offer.log.some(
        ({ _method }) => _method === 'send' || _method === 'transfer',
      ),
    );
  });
}

test('a flow awaiting a late plan executes its bound share quantity', async t => {
  const { executeExit, txResolver, redemptionQuantities } =
    await makeFullExitCase();
  const result = executeExit({ observedShares: 73n, delayed: true });
  await eventLoopIteration();
  await txResolver.drainPending();
  await result;
  t.deepEqual(redemptionQuantities(), [73n]);
});

test('reordering late plan movements cannot reuse bindings at their old indices', async t => {
  const { orch, ctx, offer } = mocks();
  const kit = await ctx.makePortfolioKit();
  const { step1, boundSteps } = makeShareWithdrawalCase();
  const second = { ...step1, withdraw: { amountOfShares: 25n } };
  const started = kit.manager.startFlow({ type: 'rebalance' });
  const result = rawExecutePlan(
    orch,
    ctx,
    offer.seat,
    {},
    kit,
    undefined,
    started,
    DEFAULT_FLOW_CONFIG,
  );
  kit.manager.resolveExecutionPlan(
    started.flowId,
    harden({
      plan: { flow: [second, step1], order: [[1, [0]]] },
      boundSteps: {
        0: boundSteps![0]!,
        1: { ...boundSteps![0]!, shares: 25n },
      },
    }) as any,
  );
  await t.throwsAsync(result, {
    message: /share withdrawal evidence does not match movement/,
  });
  t.false(
    offer.log.some(
      ({ _method }) => _method === 'send' || _method === 'transfer',
    ),
  );
});

for (const [src, field] of [
  [vaults.rwa.id, 'morphoBundler3'],
  [vaults.rwa.id, 'morphoGeneralAdapter1'],
  ['Aave_Ethereum', 'aaveUSDC'],
  ['Aave_Ethereum', 'universalRouter'],
  ['Compound_Ethereum', 'universalRouter'],
] as const) {
  test(`positive-minimum ${src} rejects missing ${field} before Permit2 setup`, async t => {
    const { ctx, offer } = mocks();
    const kit = await ctx.makePortfolioKit();
    const started = kit.manager.startFlow({ type: 'rebalance' });
    const addresses = {
      ...ctx.contracts.Ethereum,
      [field]: undefined,
    } as unknown as typeof ctx.contracts.Ethereum;
    const changed = {
      ...ctx,
      contracts: { ...ctx.contracts, Ethereum: addresses },
    };
    const result = rawExecutePlan(
      {
        getChain: () => {
          throw Error('remote setup was reached');
        },
      } as unknown as Orchestrator,
      changed,
      offer.seat,
      {},
      kit,
      undefined,
      started,
      DEFAULT_FLOW_CONFIG,
      { evmDepositDetail: { ...makePermitDetails(), fromChain: 'Arbitrum' } },
    );
    const bound =
      src === vaults.rwa.id
        ? ({
            kind: 'redeemShares',
            src,
            vaultAddress: vaults.rwa.address,
            shares: 50n,
            minimumProceeds: 1n,
          } as const)
        : ({
            kind: 'withdrawMax',
            src,
            protocolAddress:
              src === 'Aave_Ethereum'
                ? contractsMock.Ethereum.aavePool
                : contractsMock.Ethereum.compound,
            tokenAddress: contractsMock.Ethereum.usdc,
            amount: 50n,
            minimumProceeds: 1n,
          } as const);
    kit.manager.resolveExecutionPlan(
      started.flowId,
      harden({
        plan: {
          flow: [
            {
              src,
              dest: '@Ethereum',
              amount: make(USDC, 1n),
              fee: make(BLD, 100n),
              withdraw: { max: true },
            },
          ],
        },
        boundSteps: { 0: bound },
      }),
    );
    await t.throwsAsync(result, {
      message: /minimum withdrawal contracts no longer configured/,
    });
    t.false(
      offer.log.some(
        ({ _method }) => _method === 'send' || _method === 'transfer',
      ),
    );
  });
}

test('wind-down recovery payout transfers USDC to the recovery account', async t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const fee = AmountMath.make(BLD, 100n);
  const recoveryAddress = '0x5050505050505050505050505050505050505050';
  const recoveryAccountId = `eip155:42161:${recoveryAddress}` as const;

  const { orch, ctx, offer, txResolver } = mocks({}, {});
  const { log } = offer;
  // A portfolio without an EVM owner
  const kit = await ctx.makePortfolioKit();
  t.is(kit.reader.getSourceAccountId(), undefined);

  const started = kit.manager.startFlow({
    type: 'withdraw',
    amount,
    toChain: 'Arbitrum',
  });
  kit.manager.resolveExecutionPlan(
    started.flowId,
    harden({
      plan: [{ src: '@Arbitrum', dest: '-Arbitrum', amount, fee }],
      boundSteps: {
        0: { kind: 'recoveryPayout', accountId: recoveryAccountId },
      },
    }),
  );
  const flowP = executePlan(orch, ctx, offer.seat, {}, kit, undefined, started);
  await Promise.all([flowP, txResolver.settleUntil(flowP)]);

  const transfers = log
    .filter((e: any) => e._method === 'transfer' && e.opts?.memo)
    .flatMap((e: any) => {
      try {
        return decodeMultiCalls(e.opts.memo).calls;
      } catch {
        return [];
      }
    })
    .filter(
      call =>
        call.target.toLowerCase() === contractsMock.Arbitrum.usdc.toLowerCase(),
    )
    .map(({ data }) => decodeFunctionData({ abi: erc20ABI, data }));
  t.deepEqual(
    transfers.map(({ functionName, args }) => [
      functionName,
      (args[0] as string).toLowerCase(),
      args[1],
    ]),
    [['transfer', recoveryAddress, amount.value]],
  );
  t.falsy(log.find((entry: any) => entry._method === 'fail'));
});

test('a portfolio with an EVM owner never pays the recovery account', async t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const { orch, ctx, offer } = mocks({}, {});
  const kit = await ctx.makePortfolioKit({
    sourceAccountId: 'eip155:42161:0x1234567890AbcdEF1234567890aBcdef12345678',
  });
  const started = kit.manager.startFlow({
    type: 'withdraw',
    amount,
    toChain: 'Arbitrum',
  });
  const flowP = executePlan(orch, ctx, offer.seat, {}, kit, undefined, started);
  t.throws(
    () =>
      kit.manager.resolveExecutionPlan(
        started.flowId,
        harden({
          plan: [{ src: '@Arbitrum', dest: '-Arbitrum', amount }],
          boundSteps: {
            0: {
              kind: 'recoveryPayout',
              accountId:
                'eip155:42161:0x5050505050505050505050505050505050505050',
            },
          },
        }),
      ),
    { message: /EVM owner cannot pay the recovery account/ },
  );
  await t.throwsAsync(flowP, {
    message: /EVM owner cannot pay the recovery account/,
  });
});

test('a recovery payout binding fits only a same-chain payout', async t => {
  const amount = AmountMath.make(USDC, 2_000_000n);
  const accountId = 'eip155:42161:0x5050505050505050505050505050505050505050';
  for (const src of ['@noble', '@Base'] as const) {
    const { orch, ctx, offer } = mocks({}, {});
    const kit = await ctx.makePortfolioKit();
    const started = kit.manager.startFlow({
      type: 'withdraw',
      amount,
      toChain: 'Arbitrum',
    });
    kit.manager.resolveExecutionPlan(
      started.flowId,
      harden({
        plan: [{ src, dest: '-Arbitrum', amount }],
        boundSteps: { 0: { kind: 'recoveryPayout', accountId } },
      }),
    );
    await t.throwsAsync(
      executePlan(orch, ctx, offer.seat, {}, kit, undefined, started),
      {
        message:
          'recovery payout must be a positive same-chain transfer at movement 0',
      },
      src,
    );
  }
});
