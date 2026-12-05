/* eslint-disable no-plusplus */
/* eslint-disable default-case */
import test from 'ava';
import type { ExecutionContext } from 'ava';

import type { DeliverTxResponse } from '@cosmjs/stargate';

import { Fail, q } from '@endo/errors';
import { makePromiseKit } from '@endo/promise-kit';

import type {
  FlowDetail,
  PoolKey as InstrumentId,
  StatusFor,
} from '@aglocal/portfolio-contract/src/type-guards.ts';
import type { MovementDesc } from '@aglocal/portfolio-contract/src/type-guards-steps.ts';
import { createMockPendingTxData } from '@aglocal/portfolio-contract/tools/mocks.ts';
import {
  TxStatus,
  TxType,
} from '@aglocal/portfolio-contract/src/resolver/constants.js';
import {
  makeSigningSmartWalletKitFromClient,
  makeSmartWalletKitFromVstorageKit,
  makeVstorageKitFromVstorage,
  reflectWalletStore,
  boardSlottingMarshaller,
} from '@agoric/client-utils';
import type { SigningSmartWalletKit, VStorage } from '@agoric/client-utils';
import {
  defineName,
  fromTypedEntries,
  partialMap,
  typedEntries,
} from '@agoric/internal';
import type { RecordFromTuple } from '@agoric/internal';
import { compareByCodePoints } from '@agoric/internal/src/kv-store.js';
import type { StreamCell } from '@agoric/internal/src/lib-chainStorage.js';
import {
  AmountMath,
  type Brand,
  type DisplayInfo,
  type Issuer,
  type NatAmount,
} from '@agoric/ertp';
import { arrayIsLike } from '@agoric/internal/tools/ava-assertions.js';
import {
  CaipChainIds,
  type FlowStatus,
  type FundsFlowPlan,
  type SupportedChain,
} from '@agoric/portfolio-api';
import type { InvokeStoreEntryAction } from '@agoric/smart-wallet/src/smartWallet.js';
import type { AssetInfo } from '@agoric/vats/src/vat-bank.js';
import type { Marshal } from '@endo/marshal';
import { Far } from '@endo/pass-style';
import type { Passable } from '@endo/pass-style';
import {
  makePortfoliosMemory,
  makeVstorageEvent,
  pickBalance,
  processPortfolioEvents,
  startEngine,
} from '../src/engine.ts';
import type {
  Powers,
  ProcessPortfolioPowers,
  VstorageEventDetail,
} from '../src/engine.ts';
import { normalizeIsoTimestamp } from '../src/utils.ts';
import {
  createMockEnginePowers,
  makeNotImplemented,
  mockEvmCtx,
  mockGasEstimator,
} from './mocks.ts';

const EPOCH_TIMESTAMP = normalizeIsoTimestamp(new Date(0).toISOString());

// #region client-utils mocks
// XXX these helpers belong somewhere else; maybe *in* packages/client-utils?

type PassableObj = Passable & object;
type FakeVstorageKitConfig = {
  blockHeight?: bigint;
  marshaller?: Pick<Marshal<string>, 'fromCapData' | 'toCapData'>;
};

/**
 * Fake a VstorageKit with an optional initial block height and marshaller.
 * Exported powers support advancing the block height and updating vstorage
 * contents, optionally using objects rather than strings and optionally
 * auto-wrapping contents in a StreamCell.
 */
const fakeVstorageKit = (config: FakeVstorageKitConfig = {}) => {
  let { blockHeight = 100n } = config;
  const { marshaller = boardSlottingMarshaller<string>() } = config;
  const serialize = (value: PassableObj) =>
    JSON.stringify(marshaller.toCapData(value));
  const vstorageStrings = new Map<string, string | string[]>();
  const vstorageObjects = new Map<string, PassableObj | PassableObj[]>();
  const vstorageStreamCellHeights = new Map<string, bigint>();
  const getBlockHeight = () => blockHeight;
  const updateBlockHeight = (newHeight: bigint = blockHeight + 1n) => {
    newHeight > blockHeight ||
      Fail`blockHeight ${newHeight} must be greater than ${blockHeight}`;
    blockHeight = newHeight;
    return blockHeight;
  };
  // XXX Maybe StreamCell-wrapping should be default behavior, replacing `wrap`
  // with `raw`?
  type UpdateVstorage = {
    (path: string, method: 'delete'): void;
    (
      path: string,
      method: 'set' | 'append',
      data: { wrap?: boolean | bigint } & (
        | { string: string }
        | { object: PassableObj }
      ),
    ): void;
  };
  /**
   * Update vstorage data at the specified path.
   * If the method is "append" or `wrap` is not false, the resulting data will
   * be a StreamCell (using a bigint `wrap` as the height, otherwise using the
   * current block height).
   * Any inbound data will be hardened.
   * NB: Ancestor paths are not automatically created or deleted.
   */
  const updateVstorage: UpdateVstorage = (path, method, data?) => {
    if (method === 'delete' || method === 'set') {
      vstorageStrings.delete(path);
      vstorageObjects.delete(path);
      vstorageStreamCellHeights.delete(path);
    }
    if (method === 'delete') return;

    const { wrap = false } = data;
    const newHeight = typeof wrap !== 'boolean' ? wrap : blockHeight;
    const value = harden(data.string ?? data.object);
    const store = typeof value === 'string' ? vstorageStrings : vstorageObjects;

    if (method === 'set') {
      if (wrap === false) {
        store.set(path, value);
      } else {
        store.set(path, [value]);
        vstorageStreamCellHeights.set(path, newHeight);
      }
      return;
    }

    method === 'append' || Fail`Unknown method ${q(method)}`;

    const oldData = vstorageStrings.get(path) ?? vstorageObjects.get(path);
    const oldHeight = vstorageStreamCellHeights.get(path);
    if (oldData !== undefined && newHeight === oldHeight) {
      // Append to the existing StreamCell for this height.
      store.has(path) ||
        Fail`Appending must preserve string vs. object representation`;
      (oldData as Array<typeof value>).push(value);
    } else {
      oldData === undefined ||
        oldHeight !== undefined ||
        Fail`Cannot append to a non-StreamCell`;
      // Create a new StreamCell.
      store.set(path, [value]);
      vstorageStreamCellHeights.set(path, newHeight);
    }
  };

  // Some agoricNames sub-collections must be present.
  for (const collectionName of ['brand', 'instance', 'vbankAsset']) {
    const path = `published.agoricNames.${collectionName}`;
    updateVstorage(path, 'set', { object: Object.entries({}), wrap: 1n });
  }

  // @ts-expect-error TS2322 cast
  const readStorageMeta: VStorage['readStorageMeta'] = async (
    path = 'published',
    { kind = 'children', height = 0 } = {},
  ) => {
    height === 0 ||
      BigInt(height) === blockHeight ||
      Fail`Invalid non-current height ${height}`;
    switch (kind) {
      case 'children': {
        const prefix = `${path}.`;
        const paths = [...vstorageStrings.keys(), ...vstorageObjects.keys()];
        const children = partialMap(paths.sort(compareByCodePoints), key => {
          if (!key.startsWith(prefix)) return;
          const suffix = key.slice(prefix.length);
          return suffix.includes('.') ? false : suffix;
        });
        return { blockHeight, result: { children } };
      }
      case 'data': {
        const data = vstorageStrings.get(path) ?? vstorageObjects.get(path);
        if (data === undefined) {
          return { blockHeight, result: { value: '' } };
        }
        const dataHeight = vstorageStreamCellHeights.get(path);
        if (dataHeight === undefined) {
          const value = typeof data === 'string' ? data : serialize(data);
          return { blockHeight, result: { value } };
        }
        const values =
          typeof data[0] === 'string'
            ? [...(data as string[])]
            : (data as PassableObj[]).map(obj => serialize(obj));
        const streamCell: StreamCell = harden({
          blockHeight: `${dataHeight}`,
          values,
        });
        return { blockHeight, result: { value: JSON.stringify(streamCell) } };
      }
    }
    Fail`Unsupported kind ${kind}`;
  };
  const vstorage: VStorage = {
    readStorageMeta,
    readStorage: async (path = 'published', opts) =>
      // @ts-expect-error TS2322 cast
      (await readStorageMeta(path, opts)).result,
    readLatest: async (path = 'published') =>
      (await readStorageMeta(path, { kind: 'data' })).result,
    keys: makeNotImplemented('keys'),
    readAt: makeNotImplemented('readAt'),
    readFully: makeNotImplemented('readFully'),
  };
  const realVstorageKit = makeVstorageKitFromVstorage({
    vstorage,
    networkConfig: { chainName: 'mockChainName', rpcAddrs: [] },
    marshaller,
  });
  const powers = { getBlockHeight, updateBlockHeight, updateVstorage };
  return { vstorageKit: realVstorageKit, powers };
};

type WithMockVstorageKit = {
  vstorageKitMocker?: ReturnType<typeof fakeVstorageKit>;
};
type FakeSmartWalletKitConfig<
  Mode extends 'exclusive' | 'inclusive' = 'exclusive',
> = Mode extends 'inclusive'
  ? FakeVstorageKitConfig & WithMockVstorageKit
  : FakeVstorageKitConfig | WithMockVstorageKit;
/**
 * Fake a SmartWalletKit with an optional VstorageKit mocking kit (or the
 * components to build one).
 * Exported powers include those of the VstorageKit mocking kit.
 */
const fakeSmartWalletKit = async (config: FakeSmartWalletKitConfig = {}) => {
  const {
    blockHeight,
    marshaller,
    vstorageKitMocker = fakeVstorageKit({ blockHeight, marshaller }),
  } = config as FakeSmartWalletKitConfig<'inclusive'>;
  const {
    vstorageKit,
    powers: { getBlockHeight, updateBlockHeight, updateVstorage },
  } = vstorageKitMocker;
  const realSwk = await makeSmartWalletKitFromVstorageKit(vstorageKit);
  const powers = { getBlockHeight, updateBlockHeight, updateVstorage };
  return { smartWalletKit: realSwk, powers };
};

let agoricAddressCount = 0;
let txCount = 0;
type WithMockSmartWalletKit = {
  smartWalletKitMocker?: Awaited<ReturnType<typeof fakeSmartWalletKit>>;
};
type FakeSigningSmartWalletKitConfig<
  Mode extends 'exclusive' | 'inclusive' = 'exclusive',
> = (Mode extends 'inclusive'
  ? FakeSmartWalletKitConfig<Mode> & WithMockSmartWalletKit
  : FakeSmartWalletKitConfig<Mode> | WithMockSmartWalletKit) & {
  address?: string;
};
/**
 * Fake a SigningSmartWalletKit with an optional SmartWalletKit mocking kit (or
 * the components to build one) and/or address.
 * Exported powers include those of the SmartWalletKit mocking kit and a
 * function exposing the log of activity submitted to the bridge.
 */
const fakeSigningSmartWalletKit = async (
  config: FakeSigningSmartWalletKitConfig = {},
) => {
  const {
    blockHeight,
    marshaller,
    vstorageKitMocker,
    smartWalletKitMocker = await fakeSmartWalletKit({
      blockHeight,
      marshaller,
      vstorageKitMocker,
    }),
    address = `agoric1mockaddress${++agoricAddressCount}`,
  } = config as FakeSigningSmartWalletKitConfig<'inclusive'>;
  const {
    smartWalletKit,
    powers: { getBlockHeight, updateBlockHeight, updateVstorage },
  } = smartWalletKitMocker;
  const { storedWalletState: _storedWalletState, ...swk } = smartWalletKit;
  const client: any = new Proxy(
    {},
    {
      get: (_target: object, key: string | symbol) =>
        Fail`This dummy SigningStargateClient has no ${q(key)}`,
    },
  );
  const realSswk = await makeSigningSmartWalletKitFromClient({
    smartWalletKit,
    address,
    client,
  });

  const bridgeSends = [] as RecordFromTuple<
    Parameters<SigningSmartWalletKit['sendBridgeAction']>,
    ['action', 'fee', 'memo', 'signerData']
  >[];
  const getBridgeSends = () => harden([...bridgeSends]);
  const mockDeliverTxResponseProto = {
    constructor: undefined,
    then: undefined,
    toJSON: undefined,
    valueOf: undefined,
    [Symbol.iterator]: undefined,
    [Symbol.toStringTag]: 'MockDeliverTxResponse',
  };
  const sendBridgeAction: SigningSmartWalletKit['sendBridgeAction'] = async (
    action,
    fee,
    memo,
    signerData,
  ) => {
    const transactionHash = `txhash${++txCount}`;
    bridgeSends.push({ action, fee, memo, signerData });
    const height = Number(getBlockHeight());
    return new Proxy(
      { code: 0, height, transactionHash },
      {
        get: (target: object, key: string | symbol) => {
          for (const obj of [target, mockDeliverTxResponseProto]) {
            if (Object.hasOwn(obj, key)) return obj[key];
          }
          Fail`Not implemented: DeliverTxResponse ${q(key)}`;
        },
      },
    ) as DeliverTxResponse;
  };

  const signingSmartWalletKit: SigningSmartWalletKit = {
    ...swk,
    query: realSswk.query,
    address,
    executeOffer: makeNotImplemented('executeOffer'),
    sendBridgeAction,
  };
  const powers = {
    getBlockHeight,
    getBridgeSends,
    updateBlockHeight,
    updateVstorage,
  };
  return { signingSmartWalletKit, powers };
};
// #endregion client-utils mocks

let lastIbcId = 100;
const mockAsset = (
  name: string,
): AssetInfo & { brand: Brand<'nat'>; boardId: string } => {
  // avoid VatData but provide boardSlottingMarshaller-friendly brands
  const boardId = `${name}-brand-slot`;
  const brand = Far(`${name} brand`, {
    getBoardId: () => boardId,
  }) as unknown as Brand<'nat'>;
  const issuer = Far(`${name} issuer`) as Issuer<'nat'>;
  const displayInfo: DisplayInfo = harden({
    assetKind: 'nat',
    decimalPlaces: 6,
  });
  const denom = `ibc/${++lastIbcId}`;
  return harden({
    brand,
    denom,
    issuer,
    displayInfo,
    issuerName: name,
    proposedName: name,

    boardId,
  });
};

const depositAsset = mockAsset('USDC');
const { boardId: depositBoardId, brand: depositBrand } = depositAsset;
const makeDeposit = (value: bigint) => AmountMath.make(depositBrand, value);
const { boardId: feeBoardId, brand: feeBrand } = mockAsset('Fee');
const defaultMarshallerEntries: Pick<Map<string, unknown>, 'get'> = new Map([
  [depositBoardId, depositBrand],
  [feeBoardId, feeBrand],
]);
const defaultMarshaller = boardSlottingMarshaller<string>(
  slot => defaultMarshallerEntries.get(slot) || Fail`Unknown slot ${slot}`,
);

let caipAddressCount = 0;
/**
 * Fake a single portfolio and its containing environment.
 */
const fakePortfolioKit = async ({
  accounts,
  otherBalances = {},
}: {
  accounts?: Partial<Record<SupportedChain, NatAmount>>;
  otherBalances?: Record<string, NatAmount>;
} = {}) => {
  const {
    signingSmartWalletKit,
    powers: {
      getBlockHeight,
      getBridgeSends,
      updateBlockHeight,
      updateVstorage,
    },
  } = await fakeSigningSmartWalletKit({ marshaller: defaultMarshaller });
  const walletStore = reflectWalletStore(signingSmartWalletKit, {
    setTimeout: makeNotImplemented('reflectWalletStore setTimeout'),
  });

  const portfoliosPathPrefix = 'mockPortfoliosRootPath';
  const portfolioId = 123;
  const portfolioPath = `${portfoliosPathPrefix}.portfolio${portfolioId}`;

  const consoleWrites: Array<{ level: string; args: unknown[] }> = [];
  const consoleMethodNames = ['debug', 'info', 'log', 'warn', 'error'];
  const mockConsole = fromTypedEntries(
    consoleMethodNames.map(level => {
      const method = defineName(level, (...args: unknown[]) => {
        consoleWrites.push({ level, args });
      });
      return [level, method] as [keyof Console, (...args: unknown[]) => void];
    }),
  );

  const powers: Powers & ProcessPortfolioPowers = {
    ...createMockEnginePowers(),
    console: mockConsole,
    signingSmartWalletKit,
    walletStore,
    gasEstimator: mockGasEstimator,
    isDryRun: true,
    depositBrand,
    feeBrand,
    instrumentTvls: {},
    vstoragePathPrefixes: { portfoliosPathPrefix },
    chainNameToChainIdMap: CaipChainIds.testnet,
    evmProviders: mockEvmCtx.evmProviders,
  };

  const initialPortfolioStatus: StatusFor['portfolio'] = {
    policyVersion: 1,
    rebalanceCount: 0,
    positionKeys: [],
    accountIdByChain: {},
    flowCount: 0,
  };
  if (accounts) {
    initialPortfolioStatus.accountIdByChain = {};
    powers.spectrumChainIds = {};
    powers.usdcTokensByChain = {};
    for (const [chainName, _balanceAmount] of typedEntries(accounts)) {
      initialPortfolioStatus.accountIdByChain[chainName] =
        `mocked:${chainName}:mockaddr${++caipAddressCount}`;
      powers.spectrumChainIds[chainName] = chainName;
      powers.usdcTokensByChain[chainName] = `usdc-on-${chainName}`;
    }
    powers.spectrumBlockchain = {
      getBalances: async ({ accounts: accountQueries }) => {
        if (!Array.isArray(accountQueries)) accountQueries = [accountQueries];
        const balances = accountQueries.map(({ chain, address, token }) => {
          const microBalance =
            token === powers.usdcTokensByChain[chain as any]
              ? accounts[chain as any].value
              : otherBalances[token as any].value;
          const balance = Number(microBalance) / 1e6;
          return { chain, address, token, balance: `${balance}` };
        });
        return { balances };
      },
    };
  }
  updateVstorage(portfolioPath, 'set', {
    object: initialPortfolioStatus,
    wrap: true,
  });

  return {
    blockHeight: getBlockHeight(),
    portfoliosPathPrefix,
    portfolioId,
    portfolioPath,
    initialPortfolioStatus,
    powers,
    testPowers: {
      consoleWrites,
      getBlockHeight,
      getBridgeSends,
      updateBlockHeight,
      updateVstorage,
    },
  };
};

const makeVstorageEventDetail = (
  blockHeight: bigint,
  path: string,
  value: any,
  marshaller: typeof defaultMarshaller = defaultMarshaller,
): VstorageEventDetail => {
  const { streamCellJson, event } = makeVstorageEvent(
    blockHeight,
    path,
    value,
    marshaller,
  );
  const eventRecord = { blockHeight, type: 'kvstore' as const, event };
  return { path, value: streamCellJson, eventRecord };
};

test('ignore additional balances', t => {
  const balances = [
    { amount: '50', denom: depositAsset.denom },
    { amount: '123', denom: 'ubld' },
  ];

  const actual = pickBalance(balances, depositAsset);
  t.deepEqual(actual, { brand: depositBrand, value: 50n });
});

test('startEngine consumes live subscription while startup pending tx scan is blocked', async t => {
  const {
    signingSmartWalletKit,
    powers: { updateVstorage },
  } = await fakeSigningSmartWalletKit({ marshaller: defaultMarshaller });
  const contractInstance = 'ymax1';
  const pendingTxPath = `published.${contractInstance}.pendingTxs.tx1135`;
  updateVstorage('published.agoricNames.vbankAsset', 'set', {
    object: [
      [
        depositAsset.denom,
        {
          brand: depositBrand,
          denom: depositAsset.denom,
          displayInfo: depositAsset.displayInfo,
          issuerName: 'USDC',
        },
      ],
      [
        'fee-denom',
        {
          brand: feeBrand,
          denom: 'fee-denom',
          displayInfo: depositAsset.displayInfo,
          issuerName: 'Fee',
        },
      ],
    ],
    wrap: true,
  });
  updateVstorage(pendingTxPath, 'set', {
    object: createMockPendingTxData({
      type: TxType.IBC_FROM_AGORIC,
      status: TxStatus.PENDING,
    }),
    wrap: true,
  });

  const { promise: dataReadStartedP, resolve: dataReadStarted } =
    makePromiseKit<void>();
  const { promise: releaseDataReadP, resolve: releaseDataRead } =
    makePromiseKit<void>();
  const originalReadStorageMeta =
    signingSmartWalletKit.query.vstorage.readStorageMeta.bind(
      signingSmartWalletKit.query.vstorage,
    );
  const wrappedSigningSmartWalletKit: SigningSmartWalletKit = {
    ...signingSmartWalletKit,
    query: {
      ...signingSmartWalletKit.query,
      vstorage: {
        ...signingSmartWalletKit.query.vstorage,
        readStorageMeta: async (path, opts) => {
          if (path === pendingTxPath && opts?.kind === 'data') {
            dataReadStarted();
            await releaseDataReadP;
          }
          return originalReadStorageMeta(path, opts);
        },
      },
    },
  };

  const { promise: secondNextCalledP, resolve: secondNextCalled } =
    makePromiseKit<void>();
  const { promise: stopSubscriptionP, resolve: stopSubscription } =
    makePromiseKit<IteratorResult<any>>();
  let nextCalls = 0;
  const rpc = {
    subscribeAll: () => ({
      [Symbol.asyncIterator]() {
        return this;
      },
      next: async () => {
        nextCalls += 1;
        if (nextCalls === 1) return { done: false, value: undefined };
        if (nextCalls === 2) {
          secondNextCalled();
          return stopSubscriptionP;
        }
        return { done: true, value: undefined };
      },
    }),
    request: async () => {
      throw Error('unexpected block lookup');
    },
    closed: async () => undefined,
  };

  const engineP = startEngine(
    {
      ...createMockEnginePowers(),
      evmCtx: { ...mockEvmCtx, kvStore: mockEvmCtx.kvStore },
      rpc: rpc as any,
      signingSmartWalletKit: wrappedSigningSmartWalletKit,
      now: () => 0,
    },
    {
      contractInstance,
      depositBrandName: 'USDC',
      feeBrandName: 'Fee',
    },
  );

  await dataReadStartedP;
  await secondNextCalledP;
  t.is(nextCalls, 2, 'live subscription read starts before history read ends');

  stopSubscription({ done: true, value: undefined });
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const engineExitP = Promise.race([
    engineP,
    new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(
        () => reject(Error('timed out waiting for subscription exit')),
        100,
      );
    }),
  ]);
  await t.throwsAsync(engineExitP, { message: /rpc\.subscribeAll finished/ });
  if (timeoutId) clearTimeout(timeoutId);
  releaseDataRead();
});

// #region processPortfolioEvents
test('processPortfolioEvents only resolves flows for new portfolio states', async t => {
  const kit = await fakePortfolioKit({
    accounts: { noble: AmountMath.make(depositBrand, 2_000_000n) },
    otherBalances: { usdn: AmountMath.make(depositBrand, 0n) },
  });
  const { portfolioId, portfolioPath, initialPortfolioStatus, powers } = kit;
  const { getBridgeSends, updateBlockHeight, updateVstorage } = kit.testPowers;

  const flowId = 5;
  const portfolioStatus = {
    ...initialPortfolioStatus,
    rebalanceCount: 0,
    positionKeys: ['USDN'],
    targetAllocation: {
      USDN: 1n,
    },
    flowCount: 1,
    flowsRunning: {
      [`flow${flowId}`]: {
        type: 'withdraw',
        amount: AmountMath.make(depositBrand, 1_000_000n),
      },
    },
  };
  const writePortfolioStatus = () => {
    updateVstorage(portfolioPath, 'set', {
      object: { ...portfolioStatus },
      wrap: true,
    });
  };
  writePortfolioStatus();

  const memory = makePortfoliosMemory();
  const processNextBlock = async () => {
    const blockHeight = updateBlockHeight();
    portfolioStatus.rebalanceCount += 1;
    writePortfolioStatus();
    const vstorageEventDetail = makeVstorageEventDetail(
      blockHeight,
      portfolioPath,
      harden({ ...portfolioStatus }),
    );
    await processPortfolioEvents(
      [vstorageEventDetail],
      blockHeight,
      memory,
      powers,
    );
  };
  await processNextBlock();
  await processNextBlock();

  const bridgeActions = getBridgeSends().map(invocation => invocation.action);
  arrayIsLike(
    t,
    bridgeActions,
    [bridgeActions[0]],
    'planner invoked exactly once',
  );
  t.like(bridgeActions[0], {
    method: 'invokeEntry',
    message: {
      targetName: 'planner',
      method: 'resolvePlan',
    },
  });
  const { message } = bridgeActions[0] as InvokeStoreEntryAction;
  arrayIsLike(
    t,
    message.args,
    [
      portfolioId,
      flowId,
      message.args[2],
      portfolioStatus.policyVersion,
      message.args[4],
    ],
    'resolvePlan args',
  );
  t.true(Array.isArray(message.args[2]));
  t.true(
    (message.args[2] as unknown[]).length > 0,
    'planner receives non-empty steps',
  );
  t.is(memory.snapshots.get(`portfolio${portfolioId}`)?.repeats, 1);
  arrayIsLike(
    t,
    [...memory.portfolioRecordForKey.keys()],
    [`portfolio${portfolioId}`],
  );
});

test('processPortfolioEvents runs flows in sequence', async t => {
  const kit = await fakePortfolioKit({
    accounts: { noble: makeDeposit(10_000_000n) },
    otherBalances: { usdn: makeDeposit(0n) },
  });
  const { portfolioId, portfolioPath, initialPortfolioStatus, powers } = kit;
  const { getBridgeSends, updateBlockHeight, updateVstorage } = kit.testPowers;

  // Three flows, the first one actively running.
  const flowId1: number = 5;
  const flowId2: number = 6;
  const flowId3: number = 7;
  const flowPath1 = `${portfolioPath}.flows.flow${flowId1}`;
  const portfolioStatus = {
    ...initialPortfolioStatus,
    rebalanceCount: 0,
    positionKeys: ['USDN'],
    targetAllocation: { USDN: 1n },
    flowCount: 3,
    flowsRunning: {
      [`flow${flowId1}`]: {
        type: 'withdraw',
        amount: makeDeposit(1_000_000n),
      },
      [`flow${flowId2}`]: {
        type: 'withdraw',
        amount: makeDeposit(2_000_000n),
      },
      [`flow${flowId3}`]: {
        type: 'withdraw',
        amount: makeDeposit(3_000_000n),
      },
    },
  };
  updateVstorage(portfolioPath, 'set', {
    object: { ...portfolioStatus },
    wrap: true,
  });
  updateVstorage(`${portfolioPath}.flows`, 'set', { string: '' });
  updateVstorage(flowPath1, 'set', {
    object: { state: 'run', step: 0, how: '' } satisfies FlowStatus,
    wrap: true,
  });

  {
    const blockHeight = updateBlockHeight();
    const vstorageEventDetail = makeVstorageEventDetail(
      blockHeight,
      portfolioPath,
      harden({ ...portfolioStatus }),
    );
    const memory = makePortfoliosMemory();
    await processPortfolioEvents(
      [vstorageEventDetail],
      blockHeight,
      memory,
      powers,
    );

    t.deepEqual(memory.deferrals, []);
    t.deepEqual(
      getBridgeSends().map(invocation => invocation.action),
      [],
      'a running flow blocks further invocations',
    );
  }
  {
    // Completing the first flow allows the second to start.
    const blockHeight = updateBlockHeight();
    updateVstorage(flowPath1, 'set', {
      object: { state: 'done' } satisfies FlowStatus,
      wrap: true,
    });
    const vstorageEventDetail = makeVstorageEventDetail(
      blockHeight,
      portfolioPath,
      harden({ ...portfolioStatus }),
    );
    const memory = makePortfoliosMemory();
    await processPortfolioEvents(
      [vstorageEventDetail],
      blockHeight,
      memory,
      powers,
    );

    t.deepEqual(memory.deferrals, []);
    const bridgeActions = getBridgeSends().map(invocation => invocation.action);
    arrayIsLike(t, bridgeActions, [bridgeActions[0]]);
    const action = bridgeActions[0] as InvokeStoreEntryAction;
    t.like(action, {
      method: 'invokeEntry',
      message: { targetName: 'planner', method: 'resolvePlan' },
    });
    arrayIsLike(t, action.message.args, [
      portfolioId,
      flowId2,
      action.message.args[2],
      portfolioStatus.policyVersion,
      portfolioStatus.rebalanceCount,
    ]);
  }
});

test('processPortfolioEvents does not defer when a flow key exists only via flow.agent', async t => {
  const kit = await fakePortfolioKit({
    accounts: { noble: makeDeposit(0n) },
    otherBalances: { usdn: makeDeposit(0n) },
  });
  const { portfolioId, portfolioPath, initialPortfolioStatus, powers } = kit;
  const { consoleWrites, getBridgeSends, updateBlockHeight, updateVstorage } =
    kit.testPowers;

  const flowId = 2;
  const flowKey = `flow${flowId}`;
  const portfolioStatus = {
    ...initialPortfolioStatus,
    rebalanceCount: 0,
    positionKeys: ['USDN'],
    targetAllocation: { USDN: 1n },
    flowCount: 2,
    flowsRunning: {
      [flowKey]: {
        type: 'rebalance',
      },
    },
  };
  updateVstorage(portfolioPath, 'set', {
    object: { ...portfolioStatus },
    wrap: true,
  });
  updateVstorage(`${portfolioPath}.flows.${flowKey}`, 'set', { string: '' });
  updateVstorage(`${portfolioPath}.flows.${flowKey}.agent`, 'set', {
    object: { id: 'agent1' },
    wrap: true,
  });

  const blockHeight = updateBlockHeight();
  const vstorageEventDetail = makeVstorageEventDetail(
    blockHeight,
    portfolioPath,
    harden({ ...portfolioStatus }),
  );
  const memory = makePortfoliosMemory();
  await processPortfolioEvents(
    [vstorageEventDetail],
    blockHeight,
    memory,
    powers,
  );

  t.deepEqual(memory.deferrals, []);
  t.false(consoleWrites.some(({ level }) => level === 'error'));
  const bridgeActions = getBridgeSends().map(invocation => invocation.action);
  arrayIsLike(t, bridgeActions, [bridgeActions[0]]);
  const action = bridgeActions[0] as InvokeStoreEntryAction;
  t.like(action, {
    method: 'invokeEntry',
    message: { targetName: 'planner' },
  });
  arrayIsLike(t, action.message.args, [
    portfolioId,
    flowId,
    action.message.args[2],
    portfolioStatus.policyVersion,
    portfolioStatus.rebalanceCount,
  ]);
});

test('processPortfolioEvents starts auto rebalance when criteria fire', async t => {
  const nobleBalance = makeDeposit(0n);
  const usdnBalance = makeDeposit(25_000_000n);
  const kit = await fakePortfolioKit({
    accounts: { noble: nobleBalance },
    otherBalances: { usdn: usdnBalance },
  });
  const { portfolioId, portfolioPath, initialPortfolioStatus, powers } = kit;
  const { getBridgeSends, updateBlockHeight, updateVstorage } = kit.testPowers;

  const portfolioStatus: StatusFor['portfolio'] = harden({
    ...initialPortfolioStatus,
    positionKeys: ['USDN'],
    // USDN is removed, and USDNVault must not be entered.
    targetAllocation: { USDNVault: 1n },
    enabledAutoFeatures: { rebalance: true },
  });
  updateVstorage(portfolioPath, 'set', {
    object: portfolioStatus,
    wrap: true,
  });

  const blockHeight = updateBlockHeight();
  const memory = makePortfoliosMemory();
  memory.balanceCache.set(`portfolio${portfolioId}`, {
    isoTimestamp: EPOCH_TIMESTAMP,
    uusdcBalances: {
      '@noble': nobleBalance,
      USDN: usdnBalance,
    },
    tokenBalances: [],
  });
  await processPortfolioEvents(
    [makeVstorageEventDetail(blockHeight, portfolioPath, portfolioStatus)],
    blockHeight,
    memory,
    powers,
  );

  t.deepEqual(memory.deferrals, []);
  const bridgeActions = getBridgeSends().map(invocation => invocation.action);
  arrayIsLike(t, bridgeActions, [{ method: 'invokeEntry' }]);
  const action = bridgeActions[0] as InvokeStoreEntryAction;
  t.like(action, {
    method: 'invokeEntry',
    message: { targetName: 'planner', method: 'rebalance' },
  });
  const planOrSteps = action.message.args[2] as Array<{
    dest: string;
    amount: NatAmount;
  }>;
  t.true(Array.isArray(planOrSteps));
  arrayIsLike(t, action.message.args, [
    portfolioId,
    {
      syncState: {
        policyVersion: portfolioStatus.policyVersion,
        rebalanceCount: portfolioStatus.rebalanceCount,
      },
      agentMemo: 'mock-nonce',
    },
    planOrSteps,
  ]);
  arrayIsLike(
    t,
    planOrSteps,
    [{ src: 'USDN', dest: '@noble', amount: usdnBalance }],
    'auto rebalance exits the removed instrument and enters none',
  );
  t.deepEqual(
    memory.portfolioRecordForKey?.get(`portfolio${portfolioId}`)?.status,
    portfolioStatus,
    'portfolio status memory is updated',
  );
});

test('processPortfolioEvents scans remembered portfolios when there are no events', async t => {
  const nobleBalance = makeDeposit(0n);
  const usdnBalance = makeDeposit(25_000_000n);
  const kit = await fakePortfolioKit({
    accounts: { noble: nobleBalance },
    otherBalances: { usdn: usdnBalance },
  });
  const { blockHeight, portfolioId, initialPortfolioStatus, powers } = kit;
  const { getBridgeSends } = kit.testPowers;
  const portfolioKey = `portfolio${portfolioId}` as const;
  const portfolioStatus: StatusFor['portfolio'] = harden({
    ...initialPortfolioStatus,
    positionKeys: ['USDN'],
    targetAllocation: { USDNVault: 1n },
    enabledAutoFeatures: { rebalance: true },
  });
  const memory = makePortfoliosMemory();
  memory.portfolioRecordForKey.set(portfolioKey, {
    atBlockHeight: 0n,
    status: portfolioStatus,
  });
  memory.snapshots.set(portfolioKey, { fingerprint: '', repeats: 0 });
  memory.balanceCache.set(portfolioKey, {
    isoTimestamp: EPOCH_TIMESTAMP,
    uusdcBalances: {
      '@noble': nobleBalance,
      USDN: usdnBalance,
    },
    tokenBalances: [],
  });

  await processPortfolioEvents([], blockHeight, memory, powers);

  const bridgeActions = getBridgeSends().map(invocation => invocation.action);
  arrayIsLike(t, bridgeActions, [
    { method: 'invokeEntry', message: { method: 'rebalance' } },
  ]);
});

test('processPortfolioEvents rebalances against latest balances', async t => {
  const kit = await fakePortfolioKit({
    accounts: { noble: makeDeposit(0n) },
    otherBalances: { usdn: makeDeposit(0n) },
  });
  const { blockHeight, portfolioId, initialPortfolioStatus, powers } = kit;
  const { getBridgeSends } = kit.testPowers;
  const portfolioKey = `portfolio${portfolioId}` as const;
  const portfolioStatus: StatusFor['portfolio'] = harden({
    ...initialPortfolioStatus,
    positionKeys: ['USDN'],
    targetAllocation: { USDN: 1n },
    enabledAutoFeatures: { rebalance: true },
  });
  const memory = makePortfoliosMemory();
  memory.portfolioRecordForKey.set(portfolioKey, {
    atBlockHeight: 0n,
    status: portfolioStatus,
  });
  memory.balanceCache.set(portfolioKey, {
    isoTimestamp: EPOCH_TIMESTAMP,
    uusdcBalances: {
      '@noble': makeDeposit(25_000_000n),
    },
    tokenBalances: [],
  });

  await processPortfolioEvents([], blockHeight, memory, powers);

  t.deepEqual(
    getBridgeSends().map(invocation => invocation.action),
    [],
  );
});

test('processPortfolioEvents continues auto scan after portfolio error', async t => {
  const kit = await fakePortfolioKit({
    accounts: { noble: makeDeposit(0n) },
    otherBalances: { usdn: makeDeposit(25_000_000n) },
  });
  const { blockHeight, portfolioId, initialPortfolioStatus, powers } = kit;
  const { consoleWrites, getBridgeSends } = kit.testPowers;
  const badPortfolioKey = `portfolio${portfolioId}` as const;
  const goodPortfolioId = portfolioId + 1;
  const goodPortfolioKey = `portfolio${goodPortfolioId}` as const;
  const commonStatus = {
    ...initialPortfolioStatus,
    positionKeys: ['USDN'] as InstrumentId[],
    enabledAutoFeatures: { rebalance: true },
  };
  const badPortfolioStatus: StatusFor['portfolio'] = harden({
    ...commonStatus,
    targetAllocation: { USDN: 0n },
  });
  const goodPortfolioStatus: StatusFor['portfolio'] = harden({
    ...commonStatus,
    targetAllocation: { USDNVault: 1n },
  });
  const memory = makePortfoliosMemory();
  memory.portfolioRecordForKey.set(badPortfolioKey, {
    atBlockHeight: 0n,
    status: badPortfolioStatus,
  });
  memory.portfolioRecordForKey.set(goodPortfolioKey, {
    atBlockHeight: 0n,
    status: goodPortfolioStatus,
  });
  for (const portfolioKey of [badPortfolioKey, goodPortfolioKey]) {
    memory.snapshots.set(portfolioKey, { fingerprint: '', repeats: 0 });
    memory.balanceCache.set(portfolioKey, {
      isoTimestamp: EPOCH_TIMESTAMP,
      uusdcBalances: {
        '@noble': makeDeposit(0n),
        USDN: makeDeposit(25_000_000n),
      },
      tokenBalances: [],
    });
  }

  await processPortfolioEvents([], blockHeight, memory, powers);

  t.true(
    consoleWrites.some(
      ({ level, args }) =>
        level === 'warn' &&
        typeof args[0] === 'string' &&
        args[0].startsWith(`[${badPortfolioKey}.autoRebalance] ⚠️ `),
    ),
    'bad portfolio scan error is logged',
  );
  const bridgeActions = getBridgeSends().map(invocation => invocation.action);
  arrayIsLike(t, bridgeActions, [
    { method: 'invokeEntry', message: { method: 'rebalance' } },
  ]);
  const action = bridgeActions[0] as InvokeStoreEntryAction;
  t.is(action.message.args[0], goodPortfolioId);
});

test('startFlow logs include traceId prefix', async t => {
  const kit = await fakePortfolioKit({
    accounts: { noble: AmountMath.make(depositBrand, 1_000_000n) },
  });
  const {
    blockHeight,
    portfoliosPathPrefix,
    portfolioId,
    portfolioPath,
    initialPortfolioStatus,
    powers,
  } = kit;
  const { consoleWrites, updateVstorage } = kit.testPowers;

  const fakeFlow = (
    flowId: number,
    type: 'deposit' | 'withdraw',
    amountValue: bigint,
  ) => ({
    flowCount: 1,
    flowsRunning: {
      [`flow${flowId}`]: {
        type,
        amount: AmountMath.make(depositBrand, amountValue),
      },
    },
  });

  const portfolioKey = `portfolio${portfolioId}`;
  // Deposits are rejected during the wind-down.
  const portfolioStatus = harden({
    ...initialPortfolioStatus,
    ...fakeFlow(4, 'deposit', 2n),
  });
  updateVstorage(portfolioPath, 'set', { object: portfolioStatus, wrap: true });

  const portfolioId2 = portfolioId + 1;
  const portfolioKey2 = `portfolio${portfolioId2}`;
  const portfolioPath2 = `${portfoliosPathPrefix}.${portfolioKey2}`;
  // Withdrawing everything should succeed.
  const portfolioStatus2 = {
    ...initialPortfolioStatus,
    ...fakeFlow(2, 'withdraw', 1_000_000n),
  };
  updateVstorage(portfolioPath2, 'set', {
    object: portfolioStatus2,
    wrap: true,
  });

  await processPortfolioEvents(
    [
      makeVstorageEventDetail(blockHeight, portfolioPath, portfolioStatus),
      makeVstorageEventDetail(blockHeight, portfolioPath2, portfolioStatus2),
    ],
    blockHeight,
    makePortfoliosMemory(),
    powers,
  );

  const tracedLogs = consoleWrites.filter(
    ({ level, args }) =>
      ['debug', 'log'].includes(level) &&
      /\[portfolio[0-9]+[.]flow[0-9]+\]/.test(args[0] as string),
  );
  arrayIsLike(t, tracedLogs, [
    { args: { 0: `[${portfolioKey}.flow4]`, 1: 'rejectPlan', length: 6 } },
    { args: { 0: `[${portfolioKey2}.flow2]`, 1: 'resolvePlan', length: 6 } },
  ]);
});

/**
 * Characterize a single-portfolio processPortfolioEvents scenario that is
 * expected to settle the pending flow. Fields are used in this documented
 * order.
 */
type SettlementConfig = {
  /** PortfolioStatus accountIdByChain keys and their corresponding balances. */
  portfolioAccounts?: Partial<Record<SupportedChain, NatAmount>>;
  mutatePortfolioKit?: (
    kit: Awaited<ReturnType<typeof fakePortfolioKit>>,
  ) => void;
  /** The first pending FlowDetail. */
  flow: FlowDetail;
  portfolioStatusOverrides?: Partial<StatusFor['portfolio']>;
} & (
  | {
      /** The rejectPlan reason string, or a regular expression for matching it. */
      expectedReason: string | RegExp;
    }
  | {
      /** The resolvePlan plan argument. */
      expectedPlan: FundsFlowPlan | MovementDesc[];
    }
);

const testSettlement = test.macro(
  async (t: ExecutionContext, config: SettlementConfig) => {
    const {
      portfolioAccounts,
      mutatePortfolioKit,
      flow,
      portfolioStatusOverrides,
    } = config;
    const kit = await fakePortfolioKit({ accounts: portfolioAccounts });
    mutatePortfolioKit?.(kit);

    const {
      blockHeight,
      portfolioId,
      portfolioPath,
      initialPortfolioStatus,
      powers,
    } = kit;
    const { getBridgeSends, updateVstorage } = kit.testPowers;

    const flowId = 1;
    const portfolioStatus = harden({
      ...initialPortfolioStatus,
      flowCount: 1,
      flowsRunning: {
        [`flow${flowId}`]: flow,
      },
      ...portfolioStatusOverrides,
    });
    updateVstorage(portfolioPath, 'set', {
      object: portfolioStatus,
      wrap: true,
    });

    const expectedResult =
      'expectedReason' in config ? config.expectedReason : config.expectedPlan;
    const expectedInvocation: InvokeStoreEntryAction['message'] = {
      targetName: 'planner',
      method: 'expectedReason' in config ? 'rejectPlan' : 'resolvePlan',
      args: [
        portfolioId,
        flowId,
        // @ts-expect-error A regular expression will be replaced before use.
        expectedResult,
        portfolioStatus.policyVersion,
        portfolioStatus.rebalanceCount,
      ],
    };
    if (flow.agent && 'expectedPlan' in config) {
      expectedInvocation.args.push({
        balances: {},
        instrumentTvls: powers.instrumentTvls,
      });
    }

    const vstorageEventDetail = makeVstorageEventDetail(
      blockHeight,
      portfolioPath,
      portfolioStatus,
    );
    const memory = makePortfoliosMemory();
    await processPortfolioEvents(
      [vstorageEventDetail],
      blockHeight,
      memory,
      powers,
    );
    const bridgeActions = getBridgeSends().map(invocation => invocation.action);
    arrayIsLike(
      t,
      bridgeActions,
      [{ method: 'invokeEntry' }],
      'contract planner facet was invoked',
    );
    if (
      'expectedReason' in config &&
      typeof config.expectedReason !== 'string'
    ) {
      const actualReason = (bridgeActions as InvokeStoreEntryAction[])[0]
        ?.message?.args?.[2];
      t.regex(
        actualReason as string,
        config.expectedReason,
        'flow rejection reason',
      );
      expectedInvocation.args[2] = actualReason;
    }
    arrayIsLike(t, bridgeActions, [
      { method: 'invokeEntry', message: expectedInvocation },
    ]);
  },
);

test('no-step flows resolve with an empty plan', testSettlement, {
  flow: { type: 'rebalance' },
  expectedPlan: [],
});

test('delegated plans include current observations', testSettlement, {
  mutatePortfolioKit: kit => {
    kit.powers.instrumentTvls = {
      USDN: { tvlUsd: 10_000_000n },
    };
  },
  flow: { type: 'rebalance', agent: 'agent1', createdAtPolicyVersion: 1 },
  expectedPlan: [],
});

test('delegated plans use the flow proposed target', testSettlement, {
  portfolioStatusOverrides: { targetAllocation: { USDN: 0n } },
  flow: {
    type: 'rebalance',
    agent: 'agent1',
    createdAtPolicyVersion: 1,
    initiatingOperation: {
      type: 'setTargetAllocation',
      targetAllocation: { USDN: 1n },
      status: 'pending',
    },
  },
  expectedPlan: [],
});

test('invalid targetAllocation is rejected', testSettlement, {
  portfolioStatusOverrides: { targetAllocation: { USDN: 0n } },
  flow: { type: 'rebalance' },
  expectedReason: 'Total target allocation weights must be positive.',
});

test('deposits are rejected during the wind-down', testSettlement, {
  portfolioStatusOverrides: { targetAllocation: { USDN: 1n } },
  flow: {
    type: 'deposit',
    amount: AmountMath.make(depositBrand, 1_000_000n),
  },
  expectedReason: 'Ymax is winding down and no longer accepts deposits.',
});

// Try to withdraw $1 to Agoric when all links have minimum throughput $10.
// Wind-down withdrawals skip chains that can't meet a route minimum, so this
// is rejected before reaching the solver.
test('withdrawal below every route minimum is rejected', testSettlement, {
  portfolioAccounts: {
    Ethereum: AmountMath.make(depositBrand, 2_000_000n),
  },
  mutatePortfolioKit: kit => {
    const replacementNetwork = { ...kit.powers.network };
    replacementNetwork.links = replacementNetwork.links.map(link => ({
      ...link,
      min: 10_000_000n,
    }));
    kit.powers.network = harden(replacementNetwork);
  },
  flow: {
    type: 'withdraw',
    amount: AmountMath.make(depositBrand, 1_000_000n),
  },
  expectedReason: 'No funds are currently available to withdraw.',
});

// Try to withdraw $2 from a total of $1.
test('excessive withdrawal is clamped', async t => {
  const kit = await fakePortfolioKit({
    accounts: { Ethereum: AmountMath.make(depositBrand, 1_000_000n) },
  });

  const {
    blockHeight,
    portfolioId,
    portfolioPath,
    initialPortfolioStatus,
    powers,
  } = kit;
  const { getBridgeSends, updateVstorage } = kit.testPowers;

  const flowId = 1;
  const portfolioStatus = harden({
    ...initialPortfolioStatus,
    flowCount: 1,
    flowsRunning: {
      [`flow${flowId}`]: {
        type: 'withdraw',
        amount: AmountMath.make(depositBrand, 2_000_000n),
      },
    },
  });
  updateVstorage(portfolioPath, 'set', {
    object: portfolioStatus,
    wrap: true,
  });

  const expectedInvocation: InvokeStoreEntryAction['message'] = {
    targetName: 'planner',
    method: 'resolvePlan',
    args: [
      portfolioId,
      flowId,
      [
        { src: '@Ethereum', dest: '@agoric', amount: { value: 1000000n } },
        { src: '@agoric', dest: '<Cash>', amount: { value: 1000000n } },
      ],
      portfolioStatus.policyVersion,
      portfolioStatus.rebalanceCount,
    ],
  };

  const vstorageEventDetail = makeVstorageEventDetail(
    blockHeight,
    portfolioPath,
    portfolioStatus,
  );
  const memory = makePortfoliosMemory();
  await processPortfolioEvents(
    [vstorageEventDetail],
    blockHeight,
    memory,
    powers,
  );
  const bridgeActions = getBridgeSends().map(invocation => invocation.action);
  arrayIsLike(
    t,
    bridgeActions,
    [{ method: 'invokeEntry' }],
    'contract planner facet was invoked',
  );
  arrayIsLike(t, bridgeActions, [
    { method: 'invokeEntry', message: expectedInvocation },
  ]);
});
{
  const runSmallWithdrawal = async (
    noWithdrawInstruments: InstrumentId[],
    ethereumHubValue = 500_000n,
  ) => {
    const kit = await fakePortfolioKit({
      accounts: {
        Ethereum: makeDeposit(ethereumHubValue),
        Base: makeDeposit(0n),
      },
      otherBalances: { aave: makeDeposit(1_000_000n) },
    });
    const { powers, blockHeight, portfolioPath, initialPortfolioStatus } = kit;
    powers.instrumentBlocks = {
      noDepositInstruments: new Set(),
      noWithdrawInstruments: new Set(noWithdrawInstruments),
    };
    const status: StatusFor['portfolio'] = harden({
      ...initialPortfolioStatus,
      positionKeys: ['Aave_Ethereum', 'Aave_Base'],
      targetAllocation: { '@Base': 1n },
      flowCount: 1,
      flowsRunning: {
        flow1: {
          type: 'withdraw',
          amount: makeDeposit(100_000n),
          toChain: 'Base',
          awaitingSteps: true,
        },
      },
    });
    kit.testPowers.updateVstorage(portfolioPath, 'set', {
      object: status,
      wrap: true,
    });
    const memory = makePortfoliosMemory();
    await processPortfolioEvents(
      [makeVstorageEventDetail(blockHeight, portfolioPath, status)],
      blockHeight,
      memory,
      powers,
    );
    const actions = kit.testPowers.getBridgeSends().map(x => x.action);
    return { deferrals: memory.deferrals, actions };
  };

  test('processPortfolioEvents conserves funds for a small withdrawal past a suppressed hub', async t => {
    const { deferrals, actions } = await runSmallWithdrawal(['Aave_Base']);
    t.is(deferrals.length, 0);
    arrayIsLike(t, actions, [
      { method: 'invokeEntry', message: { method: 'resolvePlan' } },
    ]);
    const [steps] = (actions[0] as any).message.args.slice(2);
    t.deepEqual(
      steps.filter(m => m.dest === '-Base').map(m => m.amount.value),
      [100_000n],
    );
  });

  test('processPortfolioEvents rejects a withdrawal with nothing available', async t => {
    const { deferrals, actions } = await runSmallWithdrawal(
      ['Aave_Base', 'Aave_Ethereum'],
      0n,
    );
    t.is(deferrals.length, 0, 'deterministic planning errors must settle');
    arrayIsLike(t, actions, [
      { method: 'invokeEntry', message: { method: 'rejectPlan' } },
    ]);
  });
}
// #endregion processPortfolioEvents
