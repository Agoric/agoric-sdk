#!/usr/bin/env -S node --import ts-blank-space/register
/* global process */
/**
 * @file Generate and submit ymax wind-down flows, one at a time (AGO-1813).
 *
 * Commands (see `usage` below):
 *
 * - `report`: plan the phase for every portfolio, read-only, and write it out.
 *
 * Phases run across all portfolios one after the other. So far there is one,
 * `exit`: take every exitable position (Aave, Compound, Morpho) into the
 * account on its own chain, in one flow per portfolio.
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
import { BroadcastTxError, SigningStargateClient } from '@cosmjs/stargate';
import { toAccAddress } from '@cosmjs/stargate/build/queryclient/utils.js';
import { Contract, FetchRequest, JsonRpcProvider, Network } from 'ethers';

import {
  fetchEnvNetworkConfig,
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
  planExitPhase,
  type ShareHolding,
  type ChainConditions,
  type InstrumentMarket,
  type PortfolioPhasePlan,
  type PortfolioStatusView,
} from '../src/wind-down-tool/exit-phase.ts';
import {
  judgeActivity,
  type ActivityLookup,
} from '../src/wind-down-tool/activity.ts';
import {
  signThenBroadcast,
  TxRejectedError,
} from '../src/wind-down-tool/broadcast.ts';
import {
  compareWithConfirmed,
  digestOf,
  parseWithBigints,
  stringifyCanonical,
  SUBMISSION_MAX_AGE_MS,
  SUBMISSION_VERSION,
  WIND_DOWN_PHASES,
  type WindDownPhase,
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

  report [--phase <p>] [--json]        plan every portfolio (read-only)
  next [--phase <p>] [--portfolio <id>]
                                       write the next submission file
                                       (the smallest ready one, or <id>)
  submit <file> --confirm <digest> [--dry-run]
  status                               show the flow in flight
  ack-failure                          clear a failed or unknown submission

Phases (--phase, for report and next; submit reads it from the file):
  exit  take every Aave, Compound and Morpho position into the account on
        its own chain, in one flow per portfolio (default)`;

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

/** A submission, from signing until YDS says how it ended. */
type FlowRef = {
  portfolioKey: `portfolio${number}`;
  phase: string;
  digest: string;
  submittedAt: string;
  /** Recorded once signed, before broadcasting. */
  txHash?: string;
  /** Whether the hash was reported to YDS for indexing. */
  ydsPosted?: boolean;
  /** Set if the broadcast outcome was unknown at the time. */
  broadcastError?: string;
  /** The flow it started, as YDS reports it. */
  flowKey?: string;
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

const ERC4626_SHARES_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function previewRedeem(uint256 shares) view returns (uint256)',
];

/**
 * The portfolio's Morpho vault shares, read on chain, with what redeeming
 * them would pay now. Unreadable positions are left out (and deferred).
 */
const getShareHoldings = async (
  status: Awaited<ReturnType<typeof readPortfolioStatus>>,
): Promise<Record<string, ShareHolding>> => {
  const entries = await Promise.all(
    status.positionKeys.map(async place => {
      const kind = classifyPosition(place);
      if (kind?.exit !== 'shares') return undefined;
      const accountId = status.accountIdByChain[kind.chain];
      const vault = evmTokenAddresses[place as keyof typeof evmTokenAddresses];
      const provider = providers[chainIds[kind.chain]];
      if (!accountId || !vault || !provider) return undefined;
      const { accountAddress } = parseAccountId(accountId as any);
      try {
        const vaultContract = new Contract(vault, ERC4626_SHARES_ABI, provider);
        const shares: bigint = await vaultContract.balanceOf(accountAddress);
        const valueUusd: bigint =
          shares > 0n ? await vaultContract.previewRedeem(shares) : 0n;
        return [place, { shares, valueUusd, tokenId: vault }] as const;
      } catch (err) {
        console.warn(`⚠️ ${place}: ${redact(err.message)}`);
        return undefined;
      }
    }),
  );
  return Object.fromEntries(entries.filter(e => !!e));
};

const planPortfolio = async (
  portfolioKey: `portfolio${number}`,
  markets: Record<string, InstrumentMarket>,
  chains: Record<string, ChainConditions>,
) => {
  const status = await readPortfolioStatus(portfolioKey);
  const balances = { ...(await getPrincipalBalances(status)) };
  const shareHoldings = await getShareHoldings(status);
  for (const [place, { valueUusd }] of Object.entries(shareHoldings)) {
    // What redeeming pays, rather than the vault's nominal asset value.
    balances[place] = valueUusd;
  }
  return {
    status,
    plan: planExitPhase({
      portfolioKey,
      status,
      balances,
      markets,
      chains,
      usdcTokenIds,
      payoutChain: payoutChainOf(status.sourceAccountId),
      shareHoldings,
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

/** YDS's view of a submission, by its tx hash (see judgeActivity). */
const lookUpActivity = async (ref: FlowRef): Promise<ActivityLookup> => {
  try {
    const resp = await fetch(
      `${ydsUrl}/portfolios/${ref.portfolioKey}/activity/${ref.txHash}`,
    );
    return { status: resp.status, body: await resp.json().catch(() => {}) };
  } catch (err) {
    return { status: 0, body: { error: err.message } };
  }
};

/**
 * Return an exit code if a wind-down submission blocks the next one. YDS
 * says how a broadcast submission ended; nothing else is consulted.
 */
const checkLock = async (state: ToolState): Promise<number | undefined> => {
  const { inFlight } = state;
  if (!inFlight) return undefined;
  const release = (outcome: string) => {
    state.history.push({ ...inFlight, outcome });
    delete state.inFlight;
    writeState(state);
  };
  const label = `${inFlight.portfolioKey} (${inFlight.phase}, tx ${inFlight.txHash ?? 'unsigned'})`;
  if (!inFlight.txHash) {
    // The tool stopped between taking the lock and recording the signed
    // hash: nothing was broadcast by this tool.
    console.log(
      `❓ ${label}: no transaction was recorded. Check the planner wallet's transactions, then run ack-failure.`,
    );
    return EXIT.refused;
  }
  if (!inFlight.ydsPosted) {
    inFlight.ydsPosted = await postYdsTransaction(inFlight.txHash);
    writeState(state);
  }
  const ageMs = Date.now() - Date.parse(inFlight.submittedAt);
  const verdict = judgeActivity(await lookUpActivity(inFlight), ageMs);
  if ('flowKey' in verdict && verdict.flowKey && !inFlight.flowKey) {
    inFlight.flowKey = verdict.flowKey;
    writeState(state);
  }
  const flowLabel = inFlight.flowKey ? `${label} ${inFlight.flowKey}` : label;
  switch (verdict.kind) {
    case 'done':
      console.log(`✅ ${flowLabel} done`);
      release('done');
      return undefined;
    case 'never':
      console.log(
        `❌ ${flowLabel} ${verdict.reason}. No flow started; lock released.`,
      );
      release(verdict.reason);
      return undefined;
    case 'attention':
      console.log(
        `❌ ${flowLabel}: ${verdict.reason}. Investigate, then run ack-failure.`,
      );
      return EXIT.refused;
    default:
      console.log(`⏳ ${flowLabel}: ${verdict.reason}; waiting.`);
      return EXIT.waiting;
  }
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

const cmdReport = async (phase: WindDownPhase, json: boolean) => {
  const { chains, plans, failed } = await planAll();
  const now = new Date().toISOString();
  mkdirSync(stateDir, { recursive: true });
  const file = join(
    stateDir,
    `report-${phase}-${now.replace(/[:.]/g, '-')}.json`,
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

/** Plan only the given portfolio: nothing else needs replanning. */
const pickTarget = async (target: `portfolio${number}`) => {
  if (excludedKeys.has(target)) {
    console.log(`${target} is excluded by ${excludeVar}.`);
    return EXIT.refused;
  }
  const [markets, chains] = await Promise.all([
    getMarkets(),
    getChainConditions(),
  ]);
  console.log(describeChains(chains));
  let plan: PortfolioPhasePlan;
  try {
    ({ plan } = await planPortfolio(target, markets, chains));
  } catch (err) {
    console.log(`Could not plan ${target}: ${redact(err.message)}`);
    return EXIT.refused;
  }
  if (!plan.ready || !plan.steps.length) {
    console.log(`${describePlan(plan)}\n\n${target} has nothing to send now.`);
    return EXIT.refused;
  }
  return { plan, chains, othersReady: undefined };
};

/** Plan every portfolio and pick the smallest ready one. */
const pickSmallest = async (phase: WindDownPhase) => {
  const { chains, plans, failed } = await planAll();
  console.log(describeChains(chains));
  // Smallest first, so that problems show up on small amounts.
  const candidates = plans
    .filter(p => p.ready && p.steps.length)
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
        `Nothing can be sent now; ${remaining.length} portfolio(s) still have positions to exit${busy.length ? `, busy: ${busy.join(', ')}` : ''}. Run report.`,
      );
      return EXIT.waiting;
    }
    console.log(`Phase ${phase} complete: no positions left to exit.`);
    return EXIT.done;
  }
  return {
    plan: candidates[0],
    chains,
    othersReady: candidates.length - 1,
  };
};

const cmdNext = async (phase: WindDownPhase, only?: string) => {
  const state = readState();
  const locked = await checkLock(state);
  if (locked !== undefined) return locked;

  const target = only && (/^\d+$/.test(only) ? `portfolio${only}` : only);
  const picked = target
    ? await pickTarget(target as `portfolio${number}`)
    : await pickSmallest(phase);
  if (typeof picked === 'number') return picked;
  const { plan, chains, othersReady } = picked;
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
    phase,
    createdAt: new Date().toISOString(),
    plan,
    gas,
  };
  const digest = digestOf(submission);
  const dir = join(stateDir, 'submissions');
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `${submission.createdAt.replace(/[:.]/g, '-')}-${plan.portfolioKey}-${phase}.json`,
  );
  writeFileSync(file, `${stringifyCanonical(submission, 2)}\n`);
  console.log(`\n${describePlan(plan)}`);
  if (othersReady !== undefined) {
    console.log(`\n${othersReady} other portfolio(s) ready.`);
  }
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
  const { plan: fresh } = await planPortfolio(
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
  // Independent exits run in parallel (see PortfolioPhasePlan.order).
  const plan = fresh.order ? { flow: steps, order: fresh.order } : steps;
  const args = [
    fresh.portfolioId,
    fresh.syncState,
    fresh.type,
    plan,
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
  // Take the lock before signing: once broadcast, the next submission must
  // wait until YDS says how this one ended.
  const inFlight: FlowRef = {
    portfolioKey: fresh.portfolioKey,
    phase: submission.phase,
    digest,
    submittedAt: new Date().toISOString(),
  };
  state.inFlight = inFlight;
  writeState(state);

  // Sign first, so that the hash is recorded and reported to YDS even if the
  // broadcast outcome is unknown. Only a CheckTx rejection skips the report.
  const fee = { gas: '400000', amount: [{ denom: 'ubld', amount: '10000' }] };
  let broadcastError: unknown;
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
    const result = await signThenBroadcast({
      // Fetches the account's current sequence, shared with the planner.
      sign: async () =>
        TxRaw.encode(await client.sign(address, [msg], fee, '')).finish(),
      broadcastSync: txBytes => client.broadcastTxSync(txBytes),
      isCheckTxRejection: err => err instanceof BroadcastTxError,
      onSigned: hash => {
        inFlight.txHash = hash;
        writeState(state);
        console.log(`Signed tx ${hash}`);
      },
      onBroadcast: async hash => {
        inFlight.ydsPosted = await postYdsTransaction(hash);
        writeState(state);
      },
    });
    ({ broadcastError } = result);
    // Not a delivery result: YDS reports how the transaction ended.
    return { code: 0, transactionHash: result.txHash };
  };
  const walletStore = reflectWalletStore(
    { sendBridgeAction, query: {} } as any,
    { setTimeout, makeNonce: makeNowISO(Date.now), sendOnly: true },
  );
  const planner = walletStore.get<PortfolioPlanner>('planner');
  try {
    await (planner as any).startWindDown(...args);
  } catch (err) {
    const message = redact(err.message);
    if (err instanceof TxRejectedError || !inFlight.txHash) {
      // Rejected by CheckTx, or failed before anything was signed.
      state.history.push({ ...inFlight, outcome: `not sent: ${message}` });
      delete state.inFlight;
      writeState(state);
      console.log(
        `❌ ${fresh.portfolioKey}: not sent: ${message}. Lock released.`,
      );
      return EXIT.refused;
    }
    throw err;
  }
  if (broadcastError) {
    inFlight.broadcastError = redact(
      (broadcastError as Error).message ?? String(broadcastError),
    );
    writeState(state);
    console.log(
      `❓ Broadcast outcome unknown (${inFlight.broadcastError}); YDS will tell. The lock stays until it does.`,
    );
  }
  console.log(
    `Sent ${fresh.portfolioKey} in tx ${inFlight.txHash}. Follow it with status.`,
  );
  return EXIT.ok;
};

const cmdStatus = async () => {
  const state = readState();
  if (!state.inFlight) {
    console.log(`No submission in flight. ${state.history.length} in history.`);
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
    outcome: 'cleared by ack-failure',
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
    phase: { type: 'string', default: 'exit' },
  },
});
const [command, ...rest] = positionals;
const run = async (): Promise<number> => {
  const phase = values.phase as WindDownPhase;
  if (!WIND_DOWN_PHASES.includes(phase)) {
    console.error(
      `--phase must be one of ${WIND_DOWN_PHASES.join(', ')}, not ${phase}`,
    );
    return EXIT.error;
  }
  switch (command) {
    case 'report':
      return cmdReport(phase, !!values.json);
    case 'next':
      return cmdNext(phase, values.portfolio);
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
