#!/usr/bin/env -S node --import ts-blank-space/register
/* global process */
/**
 * @file Generate and submit ymax wind-down flows, one at a time (AGO-1813).
 *
 * Commands (see `usage` below):
 *
 * - `report`: plan the phase for every portfolio, read-only, and write it out.
 * - `next`: if no wind-down flow is running, plan the next portfolio from live
 *   data and write a submission file, with its digest and flags.
 * - `submit <file> --confirm <digest>`: plan the portfolio again, check that
 *   nothing material changed, and send it as the planner.
 * - `status`: show the flow in flight, if any.
 * - `ack-failure`: clear a failed or unknown-outcome submission from the lock,
 *   after looking into it.
 *
 * Exit codes, for agents: 0 ok, 2 waiting for a running flow, 3 nothing left
 * to do, 4 refused or needs attention, 1 error.
 *
 * Environment (also read from `$DOTENV`, default `.env.wind-down`):
 * CONTRACT_INSTANCE (ymax0 | ymax1), ALCHEMY_API_KEY, MNEMONIC (submit only),
 * AGORIC_NET (default main), YDS_URL (default per instance), STATE_DIR,
 * EXCLUDE_PORTFOLIOS_YMAX0 / EXCLUDE_PORTFOLIOS_YMAX1 (comma-separated ids to
 * leave alone).
 */
import '@endo/init/pre-remoting.js';
import '../src/shims.cjs';
import '../src/lockdown.js';

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { MsgWalletSpendAction } from '@agoric/cosmic-proto/agoric/swingset/msgs.js';
import { TxRaw } from '@agoric/cosmic-proto/cosmos/tx/v1beta1/tx.js';
import {
  BroadcastTxError,
  SigningStargateClient,
  StargateClient,
} from '@cosmjs/stargate';
import { toAccAddress } from '@cosmjs/stargate/build/queryclient/utils.js';
import { FetchRequest, JsonRpcProvider, Network } from 'ethers';

import {
  fetchEnvNetworkConfig,
  getInvocationUpdate,
  makeSmartWalletKit,
  makeStargateClientKit,
  reflectWalletStore,
} from '@agoric/client-utils';
import { AmountMath } from '@agoric/ertp';
import type { Brand } from '@agoric/ertp';
import type { CaipChainId } from '@agoric/orchestration';
import { parseAccountId } from '@agoric/orchestration/src/utils/address.js';
import {
  CaipChainIds,
  UsdcTokenIds,
} from '@agoric/portfolio-api/src/constants.js';
import { axelarConfig } from '@aglocal/portfolio-deploy/src/axelar-configs.js';
import type { PortfolioPlanner } from '@aglocal/portfolio-contract/src/planner.exo.ts';

import { getErc20Balances, getPoolTokenAddresses } from '../src/evm-utils.ts';
import type { EvmChain } from '../src/pending-tx-manager.ts';
import { getEvmRpcMap } from '../src/support.ts';
import { makeNowISO } from '../src/utils.ts';
import {
  BASE_FEE_LIMIT_WEI,
  CURRENT_BASE_FEE_BLOCKS,
  checkGas,
  formatGwei,
  medianBigint,
} from '../src/wind-down-tool/gas-gate.ts';
import {
  classifyPosition,
  formatUsd,
  planPrincipalPhase,
  type ChainConditions,
  type InstrumentMarket,
  type PortfolioPhasePlan,
  type PortfolioStatusView,
} from '../src/wind-down-tool/principal-phase.ts';
import {
  signThenBroadcast,
  TxOutcomeError,
} from '../src/wind-down-tool/broadcast.ts';
import {
  compareWithConfirmed,
  digestOf,
  parseWithBigints,
  stringifyCanonical,
  SUBMISSION_MAX_AGE_MS,
  SUBMISSION_VERSION,
  type Submission,
} from '../src/wind-down-tool/submission.ts';

/**
 * Gas units for one withdrawal step on the EVM side, including the Axelar
 * approval, for the dust threshold only. A generous estimate: it only makes
 * the tool skip more.
 */
const GAS_UNITS_PER_WITHDRAW_STEP = 600_000n;

/**
 * OP-stack chains also charge an L1 data fee, quoted by their GasPriceOracle
 * predeploy for a transaction of a given size. The size is a generous
 * estimate for an Axelar `execute` carrying a wallet call.
 * @see https://docs.optimism.io/stack/transactions/fees#l1-data-fee
 */
const OP_STACK_CHAINS: readonly EvmChain[] = ['Optimism', 'Base'];
const OP_GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const L1_FEE_TX_BYTES = 2_000n;
/** `getL1FeeUpperBound(uint256)` */
const GET_L1_FEE_UPPER_BOUND = '0xf1c7a58b';

const EXIT = { ok: 0, error: 1, waiting: 2, done: 3, refused: 4 } as const;

const usage = `Usage: ./scripts/wind-down-tool.ts <command> [options]

  report [--json]                      plan every portfolio (read-only)
  next [--portfolio <id>]              write the next submission file
                                       (the smallest ready one, or <id>)
  submit <file> --confirm <digest> [--dry-run]
  status                               show the flow in flight
  ack-failure                          clear a failed or unknown submission

Phase: only "principal" (Aave and Compound exits) so far.`;

// ----- environment (ambient authority stays in this entrypoint) -----

const dotEnvFile = process.env.DOTENV || '.env.wind-down';
const dotEnvAdditions = {} as Record<string, string>;
if (existsSync(dotEnvFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: dotEnvFile, processEnv: dotEnvAdditions, quiet: true });
}
const env = harden({ ...dotEnvAdditions, ...process.env }) as Record<
  string,
  string | undefined
>;

const contract = env.CONTRACT_INSTANCE;
if (contract !== 'ymax0' && contract !== 'ymax1') {
  console.error('CONTRACT_INSTANCE must be ymax0 or ymax1');
  process.exit(EXIT.error);
}
const agoricNet = env.AGORIC_NET || 'main';
const ydsUrl = (
  env.YDS_URL ||
  (contract === 'ymax0' ? 'https://main0.ymax.app' : 'https://ymax.app')
).replace(/\/*$/, '');
const stateDir = env.STATE_DIR || join('wind-down-state', contract);

/** Portfolios never planned or sent, per contract, e.g. `83,109,119`. */
const excludeVar = `EXCLUDE_PORTFOLIOS_${contract.toUpperCase()}`;
const excludedKeys = new Set(
  (env[excludeVar] ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
      if (!/^(portfolio)?\d+$/.test(s)) {
        console.error(`${excludeVar}: not a portfolio id: ${s}`);
        process.exit(EXIT.error);
      }
      return s.startsWith('portfolio') ? s : `portfolio${s}`;
    }),
);
const statePath = join(stateDir, 'state.json');

type FlowRef = {
  portfolioKey: `portfolio${number}`;
  flowKey: `flow${number}`;
  phase: string;
  digest: string;
  /** Absent until the broadcast is known to have succeeded. */
  txHash?: string;
  submittedAt: string;
  /**
   * Set while the outcome of the submission is unknown: recorded before
   * signing, and kept if sending or waiting for the result fails.
   */
  pending?: string;
  /** Whether the hash was reported to YDS for indexing. */
  ydsPosted?: boolean;
};
type ToolState = {
  inFlight?: FlowRef;
  history: (FlowRef & { outcome: string })[];
};

const readState = (): ToolState =>
  existsSync(statePath)
    ? parseWithBigints<ToolState>(readFileSync(statePath, 'utf8'))
    : { history: [] };
const writeState = (state: ToolState) => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, `${stringifyCanonical(state, 2)}\n`);
};

// ----- chain and API access -----

const bigintMax = (a: bigint, b: bigint) => (a > b ? a : b);

const delay = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));
const networkConfig = await fetchEnvNetworkConfig({
  env: { AGORIC_NET: agoricNet },
  fetch,
});
const walletUtils = await makeSmartWalletKit({ fetch, delay }, networkConfig);
const portfoliosPath = `${contract}.portfolios`;

const readPortfolioStatus = (key: string) =>
  walletUtils.readPublished(`${portfoliosPath}.${key}` as any) as Promise<
    PortfolioStatusView & {
      accountIdByChain: Record<string, string>;
      flowCount: number;
    }
  >;

const listPortfolioKeys = async (): Promise<`portfolio${number}`[]> => {
  const keys: string[] = await walletUtils.vstorage.keys(
    `published.${portfoliosPath}`,
  );
  return keys
    .filter(k => /^portfolio\d+$/.test(k))
    .sort((a, b) => Number(a.slice(9)) - Number(b.slice(9))) as any;
};

const alchemyApiKey = env.ALCHEMY_API_KEY;
if (!alchemyApiKey) {
  console.error('ALCHEMY_API_KEY is required');
  process.exit(EXIT.error);
}
/** Never print the API key, wherever an error might quote it. */
const redact = (text: string) =>
  text.split(alchemyApiKey).join('<ALCHEMY_API_KEY>');
const chainIds = CaipChainIds.mainnet as Record<string, CaipChainId>;
// The key goes in a header, not the URL, because errors quote the URL (as
// in YDS's alchemy-kit).
const rpcUrls = getEvmRpcMap('mainnet', '', 'https');
const providers = Object.fromEntries(
  Object.entries(rpcUrls).map(([caip, url]) => {
    const request = new FetchRequest(url);
    request.setHeader('Authorization', `Bearer ${alchemyApiKey}`);
    // A known network: no detection calls, and no retry loop on failure.
    const network = Network.from(Number(caip.split(':')[1]));
    return [
      caip,
      new JsonRpcProvider(request, network, { staticNetwork: true }),
    ];
  }),
) as Record<CaipChainId, JsonRpcProvider>;
const evmChains = Object.keys(BASE_FEE_LIMIT_WEI) as EvmChain[];
const evmTokenAddresses = getPoolTokenAddresses(axelarConfig);
const usdcTokenIds = UsdcTokenIds.mainnet as Record<string, string>;

const getJson = async <T>(path: string): Promise<T> => {
  const resp = await fetch(`${ydsUrl}/${path}`);
  if (!resp.ok) throw Error(`YDS ${path}: HTTP ${resp.status}`);
  return resp.json() as Promise<T>;
};

/**
 * Report a broadcast transaction to YDS for indexing, as the planner does.
 * Never throws: the submission goes on, and the result is recorded.
 */
const postYdsTransaction = async (txHash: string): Promise<boolean> => {
  const json = {
    txHash,
    chain: networkConfig.chainName,
    ymaxInstance: contract,
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const resp = await fetch(`${ydsUrl}/transactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(env.YDS_API_KEY && { 'x-resolver-auth-key': env.YDS_API_KEY }),
        },
        body: JSON.stringify(json),
      });
      if (resp.ok) {
        console.log(`Reported tx ${txHash} to YDS`);
        return true;
      }
      console.warn(
        `⚠️ YDS /transactions: HTTP ${resp.status} ${await resp.text()}`,
      );
      if (resp.status < 500) break; // not worth retrying
    } catch (err) {
      console.warn(`⚠️ YDS /transactions: ${err.message}`);
    }
    await delay(1_000 * attempt);
  }
  console.warn(
    `⚠️ Could not report tx ${txHash} to YDS; report it by hand:\n  curl -X POST ${ydsUrl}/transactions -H 'Content-Type: application/json' -d '${JSON.stringify(json)}'`,
  );
  return false;
};

const getMarkets = async (): Promise<Record<string, InstrumentMarket>> => {
  const { data } = await getJson<{
    data: { id: string; tvl?: number; liquidityUsd?: number }[];
  }>('instruments?includeAll=true');
  const toUusd = (usd: number | undefined) =>
    Number.isFinite(usd) && usd! >= 0
      ? BigInt(Math.floor(usd! * 1e6))
      : undefined;
  return Object.fromEntries(
    data.map(({ id, tvl, liquidityUsd }) => [
      id,
      { liquidityUusd: toUusd(liquidityUsd), tvlUusd: toUusd(tvl) },
    ]),
  );
};

const getChainConditions = async (): Promise<
  Record<string, ChainConditions>
> => {
  const { data: gasStates } = await getJson<{
    data: { chainName: string; current: { usdPerGasDenom: number | null } }[];
  }>('chains/gas');
  const entries = await Promise.all(
    evmChains.map(async chain => {
      const provider = providers[chainIds[chain]];
      const history = await provider.send('eth_feeHistory', [
        `0x${CURRENT_BASE_FEE_BLOCKS.toString(16)}`,
        'latest',
        // Median tip of each block, for the cost estimate.
        [50],
      ]);
      // The last entry is the next block's base fee; keep observed blocks.
      const fees = (history.baseFeePerGas as string[])
        .slice(0, CURRENT_BASE_FEE_BLOCKS)
        .map(x => BigInt(x));
      const currentWei = medianBigint(fees);
      // The gate looks at the base fee only, since that is what spikes, but
      // a step pays a tip too. Recent blocks' median tip and the node's
      // suggestion each come out far lower than the other on some chains
      // (Optimism, Avalanche), so take the larger: overestimating the cost
      // only leaves a little more dust.
      const tips = ((history.reward ?? []) as string[][]).map(r =>
        BigInt(r?.[0] ?? 0),
      );
      const suggestedTip = BigInt(
        await provider.send('eth_maxPriorityFeePerGas', []),
      );
      const priorityFeeWei = bigintMax(
        tips.length ? medianBigint(tips) : 0n,
        suggestedTip,
      );
      const usdPerDenom = gasStates.find(s => s.chainName === chain)?.current
        .usdPerGasDenom;
      if (!usdPerDenom) return undefined;
      let stepWei = (currentWei + priorityFeeWei) * GAS_UNITS_PER_WITHDRAW_STEP;
      if (OP_STACK_CHAINS.includes(chain)) {
        const data = `${GET_L1_FEE_UPPER_BOUND}${L1_FEE_TX_BYTES.toString(16).padStart(64, '0')}`;
        stepWei += BigInt(
          await provider.call({ to: OP_GAS_PRICE_ORACLE, data }),
        );
      }
      // wei * (USD / 1e18 wei) * 1e6 uusd/USD
      const uusdPerDenom = BigInt(Math.round(usdPerDenom * 1e6));
      const stepGasUusd = (stepWei * uusdPerDenom) / 10n ** 18n;
      return [
        chain,
        { gas: checkGas(chain, currentWei), priorityFeeWei, stepGasUusd },
      ] as const;
    }),
  );
  return Object.fromEntries(entries.filter(e => !!e));
};

/**
 * Balances of the portfolio's EVM positions, read on chain: principal ones to
 * plan, others to report.
 */
const getPrincipalBalances = async (
  status: Awaited<ReturnType<typeof readPortfolioStatus>>,
) => {
  const queries = status.positionKeys.flatMap(place => {
    const kind = classifyPosition(place);
    if (!kind || !evmChains.includes(kind.chain as EvmChain)) return [];
    const accountId = status.accountIdByChain[kind.chain];
    if (!accountId) return [];
    const { accountAddress } = parseAccountId(accountId as any);
    return [
      {
        place: place as any,
        chainName: kind.chain as any,
        address: accountAddress,
      },
    ];
  });
  // USDC held by the portfolio's accounts on EVM chains, for chain totals.
  for (const [chain, accountId] of Object.entries(status.accountIdByChain)) {
    if (!evmChains.includes(chain as EvmChain)) continue;
    const { accountAddress } = parseAccountId(accountId as any);
    queries.push({
      place: `@${chain}` as any,
      chainName: chain as any,
      address: accountAddress,
    });
  }
  if (!queries.length) return {};
  const { balances } = await getErc20Balances(queries, {
    evmTokenAddresses,
    chainNameToChainIdMap: chainIds as any,
    // Only `getProvider().call` paths are used; an HTTP provider suffices.
    evmProviders: Object.fromEntries(
      Object.entries(providers).map(([k, p]) => [k, { getProvider: () => p }]),
    ) as any,
  });
  return Object.fromEntries(
    balances.map(({ place, balance }) => [place, balance]),
  ) as Record<string, bigint | undefined>;
};

/** The chain an EVM owner is paid on: that of its `sourceAccountId`. */
const payoutChainOf = (sourceAccountId: string | undefined) => {
  if (!sourceAccountId) return undefined;
  const caip = sourceAccountId.split(':').slice(0, 2).join(':');
  const entry = Object.entries(chainIds).find(([_c, id]) => id === caip);
  return entry?.[0];
};

const planPortfolio = async (
  portfolioKey: `portfolio${number}`,
  markets: Record<string, InstrumentMarket>,
  chains: Record<string, ChainConditions>,
) => {
  const status = await readPortfolioStatus(portfolioKey);
  const balances = await getPrincipalBalances(status);
  return {
    status,
    plan: planPrincipalPhase({
      portfolioKey,
      status,
      balances,
      markets,
      chains,
      usdcTokenIds,
      payoutChain: payoutChainOf(status.sourceAccountId),
    }),
  };
};

const planAll = async () => {
  const [markets, chains] = await Promise.all([
    getMarkets(),
    getChainConditions(),
  ]);
  const keys = await listPortfolioKeys();
  const plans: PortfolioPhasePlan[] = [];
  const excluded: string[] = [];
  const failed: { portfolioKey: string; error: string }[] = [];
  for (const key of keys) {
    if (excludedKeys.has(key)) {
      excluded.push(key);
      continue;
    }
    try {
      plans.push((await planPortfolio(key, markets, chains)).plan);
    } catch (err) {
      const error = redact(err.message);
      console.warn(`⚠️ ${key}: ${error}`);
      failed.push({ portfolioKey: key, error });
    }
  }
  if (excluded.length) {
    console.log(`Excluded by ${excludeVar}: ${excluded.join(', ')}`);
  }
  return { markets, chains, plans, failed };
};

// ----- flow tracking -----

const readFlowState = async (ref: FlowRef): Promise<string | undefined> => {
  try {
    const flow: any = await walletUtils.readPublished(
      `${portfoliosPath}.${ref.portfolioKey}.flows.${ref.flowKey}` as any,
    );
    return flow?.state;
  } catch {
    return undefined;
  }
};

let cosmosClient: Promise<StargateClient> | undefined;
const getCosmosTx = async (txHash: string) => {
  cosmosClient ??= StargateClient.connect(networkConfig.rpcAddrs[0]);
  return (await cosmosClient).getTx(txHash);
};

/** Return an exit code if a wind-down flow blocks the next one. */
const checkLock = async (state: ToolState): Promise<number | undefined> => {
  const { inFlight } = state;
  if (!inFlight) return undefined;
  const flowState = await readFlowState(inFlight);
  const label = `${inFlight.portfolioKey}.${inFlight.flowKey} (${inFlight.phase}, tx ${inFlight.txHash ?? 'unknown'})`;
  if (flowState === 'done') {
    console.log(`✅ ${label} done`);
    state.history.push({ ...inFlight, outcome: 'done' });
    delete state.inFlight;
    writeState(state);
    return undefined;
  }
  if (flowState === 'fail') {
    console.log(`❌ ${label} FAILED. Investigate, then run ack-failure.`);
    return EXIT.refused;
  }
  if (flowState === undefined && inFlight.pending && inFlight.txHash) {
    // The hash was recorded before broadcasting: look it up.
    const tx = await getCosmosTx(inFlight.txHash).catch(() => undefined);
    if (tx && tx.code !== 0) {
      console.log(
        `❌ ${label}: tx failed on chain (code ${tx.code}); no flow started. Lock released.`,
      );
      state.history.push({
        ...inFlight,
        outcome: `failed on chain: ${tx.rawLog}`,
      });
      delete state.inFlight;
      writeState(state);
      return undefined;
    }
    if (tx) {
      console.log(
        `⏳ ${label}: tx included at height ${tx.height}; check the wallet result if the flow doesn't appear. Waiting.`,
      );
      return EXIT.waiting;
    }
  }
  if (flowState === undefined && inFlight.pending) {
    // The flow may still appear, or the submission may never have landed.
    // Don't guess: another submission could run concurrently with it.
    console.log(
      `❓ ${label}: outcome unknown (${inFlight.pending}), and the flow is not published. Check the planner wallet's transactions; wait, or run ack-failure once sure it was not sent.`,
    );
    return EXIT.refused;
  }
  console.log(`⏳ ${label} is ${flowState ?? 'not yet published'}; waiting.`);
  return EXIT.waiting;
};

// ----- output -----

const describePlan = (plan: PortfolioPhasePlan) => {
  const lines = [
    `${plan.portfolioKey}: move ${formatUsd(plan.moveUusd)} in ${plan.steps.length} step(s)${plan.ready ? '' : ' (busy)'}; paid on ${plan.payoutChain ?? 'no EVM chain'}`,
  ];
  for (const d of plan.decisions) {
    if (d.action === 'empty' || d.balanceUusd === 0n) continue;
    const bal = d.balanceUusd === undefined ? '?' : formatUsd(d.balanceUusd);
    const take =
      d.takeUusd !== undefined ? ` take ${formatUsd(d.takeUusd)}` : '';
    lines.push(
      `  ${d.action.padEnd(11)} ${d.place.padEnd(24)} ${bal}${take}${d.reason ? ` (${d.reason})` : ''}`,
    );
  }
  for (const f of plan.flags) lines.push(`  ⚠️ ${f}`);
  return lines.join('\n');
};

const describeChains = (chains: Record<string, ChainConditions>) =>
  Object.entries(chains)
    .map(
      ([chain, { gas, priorityFeeWei, stepGasUusd }]) =>
        `${gas.ok ? '🟢' : '🔴'} ${chain}: base fee ${formatGwei(gas.currentWei)} (limit ${formatGwei(gas.limitWei)}), tip ${formatGwei(priorityFeeWei ?? 0n)}, ~${formatUsd(stepGasUusd)}/step`,
    )
    .join('\n');

// ----- commands -----

const cmdReport = async (json: boolean) => {
  const { chains, plans, failed } = await planAll();
  const now = new Date().toISOString();
  mkdirSync(stateDir, { recursive: true });
  const file = join(
    stateDir,
    `report-principal-${now.replace(/[:.]/g, '-')}.json`,
  );
  writeFileSync(
    file,
    `${stringifyCanonical({ createdAt: now, contract, chains, plans, failed }, 2)}\n`,
  );
  if (json) {
    console.log(stringifyCanonical({ file, plans, failed }, 2));
    return EXIT.ok;
  }
  console.log(describeChains(chains));
  const totals = new Map<string, { count: number; uusd: bigint }>();
  for (const plan of plans) {
    for (const d of plan.decisions) {
      const t = totals.get(d.action) ?? { count: 0, uusd: 0n };
      t.count += 1;
      t.uusd += d.balanceUusd ?? 0n;
      totals.set(d.action, t);
    }
    if (plan.steps.length || plan.flags.length) console.log(describePlan(plan));
  }
  console.log('\nPositions by action:');
  for (const [action, { count, uusd }] of totals) {
    console.log(
      `  ${action.padEnd(11)} ${String(count).padStart(4)}  ${formatUsd(uusd)}`,
    );
  }
  if (failed.length) {
    console.log(
      `\n⚠️ Could not plan: ${failed.map(f => f.portfolioKey).join(', ')}`,
    );
  }
  console.log(`\nReport written to ${file}`);
  return EXIT.ok;
};

const cmdNext = async (only?: string) => {
  const state = readState();
  const locked = await checkLock(state);
  if (locked !== undefined) return locked;

  const { chains, plans, failed } = await planAll();
  console.log(describeChains(chains));
  // Smallest first, so that problems show up on small amounts.
  const target = only && (/^\d+$/.test(only) ? `portfolio${only}` : only);
  if (target) {
    const plan = plans.find(p => p.portfolioKey === target);
    if (!plan || !plan.ready || !plan.steps.length) {
      console.log(
        plan
          ? `${describePlan(plan)}\n\n${target} has nothing to send now.`
          : `${target} was not planned (unknown, excluded, or unreadable).`,
      );
      return EXIT.refused;
    }
  }
  const candidates = plans
    .filter(p => p.ready && p.steps.length)
    .filter(p => !target || p.portfolioKey === target)
    .sort((a, b) =>
      a.moveUusd < b.moveUusd ? -1 : a.moveUusd > b.moveUusd ? 1 : 0,
    );
  if (!candidates.length) {
    if (failed.length) {
      console.log(
        `Could not plan ${failed.map(f => f.portfolioKey).join(', ')}; the phase can't be called complete.`,
      );
      return EXIT.refused;
    }
    // Anything still to take, including exits on busy portfolios.
    const remaining = plans.filter(p =>
      p.decisions.some(
        d =>
          d.action === 'exit' ||
          d.action === 'chunk' ||
          d.action === 'deferred',
      ),
    );
    if (remaining.length) {
      const busy = remaining.filter(p => !p.ready).map(p => p.portfolioKey);
      console.log(
        `Nothing can be sent now; ${remaining.length} portfolio(s) still have principal positions${busy.length ? `, busy: ${busy.join(', ')}` : ''}. Run report.`,
      );
      return EXIT.waiting;
    }
    console.log('Phase complete: no principal positions left to exit.');
    return EXIT.done;
  }
  const plan = candidates[0];
  const gas = Object.fromEntries(
    [...new Set(plan.steps.map(s => s.dest.slice(1)))].map(chain => [
      chain,
      {
        currentWei: chains[chain].gas.currentWei,
        limitWei: chains[chain].gas.limitWei,
      },
    ]),
  );
  const submission: Submission = {
    version: SUBMISSION_VERSION,
    contract,
    phase: 'principal',
    createdAt: new Date().toISOString(),
    plan,
    gas,
  };
  const digest = digestOf(submission);
  const dir = join(stateDir, 'submissions');
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `${submission.createdAt.replace(/[:.]/g, '-')}-${plan.portfolioKey}-principal.json`,
  );
  writeFileSync(file, `${stringifyCanonical(submission, 2)}\n`);
  console.log(`\n${describePlan(plan)}`);
  const othersReady = plans.filter(
    p => p.ready && p.steps.length && p !== plan,
  ).length;
  console.log(`\n${othersReady} other portfolio(s) ready.`);
  console.log(`\nSubmission: ${file}\nDigest:     ${digest}`);
  console.log(
    `\nTo send it, within ${SUBMISSION_MAX_AGE_MS / 60_000} minutes:\n  ./scripts/wind-down-tool.ts submit ${file} --confirm ${digest}`,
  );
  return EXIT.ok;
};

const cmdSubmit = async (
  file: string,
  confirm: string | undefined,
  dryRun: boolean,
) => {
  const submission = parseWithBigints<Submission>(readFileSync(file, 'utf8'));
  const digest = digestOf(submission);
  if (confirm !== digest) {
    console.log(
      `Refused: --confirm must be the digest of ${file}, ${digest}. Review the file first.`,
    );
    return EXIT.refused;
  }
  if (submission.contract !== contract) {
    console.log(
      `Refused: the submission is for ${submission.contract}, not ${contract}.`,
    );
    return EXIT.refused;
  }
  const age = Date.now() - Date.parse(submission.createdAt);
  if (!(age >= 0 && age <= SUBMISSION_MAX_AGE_MS)) {
    console.log(
      `Refused: the submission is ${Math.round(age / 60_000)} minutes old. Run next again.`,
    );
    return EXIT.refused;
  }
  const state = readState();
  const locked = await checkLock(state);
  if (locked !== undefined) return locked;

  const confirmed = submission.plan;
  if (excludedKeys.has(confirmed.portfolioKey)) {
    console.log(
      `Refused: ${confirmed.portfolioKey} is excluded by ${excludeVar}.`,
    );
    return EXIT.refused;
  }
  const [markets, chains] = await Promise.all([
    getMarkets(),
    getChainConditions(),
  ]);
  const { status, plan: fresh } = await planPortfolio(
    confirmed.portfolioKey,
    markets,
    chains,
  );
  const problems = compareWithConfirmed(confirmed, fresh);
  if (problems.length) {
    console.log(
      `Refused: ${confirmed.portfolioKey} changed since review:\n  ${problems.join('\n  ')}\nRun next again.`,
    );
    return EXIT.refused;
  }

  const { USDC, BLD } = walletUtils.agoricNames.brand as unknown as Record<
    string,
    Brand<'nat'>
  >;
  const steps = fresh.steps.map(({ amount, fee, ...rest }) => ({
    ...rest,
    amount: AmountMath.make(USDC, amount),
    fee: AmountMath.make(BLD, fee),
  }));
  const observations = {
    balances: {},
    instrumentTvls: {},
    holdings: fresh.holdings,
  };
  const args = [
    fresh.portfolioId,
    fresh.syncState,
    fresh.type,
    steps,
    observations,
  ] as const;
  if (dryRun) {
    console.log('Dry run; would send startWindDown with:');
    console.log(stringifyCanonical({ args }, 2));
    return EXIT.ok;
  }

  const mnemonic =
    env.MNEMONIC ||
    (console.error('MNEMONIC is required to submit'), process.exit(EXIT.error));
  const { address, client } = await makeStargateClientKit(mnemonic, {
    connectWithSigner: SigningStargateClient.connectWithSigner,
    rpcAddr: networkConfig.rpcAddrs[0],
  });
  console.log(`Signing as ${address}`);
  const flowKey = `flow${status.flowCount + 1}` as const;
  // Take the lock before signing: if anything below fails, the flow may
  // still have started, and the next submission must not run alongside it.
  const inFlight: FlowRef = {
    portfolioKey: fresh.portfolioKey,
    flowKey,
    phase: submission.phase,
    digest,
    submittedAt: new Date().toISOString(),
    pending: 'signing',
  };
  state.inFlight = inFlight;
  writeState(state);
  /** The lock is released: the submission can never have started a flow. */
  const release = (outcome: string) => {
    state.history.push({ ...inFlight, pending: undefined, outcome } as any);
    delete state.inFlight;
    writeState(state);
  };

  // Sign first, so that the hash is recorded and reported to YDS even if the
  // broadcast outcome is unknown. Only a CheckTx rejection skips the report.
  const fee = { gas: '400000', amount: [{ denom: 'ubld', amount: '10000' }] };
  const sendBridgeAction = async (action: any) => {
    const msg = {
      typeUrl: MsgWalletSpendAction.typeUrl,
      value: MsgWalletSpendAction.fromPartial({
        owner: toAccAddress(address),
        spendAction: JSON.stringify(
          walletUtils.marshaller.toCapData(harden(action)),
        ),
      }),
    };
    const { txHash, tx } = await signThenBroadcast({
      // Fetches the account's current sequence, shared with the planner.
      sign: async () =>
        TxRaw.encode(await client.sign(address, [msg], fee, '')).finish(),
      broadcastSync: txBytes => client.broadcastTxSync(txBytes),
      isCheckTxRejection: err => err instanceof BroadcastTxError,
      getTx: async hash => {
        const found = await client.getTx(hash);
        return (
          found && {
            code: found.code,
            height: found.height,
            rawLog: found.rawLog,
          }
        );
      },
      onSigned: hash => {
        inFlight.txHash = hash;
        inFlight.pending = 'broadcasting';
        writeState(state);
        console.log(`Signed tx ${hash}`);
      },
      onBroadcast: async hash => {
        inFlight.pending = 'awaiting inclusion';
        inFlight.ydsPosted = await postYdsTransaction(hash);
        writeState(state);
      },
      delay,
    });
    return { code: tx.code, height: tx.height, transactionHash: txHash };
  };
  // The planner service shares this wallet: only our invocation counts.
  let invocationId: string | undefined;
  let invocationErrorSeen = false;
  const getLastUpdate = async () => {
    const update: any = await walletUtils.getLastUpdate(address);
    if (
      update?.updated === 'invocation' &&
      update.id === invocationId &&
      update.error
    ) {
      invocationErrorSeen = true;
    }
    return update;
  };
  const walletStore = reflectWalletStore(
    { sendBridgeAction, query: { getLastUpdate } } as any,
    { setTimeout, makeNonce: makeNowISO(Date.now), sendOnly: true },
  );
  const planner = walletStore.get<PortfolioPlanner>('planner');
  let tx;
  try {
    let id;
    ({ id, tx } = await (planner as any).startWindDown(...args));
    invocationId = id;
    inFlight.pending = 'awaiting the wallet result';
    writeState(state);
    // A published error means startWindDown threw: its checks all run before
    // it starts a flow, so no flow exists.
    await getInvocationUpdate(id, getLastUpdate, {
      setTimeout,
      // Its default logs every retry and unrelated wallet updates.
      log: () => {},
    });
  } catch (err) {
    const message = redact(err.message);
    if (err instanceof TxOutcomeError && err.outcome === 'never') {
      release(`not sent: ${message}`);
      console.log(
        `❌ ${fresh.portfolioKey}: tx ${err.txHash} ${message}. Lock released.`,
      );
      return EXIT.refused;
    }
    if (invocationErrorSeen && tx) {
      release(`startWindDown threw: ${message}`);
      console.log(
        `❌ ${fresh.portfolioKey}: startWindDown threw in tx ${tx.transactionHash}: ${message}. No flow started; lock released.`,
      );
      return EXIT.refused;
    }
    inFlight.pending = `outcome unknown: ${message}`;
    writeState(state);
    const hash = err instanceof TxOutcomeError ? err.txHash : inFlight.txHash;
    console.log(
      `❓ ${fresh.portfolioKey}.${flowKey}: ${inFlight.pending}\nTx ${hash ?? '(unsigned)'} may or may not have landed; the lock stays until the flow is published or ack-failure is run.`,
    );
    return EXIT.refused;
  }
  delete inFlight.pending;
  writeState(state);
  const after = await readPortfolioStatus(fresh.portfolioKey);
  if (after.flowCount !== status.flowCount + 1) {
    console.log(
      `⚠️ expected flowCount ${status.flowCount + 1}, saw ${after.flowCount}; check ${statePath}`,
    );
  }
  console.log(
    `Sent ${fresh.portfolioKey}.${flowKey} in tx ${tx.transactionHash}`,
  );
  return EXIT.ok;
};

const cmdStatus = async () => {
  const state = readState();
  if (!state.inFlight) {
    console.log(`No flow in flight. ${state.history.length} in history.`);
    return EXIT.ok;
  }
  return (await checkLock(state)) ?? EXIT.ok;
};

const cmdAckFailure = () => {
  const state = readState();
  if (!state.inFlight) {
    console.log('No flow in flight.');
    return EXIT.ok;
  }
  state.history.push({
    ...state.inFlight,
    outcome: state.inFlight.pending
      ? `cleared by ack-failure (${state.inFlight.pending})`
      : 'cleared by ack-failure',
  });
  delete state.inFlight;
  writeState(state);
  console.log('Cleared.');
  return EXIT.ok;
};

const { positionals, values } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    confirm: { type: 'string' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
    portfolio: { type: 'string' },
  },
});
const [command, ...rest] = positionals;
const run = async (): Promise<number> => {
  switch (command) {
    case 'report':
      return cmdReport(!!values.json);
    case 'next':
      return cmdNext(values.portfolio);
    case 'submit':
      if (rest.length !== 1) break;
      return cmdSubmit(rest[0], values.confirm, !!values['dry-run']);
    case 'status':
      return cmdStatus();
    case 'ack-failure':
      return cmdAckFailure();
    default:
  }
  console.error(usage);
  return EXIT.error;
};
run().then(
  code => process.exit(code),
  err => {
    console.error(redact(String(err?.stack ?? err)));
    process.exit(EXIT.error);
  },
);
