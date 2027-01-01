#!/usr/bin/env -S node --import ts-blank-space/register
/* global process */
/**
 * @file Generate and submit ymax wind-down flows, one at a time, except that
 * payouts of different portfolios may overlap with `--max-in-flight` (AGO-1813).
 *
 * Commands (see `usage` below):
 *
 * - `report`: plan the phase for every portfolio, read-only, and write it out.
 *
 * Phases run across all portfolios one after the other: `exit` takes every
 * exitable position (Aave, Compound, Morpho) into the account on its own
 * chain, then `claim` claims the accounts' Merkl rewards, then `swap` swaps
 * the reward tokens to USDC through 1inch, then `withdraw` pays the USDC out
 * to EVM owners, or for cosmos-owned portfolios to the contract's recovery
 * account, if it has one; one flow per portfolio.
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
 * CONTRACT_INSTANCE (ymax0 | ymax1), ALCHEMY_API_KEY,
 * MNEMONIC_YMAX0 / MNEMONIC_YMAX1 (submit only: the instance's planner wallet,
 * checked against its known address on mainnet),
 * ONE_INCH_KEY (claim phase: prices reward tokens; swap phase: quotes swaps),
 * COINGECKO_API_KEY (swap phase, optional: reference prices; without a
 * working key, CoinGecko's keyless API is used),
 * AGORIC_NET (default main), YDS_URL (default per instance), STATE_DIR,
 * NOBLE_REST (withdraw phase: comma-separated Noble REST endpoints),
 * EXCLUDE_PORTFOLIOS_YMAX0 / EXCLUDE_PORTFOLIOS_YMAX1 (comma-separated ids to
 * leave alone, except in the reward phases).
 * The withdraw phase also reads ONE_INCH_KEY and CoinGecko, to tell which
 * reward tokens are left.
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
import { PROD_NETWORK } from '@agoric/portfolio-api/src/network/prod-network.js';
import { axelarConfig } from '@aglocal/portfolio-deploy/src/axelar-configs.js';
import type { PortfolioPlanner } from '@aglocal/portfolio-contract/src/planner.exo.ts';

import { makeConcurrencyLimiter } from '../src/concurrency-limiter.ts';
import { getErc20Balances, getPoolTokenAddresses } from '../src/evm-utils.ts';
import type { EvmChain } from '../src/pending-tx-manager.ts';
import { getEvmRpcMap } from '../src/support.ts';
import { makeNowISO } from '../src/utils.ts';
import {
  BASE_FEE_LIMIT_WEI,
  BASE_FEE_LOW_WEI,
  CURRENT_BASE_FEE_BLOCKS,
  checkGas,
  formatGwei,
  medianBigint,
} from '../src/wind-down-tool/gas-gate.ts';
import {
  allowRunningFlows,
  atExpectedGas,
  classifyPosition,
  DEFAULT_THRESHOLDS,
  DUST_OVERRIDE_THRESHOLDS,
  formatUsd,
  MAX_OVERRIDE_STEP_GAS_UUSD,
  MAX_OVERRIDE_STEP_GAS_CEILING_UUSD,
  planExitPhase,
  type WindDownThresholds,
  type ShareHolding,
  type ChainConditions,
  type InstrumentMarket,
  type PortfolioPhasePlan,
  type PortfolioStatusView,
} from '../src/wind-down-tool/exit-phase.ts';
import {
  planClaimPhase,
  type MerklEntitlement,
  type MerklRootState,
} from '../src/wind-down-tool/claim-phase.ts';
import {
  makeSwapInstructions,
  MAX_PRICE_AGE_MS,
  MAX_PRICE_GAP_BPS,
  MAX_PRICE_GAP_OVERRIDE_BPS,
  planSwapPhase,
  swapCandidates,
  swapDust,
  swapKey,
  type OneInchSwapResponse,
  type RewardTokenBalance,
  type SwapQuote,
} from '../src/wind-down-tool/swap-phase.ts';
import { planWithdrawPhase } from '../src/wind-down-tool/withdraw-phase.ts';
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
  stepChains,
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

/** Agoric tx gas: at least what the planner uses, at its price. */
const MIN_AGORIC_GAS = 400_000;
const UBLD_PER_GAS = 0.025;

/**
 * Each instance's planner wallet on mainnet. The wallet's `planner` entry is
 * the only link to the contract, so a signer for the wrong instance would act
 * on the other instance's portfolio of the same id.
 */
const MAINNET_PLANNER_ADDRESS = harden({
  ymax0: 'agoric1y3e3mlnrkuh6j2qcnlrtap42j8mzw240vwr74j',
  ymax1: 'agoric1xdfll34ky0exc78zzaf6vf44a2udngk9aetxau',
});

const EXIT = { ok: 0, error: 1, waiting: 2, done: 3, refused: 4 } as const;

const usage = `Usage: ./scripts/wind-down-tool.ts <command> [options]

  report [--phase <p>] [--json]        plan every portfolio (read-only)
  next [--phase <p>] [--portfolio <id> [--dust-override [--max-step-gas <usd>]]
       [--slippage-override <bps>] [--allow-non-cash]
       [--allow-running <flowN,...>] [--max-in-flight <n>]]
                                       write the next submission file
                                       (the smallest ready one, or <id>);
                                       --dust-override, for testing, acts
                                       on any amount above the dust epsilon,
                                       only on chains where a step's gas
                                       costs at most $0.05, or at most
                                       --max-step-gas (up to $1);
                                       --slippage-override, for testing
                                       swaps, accepts a 1inch quote up to
                                       <bps> below the reference price
                                       (default 200, at most 9000);
                                       --allow-non-cash pays out a
                                       portfolio that still holds
                                       positions or reward tokens;
                                       --allow-running starts beside
                                       these running flows, known to be
                                       stuck (any other still blocks);
                                       --max-in-flight, withdraw phase
                                       only, lets up to <n> payouts of
                                       different portfolios run at once
  submit <file> --confirm <digest> [--dry-run]
  status                               show the flows in flight
  ack-failure [--portfolio <id>]       clear a failed or unknown submission
                                       (name it when several are in flight)

Phases (--phase, for report and next; submit reads it from the file):
  exit  take every Aave, Compound and Morpho position into the account on
        its own chain, in one flow per portfolio (default)
  claim claim the Merkl rewards of every EVM account that are worth it,
        once the distributor's root includes them
  swap  swap the reward tokens the accounts hold to USDC through 1inch,
        within 2% of their CoinGecko price
  withdraw
        pay the USDC in the EVM accounts out to the EVM owner, on the chain
        the portfolio was opened from, moving other chains' USDC there by
        CCTPv2 in the same flow, and Agoric's and Noble's USDC through
        Noble by CCTP (at least 1 USDC);
        a cosmos-owned portfolio is paid to the contract's recovery account
        instead, on its chain, if the contract has one`;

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

/**
 * Portfolios whose positions and funds are left alone, per contract, e.g.
 * `83,109,119`. Reward phases still act on them: claiming only adds to the
 * account.
 */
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
/** Phases that only collect rewards, so ignore the exclusions. */
const REWARD_PHASES: readonly WindDownPhase[] = ['claim', 'swap'];
const isExcluded = (phase: WindDownPhase, key: string) =>
  !REWARD_PHASES.includes(phase) && excludedKeys.has(key);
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
  /**
   * Submissions whose outcome YDS hasn't reported yet: at most one, except
   * in the withdraw phase with `--max-in-flight`, at most one per portfolio.
   */
  inFlight: FlowRef[];
  /** `settledAt`: when the tool saw how it ended. */
  history: (FlowRef & { outcome: string; settledAt?: string })[];
};

/** Withdraws only touch the portfolio's own accounts: they may overlap. */
const CONCURRENT_PHASES: readonly WindDownPhase[] = ['withdraw'];
const MAX_IN_FLIGHT_CEILING = 20;

const readState = (): ToolState => {
  if (!existsSync(statePath)) return { inFlight: [], history: [] };
  const state = parseWithBigints<
    Omit<ToolState, 'inFlight'> & { inFlight?: FlowRef | FlowRef[] }
  >(readFileSync(statePath, 'utf8'));
  // Before concurrent withdraws, `inFlight` was a single submission.
  const { inFlight } = state;
  return {
    ...state,
    inFlight: Array.isArray(inFlight) ? inFlight : inFlight ? [inFlight] : [],
  };
};
const writeState = (state: ToolState) => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, `${stringifyCanonical(state, 2)}\n`);
};

// ----- chain and API access -----

const bigintMax = (a: bigint, b: bigint) => (a > b ? a : b);

/**
 * Space calls to a rate-limited API at least `ms` apart, also when
 * portfolios are planned concurrently: each caller reserves the next slot
 * before waiting for it.
 */
const makeSpacer = (ms: number) => {
  let nextAt = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, nextAt);
    nextAt = at + ms;
    if (at > now) await delay(at - now);
  };
};

/** How many portfolios to plan at once in `report` and `next`. */
const PLAN_CONCURRENCY = 8;

const delay = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));
const networkConfig = await fetchEnvNetworkConfig({
  env: { AGORIC_NET: agoricNet },
  fetch,
});
const walletUtils = await makeSmartWalletKit({ fetch, delay }, networkConfig);
const portfoliosPath = `${contract}.portfolios`;

/** The Agoric RPC node rate-limits vstorage queries. */
const VSTORAGE_SPACING_MS = 100;
const vstorageSlot = makeSpacer(VSTORAGE_SPACING_MS);

const readPortfolioStatus = async (key: string) => {
  for (let attempt = 1; ; attempt += 1) {
    await vstorageSlot();
    try {
      return (await walletUtils.readPublished(
        `${portfoliosPath}.${key}` as any,
      )) as PortfolioStatusView & {
        accountIdByChain: Record<string, string>;
        flowCount: number;
      };
    } catch (err) {
      if (attempt >= 5 || !/HTTP 429/.test(String(err?.message))) throw err;
      await delay(2_000 * attempt);
    }
  }
};

let recoveryAccountP: Promise<string | undefined> | undefined;
/**
 * The account the contract pays for a portfolio without an EVM owner
 * (`windDownRecoveryAccount`, AGO-1851), if it has one. Read once per run.
 */
const getRecoveryAccountId = () => {
  recoveryAccountP ??= (async () => {
    await vstorageSlot();
    const record = (await walletUtils.readPublished(contract as any)) as {
      windDownRecoveryAccount?: string;
    };
    return record.windDownRecoveryAccount;
  })();
  return recoveryAccountP;
};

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
const oneInchKey = env.ONE_INCH_KEY;
/** Never print an API key, wherever an error might quote it. */
const redact = (text: string) => {
  let out = text.split(alchemyApiKey).join('<ALCHEMY_API_KEY>');
  if (oneInchKey) out = out.split(oneInchKey).join('<ONE_INCH_KEY>');
  return out;
};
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

/**
 * The chain a payee is paid on: that of its account, the EVM owner's
 * `sourceAccountId` or the recovery account.
 */
const payoutChainOf = (payeeAccountId: string | undefined) => {
  if (!payeeAccountId) return undefined;
  const caip = payeeAccountId.split(':').slice(0, 2).join(':');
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

// ----- Merkl rewards (claim phase) -----

const MERKL_API = 'https://api.merkl.xyz';
const MERKL_DISTRIBUTOR_ABI = [
  'function getMerkleRoot() view returns (bytes32)',
  'function claimed(address user, address token) view returns (uint208 amount, uint48 timestamp, bytes32 merkleRoot)',
  'function endOfDisputePeriod() view returns (uint48)',
  'function disputePeriod() view returns (uint48)',
  'function claim(address[] users, address[] tokens, uint256[] amounts, bytes32[][] proofs)',
];
/** The distributor's dispute period is counted in these, as are its roots. */
const MERKL_EPOCH_MS = 3_600_000;
const ONE_INCH_API = 'https://api.1inch.dev/swap/v6.1';
/** The 1inch free tier allows a request per second. */
const ONE_INCH_SPACING_MS = 1_100;

const getMerklJson = async <T>(path: string): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    const resp = await fetch(`${MERKL_API}${path}`);
    if (resp.ok) return resp.json() as Promise<T>;
    if (attempt >= 3 || (resp.status < 500 && resp.status !== 429)) {
      throw Error(`Merkl ${path}: HTTP ${resp.status}`);
    }
    await delay(2_000 * attempt);
  }
};

const distributorOf = (chain: string) =>
  (axelarConfig as Record<string, { contracts: Record<string, string> }>)[chain]
    ?.contracts.merkleDistributor as `0x${string}` | undefined;

/** Each chain's distributor, read once per run. */
const merklRootStates = new Map<string, Promise<MerklRootState>>();
const getMerklRootState = (chain: string): Promise<MerklRootState> => {
  if (!merklRootStates.has(chain)) {
    const read = async (): Promise<MerklRootState> => {
      const distributor = distributorOf(chain);
      if (!distributor) return {};
      const md = new Contract(
        distributor,
        MERKL_DISTRIBUTOR_ABI,
        providers[chainIds[chain]],
      );
      const [activeRoot, end, period]: [string, bigint, bigint] =
        await Promise.all([
          md.getMerkleRoot(),
          md.endOfDisputePeriod(),
          md.disputePeriod(),
        ]);
      const endMs = Number(end) * 1000;
      if (endMs > Date.now()) {
        // A new root is in its dispute period; the previous one is active.
        return { distributor, activeRoot, nextRootActiveAt: endMs };
      }
      // A root's dispute period ends `period` epochs after the end of the
      // epoch it was posted in: it was posted no earlier than this.
      const postedAt = endMs - (Number(period) + 1) * MERKL_EPOCH_MS;
      return { distributor, activeRoot, activeRootPostedAt: postedAt };
    };
    merklRootStates.set(chain, read());
  }
  return merklRootStates.get(chain)!;
};

type MerklToken = {
  chainId: number;
  address: `0x${string}`;
  symbol?: string;
  decimals?: number;
};
/** Merkl tokens by Merkl id, for the underlying token of a wrapper. */
const merklTokens = new Map<string, Promise<MerklToken>>();
const getMerklToken = (id: string) => {
  if (!merklTokens.has(id)) {
    merklTokens.set(id, getMerklJson<MerklToken>(`/v4/tokens/${id}`));
  }
  return merklTokens.get(id)!;
};

const oneInchSlot = makeSpacer(ONE_INCH_SPACING_MS);
/** What `amount` of `token` would swap for in USDC on `chain`, per 1inch. */
const quoteInUsdc = async (
  chain: string,
  token: string,
  amount: bigint,
): Promise<bigint> => {
  if (!oneInchKey) throw Error('ONE_INCH_KEY is not set');
  const chainId = chainIds[chain].split(':')[1];
  const url = `${ONE_INCH_API}/${chainId}/quote?src=${token}&dst=${usdcTokenIds[chain]}&amount=${amount}`;
  for (let attempt = 1; ; attempt += 1) {
    await oneInchSlot();
    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${oneInchKey}`,
        Accept: 'application/json',
      },
    });
    if (resp.ok) {
      const { dstAmount } = (await resp.json()) as { dstAmount: string };
      return BigInt(dstAmount);
    }
    if (attempt >= 3 || resp.status !== 429) {
      const body = await resp.text().catch(() => '');
      let detail = body.slice(0, 200);
      try {
        detail = JSON.parse(body).description ?? detail;
      } catch {
        // not JSON
      }
      throw Error(`1inch quote: HTTP ${resp.status} ${detail}`);
    }
    await delay(2_000 * attempt);
  }
};

type MerklApiReward = {
  amount: string;
  claimed?: string;
  pending?: string;
  proofs?: `0x${string}`[];
  root?: string;
  token: MerklToken & { underlyingTokenId?: string };
};

/**
 * The Merkl entitlements of the portfolio's EVM accounts, all of them,
 * whatever campaign paid them: from the Merkl API, with what was claimed read
 * from the distributor, and priced in USDC.
 */
const getMerklEntitlements = async (
  status: Awaited<ReturnType<typeof readPortfolioStatus>>,
): Promise<MerklEntitlement[]> => {
  const out: MerklEntitlement[] = [];
  for (const [chain, accountId] of Object.entries(status.accountIdByChain)) {
    if (!evmChains.includes(chain as EvmChain)) continue;
    const { accountAddress } = parseAccountId(accountId as any);
    const chainId = Number(chainIds[chain].split(':')[1]);
    const body = await getMerklJson<
      { chain: { id: number }; rewards: MerklApiReward[] }[]
    >(`/v4/users/${accountAddress}/rewards?chainId=${chainId}`);
    const rewards = body.find(c => c.chain?.id === chainId)?.rewards ?? [];
    for (const r of rewards) {
      const cumulativeAmount = BigInt(r.amount);
      const pendingAmount = BigInt(r.pending ?? 0);
      if (cumulativeAmount === 0n && pendingAmount === 0n) continue;
      const tokenId = r.token.address;
      // On chain, rather than the API's `claimed`, which can lag.
      let claimedAmount = BigInt(r.claimed ?? 0);
      let claimRevert: string | undefined;
      const { distributor } = await getMerklRootState(chain);
      if (distributor) {
        const md = new Contract(
          distributor,
          MERKL_DISTRIBUTOR_ABI,
          providers[chainIds[chain]],
        );
        [claimedAmount] = await md.claimed(accountAddress, tokenId);
        // The claim as the account would send it: a reward the distributor
        // can't pay (e.g. an underfunded Merkl wrapper) reverts here, and
        // would fail the flow.
        if (cumulativeAmount > claimedAmount && r.proofs?.length) {
          try {
            await md.claim.staticCall(
              [accountAddress],
              [tokenId],
              [cumulativeAmount],
              [r.proofs],
              { from: accountAddress },
            );
          } catch (err) {
            if (err?.code !== 'CALL_EXCEPTION') throw err;
            claimRevert = redact(err.shortMessage ?? err.message);
          }
        }
      }
      // A Merkl wrapper pays out its underlying token, one for one.
      let payout: MerklToken = r.token;
      let priceError: string | undefined;
      if (r.token.underlyingTokenId) {
        try {
          const underlying = await getMerklToken(r.token.underlyingTokenId);
          if (underlying.chainId !== chainId) {
            priceError = `underlying token is on chain ${underlying.chainId}`;
          } else if (underlying.decimals !== r.token.decimals) {
            priceError = 'wrapper and underlying decimals differ';
          } else {
            payout = underlying;
          }
        } catch (err) {
          priceError = redact(err.message);
        }
      }
      const paysUsdc =
        payout.address.toLowerCase() === usdcTokenIds[chain]?.toLowerCase();
      const claimable =
        cumulativeAmount > claimedAmount
          ? cumulativeAmount - claimedAmount
          : 0n;
      const total = claimable + pendingAmount;
      let claimableUusd: bigint | undefined;
      let pendingUusd: bigint | undefined;
      if (paysUsdc) {
        claimableUusd = claimable;
        pendingUusd = pendingAmount;
      } else if (!priceError && total > 0n) {
        try {
          const value = await quoteInUsdc(chain, payout.address, total);
          claimableUusd = (value * claimable) / total;
          pendingUusd = (value * pendingAmount) / total;
        } catch (err) {
          priceError = redact(err.message);
        }
      }
      out.push({
        chain,
        tokenId,
        ...(r.token.symbol && { symbol: r.token.symbol }),
        cumulativeAmount,
        claimedAmount,
        pendingAmount,
        proofs: r.proofs ?? [],
        ...(r.root && { root: r.root }),
        ...(payout.symbol && { payoutSymbol: payout.symbol }),
        paysUsdc,
        ...(claimableUusd !== undefined && { claimableUusd }),
        ...(pendingUusd !== undefined && { pendingUusd }),
        ...(priceError && { priceError }),
        ...(claimRevert && { claimRevert }),
      });
    }
  }
  return out;
};

// ----- reward swaps (swap phase) -----

const coinGeckoKey = env.COINGECKO_API_KEY;
/** CoinGecko asset platform ids. */
const COINGECKO_PLATFORMS: Record<string, string> = {
  Ethereum: 'ethereum',
  Optimism: 'optimistic-ethereum',
  Arbitrum: 'arbitrum-one',
  Base: 'base',
  Avalanche: 'avalanche',
};
/** The keyless API allows a few requests a minute, one token at a time. */
const COINGECKO_SPACING_MS = 3_000;
type CoinGeckoApi = { base: string; headers: Record<string, string> };
const coinGeckoApis: CoinGeckoApi[] = [
  ...(coinGeckoKey
    ? [
        {
          base: 'https://pro-api.coingecko.com/api/v3',
          headers: { 'x-cg-pro-api-key': coinGeckoKey },
        },
        {
          base: 'https://api.coingecko.com/api/v3',
          headers: { 'x-cg-demo-api-key': coinGeckoKey },
        },
      ]
    : []),
  { base: 'https://api.coingecko.com/api/v3', headers: {} },
];
const coinGeckoSlot = makeSpacer(COINGECKO_SPACING_MS);
const coinGeckoPrices = new Map<string, Promise<number>>();

/**
 * Prices are also kept on disk for a while, shared by `report`, `next` and
 * `submit`, since the keyless API is slow. Only a price, or CoinGecko saying
 * it has none, is kept; a price is used only while it is also younger than
 * MAX_PRICE_AGE_MS by CoinGecko's own timestamp.
 */
const PRICE_CACHE_TTL_MS = 10 * 60 * 1000;
const priceCachePath = join(stateDir, 'coingecko-prices.json');
type CachedPrice = { fetchedAt: number } & (
  | { usd: number; lastUpdatedAt: number }
  | { error: string }
);
const readPriceCache = (): Record<string, CachedPrice> => {
  try {
    return JSON.parse(readFileSync(priceCachePath, 'utf8'));
  } catch {
    return {};
  }
};
const cachePrice = (key: string, entry: CachedPrice) => {
  const now = Date.now();
  const cache = Object.fromEntries(
    Object.entries(readPriceCache()).filter(
      ([_k, e]) => now - e.fetchedAt < PRICE_CACHE_TTL_MS,
    ),
  );
  cache[key] = entry;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(priceCachePath, `${JSON.stringify(cache, null, 2)}\n`);
};
/** A cached price (or why there is none), if still fresh enough. */
const cachedPrice = (key: string): number | Error | undefined => {
  const entry = readPriceCache()[key];
  const now = Date.now();
  if (!entry || !(now - entry.fetchedAt < PRICE_CACHE_TTL_MS)) {
    return undefined;
  }
  if ('error' in entry) return Error(entry.error);
  return now - entry.lastUpdatedAt <= MAX_PRICE_AGE_MS ? entry.usd : undefined;
};

/**
 * The USD price of one whole `token` on `chain`, per CoinGecko: a reference
 * independent of 1inch. Tries each API in turn, keeping the first that works.
 */
const getReferencePrice = (chain: string, token: string): Promise<number> => {
  const key = swapKey(chain, token);
  if (!coinGeckoPrices.has(key)) {
    const read = async () => {
      const cached = cachedPrice(key);
      if (cached instanceof Error) throw cached;
      if (cached !== undefined) return cached;
      const platform = COINGECKO_PLATFORMS[chain];
      if (!platform) throw Error(`no CoinGecko platform for ${chain}`);
      const path = `/simple/token_price/${platform}?contract_addresses=${token}&vs_currencies=usd&include_last_updated_at=true`;
      for (let attempt = 1; ; attempt += 1) {
        await coinGeckoSlot();
        const api = coinGeckoApis[0];
        const resp = await fetch(`${api.base}${path}`, {
          headers: { Accept: 'application/json', ...api.headers },
        });
        const body = (await resp.json().catch(() => ({}))) as any;
        if (resp.ok) {
          const entry = body[token.toLowerCase()];
          if (typeof entry?.usd !== 'number') {
            const error = 'CoinGecko has no price for it';
            cachePrice(key, { fetchedAt: Date.now(), error });
            throw Error(error);
          }
          const lastUpdatedAt = entry.last_updated_at * 1000;
          const age = Date.now() - lastUpdatedAt;
          if (!(age <= MAX_PRICE_AGE_MS)) {
            throw Error(
              `CoinGecko price is ${Math.round(age / 60_000)} min old`,
            );
          }
          cachePrice(key, {
            fetchedAt: Date.now(),
            usd: entry.usd,
            lastUpdatedAt,
          });
          return entry.usd as number;
        }
        // 401/403, or an error code saying the key is the wrong kind or
        // inactive: on to the next API.
        if (
          (resp.status === 401 ||
            resp.status === 403 ||
            body?.status?.error_code === 10010 ||
            body?.error_code === 10010) &&
          coinGeckoApis.length > 1
        ) {
          coinGeckoApis.shift();
          continue;
        }
        if (attempt >= 4 || resp.status !== 429) {
          const message =
            body?.status?.error_message ?? body?.error ?? `HTTP ${resp.status}`;
          throw Error(`CoinGecko: ${redact(String(message)).slice(0, 200)}`);
        }
        await delay(15_000 * attempt);
      }
    };
    coinGeckoPrices.set(key, read());
  }
  return coinGeckoPrices.get(key)!;
};

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

/** The value of `amount` base units at `usd` per whole token, in uusd. */
const valueAt = (amount: bigint, decimals: number, usd: number) =>
  (amount * BigInt(Math.round(usd * 1e12))) / 10n ** BigInt(decimals + 6);

/**
 * The reward tokens each EVM account holds: what its Merkl rewards pay out
 * (a wrapper's underlying token), other than USDC, with balances read on
 * chain and valued at the CoinGecko price.
 */
const getRewardTokenBalances = async (
  status: Awaited<ReturnType<typeof readPortfolioStatus>>,
): Promise<RewardTokenBalance[]> => {
  const out: RewardTokenBalance[] = [];
  for (const [chain, accountId] of Object.entries(status.accountIdByChain)) {
    if (!evmChains.includes(chain as EvmChain)) continue;
    const { accountAddress } = parseAccountId(accountId as any);
    const chainId = Number(chainIds[chain].split(':')[1]);
    const body = await getMerklJson<
      { chain: { id: number }; rewards: MerklApiReward[] }[]
    >(`/v4/users/${accountAddress}/rewards?chainId=${chainId}`);
    const rewards = body.find(c => c.chain?.id === chainId)?.rewards ?? [];
    const payouts = new Map<string, MerklToken>();
    for (const r of rewards) {
      if (BigInt(r.amount) === 0n) continue; // never entitled
      let payout: MerklToken = r.token;
      if (r.token.underlyingTokenId) {
        const underlying = await getMerklToken(r.token.underlyingTokenId);
        if (underlying.chainId === chainId) payout = underlying;
      }
      if (sameAddress(payout.address, usdcTokenIds[chain])) continue;
      payouts.set(payout.address.toLowerCase(), payout);
    }
    for (const payout of payouts.values()) {
      const erc20 = new Contract(
        payout.address,
        ERC20_ABI,
        providers[chainIds[chain]],
      );
      const amount: bigint = await erc20.balanceOf(accountAddress);
      const decimals = payout.decimals ?? Number(await erc20.decimals());
      const t: RewardTokenBalance = {
        chain,
        tokenId: payout.address,
        ...(payout.symbol && { symbol: payout.symbol }),
        decimals,
        amount,
      };
      if (amount > 0n) {
        try {
          const usd = await getReferencePrice(chain, payout.address);
          t.referenceUusd = valueAt(amount, decimals, usd);
        } catch (err) {
          t.priceError = redact(err.message);
        }
      }
      out.push(t);
    }
  }
  return out;
};

const sameAddress = (a: string | undefined, b: string | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const oneInchRouterOf = (chain: string) =>
  (axelarConfig as Record<string, { contracts: Record<string, string> }>)[chain]
    ?.contracts.oneInchRouter as `0x${string}` | undefined;

/**
 * 1inch `/swap` instructions to swap all of `token` to USDC, in the form the
 * contract rebuilds (AGO-1747): the plain V6 `swap()` (`compatibility`),
 * without estimation (`disableEstimate`, as the router has no allowance yet),
 * no partial fills, paid to the account itself.
 */
const fetchOneInchSwap = async (
  chain: string,
  account: `0x${string}`,
  token: `0x${string}`,
  amount: bigint,
): Promise<OneInchSwapResponse> => {
  if (!oneInchKey) throw Error('ONE_INCH_KEY is not set');
  const chainId = chainIds[chain].split(':')[1];
  const query = new URLSearchParams({
    src: token,
    dst: usdcTokenIds[chain],
    amount: `${amount}`,
    from: account,
    origin: account,
    receiver: account,
    slippage: `${MAX_PRICE_GAP_BPS / 100}`,
    allowPartialFill: 'false',
    compatibility: 'true',
    disableEstimate: 'true',
  });
  const url = `${ONE_INCH_API}/${chainId}/swap?${query}`;
  for (let attempt = 1; ; attempt += 1) {
    await oneInchSlot();
    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${oneInchKey}`,
        Accept: 'application/json',
      },
    });
    if (resp.ok) return (await resp.json()) as OneInchSwapResponse;
    if (attempt >= 3 || resp.status !== 429) {
      const body = await resp.text().catch(() => '');
      let detail = body.slice(0, 200);
      try {
        detail = JSON.parse(body).description ?? detail;
      } catch {
        // not JSON
      }
      throw Error(`1inch swap: HTTP ${resp.status} ${detail}`);
    }
    await delay(2_000 * attempt);
  }
};

/** Swap instructions for each token worth swapping, or why there are none. */
const getSwapQuotes = async (
  status: Awaited<ReturnType<typeof readPortfolioStatus>>,
  candidates: RewardTokenBalance[],
  maxPriceGapBps: number,
) => {
  const quotes: Record<string, SwapQuote> = {};
  for (const t of candidates) {
    const key = swapKey(t.chain, t.tokenId);
    try {
      const router = oneInchRouterOf(t.chain);
      if (!router) throw Error(`no 1inch router configured on ${t.chain}`);
      const { accountAddress } = parseAccountId(
        status.accountIdByChain[t.chain] as any,
      );
      const account = accountAddress as `0x${string}`;
      const response = await fetchOneInchSwap(
        t.chain,
        account,
        t.tokenId,
        t.amount,
      );
      quotes[key] = {
        instructions: makeSwapInstructions({
          accountPlace: `@${t.chain}`,
          account,
          router,
          tokenIn: t.tokenId,
          tokenOut: usdcTokenIds[t.chain] as `0x${string}`,
          amountIn: t.amount,
          referenceUusd: t.referenceUusd!,
          maxPriceGapBps,
          response,
          nowS: BigInt(Math.floor(Date.now() / 1000)),
        }),
      };
    } catch (err) {
      quotes[key] = { error: redact(err.message) };
    }
  }
  return quotes;
};

// ----- payouts (withdraw phase) -----

/** The CCTPv2 link minimum between two EVM chains, if they are linked. */
const cctpV2Min = (src: string, dest: string) => {
  const link = PROD_NETWORK.links.find(
    l =>
      l.transfer === 'cctpV2' && l.src === `@${src}` && l.dest === `@${dest}`,
  );
  return link ? (link.min ?? 0n) : undefined;
};

/** The CCTP minimum from Noble to an EVM chain, if they are linked. */
const cctpFromNobleMin = (dest: string) => {
  const link = PROD_NETWORK.links.find(
    l =>
      l.transfer === 'cctpFromNoble' &&
      l.src === '@noble' &&
      l.dest === `@${dest}`,
  );
  return link ? (link.min ?? 0n) : undefined;
};

/** Public Noble REST (LCD) endpoints, tried in order. */
const NOBLE_REST_ENDPOINTS = (
  env.NOBLE_REST ||
  'https://rest.cosmos.directory/noble,https://noble-api.polkachu.com'
)
  .split(',')
  .map(u => u.trim().replace(/\/$/, ''))
  .filter(Boolean);

/**
 * The USDC in the portfolio's Noble account, read on chain: 0n without an
 * account, undefined if it couldn't be read.
 */
const getNobleUsdc = async (status: {
  accountIdByChain: Record<string, string>;
}): Promise<bigint | undefined> => {
  const accountId = status.accountIdByChain.noble;
  if (!accountId) return 0n;
  const address = accountId.split(':')[2];
  for (const base of NOBLE_REST_ENDPOINTS) {
    try {
      const res = await fetch(
        `${base}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=uusdc`,
        { signal: AbortSignal.timeout(15_000) },
      );
      if (!res.ok) continue;
      const { balance } = (await res.json()) as {
        balance?: { amount?: string };
      };
      return BigInt(balance?.amount ?? '0');
    } catch {
      // try the next endpoint
    }
  }
  return undefined;
};

let agoricUsdcP: Promise<{ denom: string; client: StargateClient }> | undefined;
/** The USDC denom on Agoric, and a read-only client for bank balances. */
const getAgoricUsdcReader = () => {
  agoricUsdcP ??= (async () => {
    const vbankAsset = (
      walletUtils.agoricNames as unknown as {
        vbankAsset: Record<string, { issuerName: string }>;
      }
    ).vbankAsset;
    const denom = Object.entries(vbankAsset).find(
      ([_d, a]) => a.issuerName === 'USDC',
    )?.[0];
    if (!denom) throw Error('no USDC vbank asset');
    const client = await StargateClient.connect(networkConfig.rpcAddrs[0]);
    return { denom, client };
  })();
  return agoricUsdcP;
};

/**
 * The USDC in the portfolio's Agoric account, read on chain: 0n without an
 * account, undefined if it couldn't be read.
 */
const getAgoricUsdc = async (status: {
  accountIdByChain: Record<string, string>;
}): Promise<bigint | undefined> => {
  const accountId = status.accountIdByChain.agoric;
  if (!accountId) return 0n;
  // The same rate-limited RPC node as vstorage: share its spacing.
  for (let attempt = 1; ; attempt += 1) {
    await vstorageSlot();
    try {
      const { denom, client } = await getAgoricUsdcReader();
      const { amount } = await client.getBalance(
        accountId.split(':')[2],
        denom,
      );
      return BigInt(amount);
    } catch (err) {
      const message = redact(String(err?.message));
      if (attempt < 5 && /\b429\b/.test(message)) {
        await delay(2_000 * attempt);
        continue;
      }
      console.warn(`could not read the USDC of ${accountId}: ${message}`);
      return undefined;
    }
  }
};

/** USDC as uusd; undefined when YDS couldn't value it (null). */
const toUusd = (usdc: number | null | undefined) =>
  typeof usdc === 'number' && Number.isFinite(usdc)
    ? BigInt(Math.round(Math.max(usdc, 0) * 1e6))
    : undefined;

/**
 * The portfolio's balances as YDS last saw them, in uusd: only for what the
 * tool doesn't read on chain (non-EVM positions).
 */
const getYdsSnapshot = async (portfolioKey: string) => {
  const { data } = await getJson<{
    data: {
      latestSnapshot?: {
        balances?: {
          positions?: Record<string, number | null>;
          accounts?: Record<string, number | null>;
        };
      };
    };
  }>(`portfolios/${portfolioKey}`);
  const { positions = {}, accounts = {} } = data.latestSnapshot?.balances ?? {};
  const mapValues = (r: Record<string, number | null>) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, toUusd(v)]));
  return {
    positions: mapValues(positions) as Record<string, bigint | undefined>,
    accounts: mapValues(accounts) as Record<string, bigint | undefined>,
  };
};

/** When the tool last sent an exit of the portfolio that completed. */
const lastExitAt = (portfolioKey: string) => {
  const times = readState()
    .history.filter(
      h =>
        h.portfolioKey === portfolioKey &&
        h.phase === 'exit' &&
        h.outcome === 'done',
    )
    .map(h => Date.parse(h.settledAt ?? h.submittedAt));
  return times.length ? Math.max(...times) : undefined;
};

const planPortfolio = async (
  phase: WindDownPhase,
  portfolioKey: `portfolio${number}`,
  markets: Record<string, InstrumentMarket>,
  chains: Record<string, ChainConditions>,
  thresholds: WindDownThresholds = DEFAULT_THRESHOLDS,
  maxPriceGapBps: number = MAX_PRICE_GAP_BPS,
  { allowNonCash = false }: { allowNonCash?: boolean } = {},
) => {
  const status = await readPortfolioStatus(portfolioKey);
  // Without an EVM owner, the contract pays the recovery account, if any.
  const recoveryAccountId = status.sourceAccountId
    ? undefined
    : await getRecoveryAccountId();
  const payoutChain = payoutChainOf(
    status.sourceAccountId ?? recoveryAccountId,
  );
  if (phase === 'withdraw') {
    const [
      onChain,
      shareHoldings,
      snapshot,
      rewardTokens,
      agoricUsdc,
      nobleUsdc,
    ] = await Promise.all([
      getPrincipalBalances(status),
      getShareHoldings(status),
      getYdsSnapshot(portfolioKey),
      getRewardTokenBalances(status),
      getAgoricUsdc(status),
      getNobleUsdc(status),
    ]);
    const balances: Record<string, bigint | undefined> = { ...onChain };
    for (const [place, { valueUusd }] of Object.entries(shareHoldings)) {
      balances[place] = valueUusd;
    }
    // Positions not read on chain (e.g. on Noble): as YDS last saw them. A
    // failed read on chain stays unknown, rather than taking a snapshot that
    // may be stale, so that it holds the payout back.
    for (const place of status.positionKeys) {
      if (!Object.hasOwn(balances, place)) {
        balances[place] = snapshot.positions[place];
      }
    }
    // Positions the exit phase leaves as dust, at the usual thresholds, would
    // never be exited: they don't hold the payout back. Dust depends on gas,
    // so it is judged at the low gas a wind-down can wait for (no more than
    // the 30-day 25th percentile): a position worth exiting then holds the
    // payout back until it is exited, and a spike can't make it look like
    // dust.
    const expectedGasChains = Object.fromEntries(
      Object.entries(chains).flatMap(([c, conditions]) => {
        const usualWei = BASE_FEE_LOW_WEI[c as EvmChain];
        return usualWei ? [[c, atExpectedGas(conditions, usualWei)]] : [];
      }),
    );
    // Reward tokens: only on chains where gas is not spiking.
    const calmChains = Object.fromEntries(
      Object.entries(chains).filter(([_c, c]) => c.gas.ok),
    );
    const exitDust = new Set(
      planExitPhase({
        portfolioKey,
        status,
        balances,
        markets,
        chains: expectedGasChains,
        usdcTokenIds,
        payoutChain,
        shareHoldings,
      })
        .decisions.filter(d => d.action === 'dust')
        .map(d => d.place),
    );
    // Likewise reward tokens the swap phase leaves as dust.
    const swapDustKeys = new Set(
      swapDust({
        portfolioKey,
        status,
        tokens: rewardTokens,
        chains: calmChains,
        balances,
        payoutChain,
      }).map(t => swapKey(t.chain, t.tokenId)),
    );
    // Agoric's and Noble's USDC is paid out, so it is read on chain.
    const cosmosCash: Record<string, bigint | undefined> = {
      ...(status.accountIdByChain.agoric && { '@agoric': agoricUsdc }),
      ...(status.accountIdByChain.noble && { '@noble': nobleUsdc }),
    };
    return {
      status,
      plan: planWithdrawPhase({
        portfolioKey,
        status,
        balances,
        rewardTokens,
        cosmosCash,
        chains,
        payoutChain,
        recoveryAccountId,
        cctpV2Min,
        cctpFromNobleMin,
        thresholds,
        allowNonCash,
        exitDust,
        swapDust: swapDustKeys,
      }),
    };
  }
  if (phase === 'swap') {
    const tokens = await getRewardTokenBalances(status);
    const held = tokens.some(t => t.amount > 0n);
    const balances = held ? { ...(await getPrincipalBalances(status)) } : {};
    if (held) {
      for (const [place, { valueUusd }] of Object.entries(
        await getShareHoldings(status),
      )) {
        balances[place] = valueUusd;
      }
    }
    const args = {
      portfolioKey,
      status,
      tokens,
      chains,
      balances,
      payoutChain,
      thresholds,
    };
    const quotes = await getSwapQuotes(
      status,
      swapCandidates(args),
      maxPriceGapBps,
    );
    return { status, plan: planSwapPhase({ ...args, quotes }) };
  }
  const entitlements =
    phase === 'claim' ? await getMerklEntitlements(status) : [];
  if (phase === 'claim' && !entitlements.length) {
    // Nothing to claim: no need to read balances.
    return {
      status,
      plan: planClaimPhase({
        portfolioKey,
        status,
        entitlements,
        merklChains: {},
        chains,
        balances: {},
        payoutChain,
        thresholds,
      }),
    };
  }
  const balances = { ...(await getPrincipalBalances(status)) };
  const shareHoldings = await getShareHoldings(status);
  for (const [place, { valueUusd }] of Object.entries(shareHoldings)) {
    // What redeeming pays, rather than the vault's nominal asset value.
    balances[place] = valueUusd;
  }
  if (phase === 'claim') {
    const merklChains = Object.fromEntries(
      await Promise.all(
        [...new Set(entitlements.map(e => e.chain))].map(
          async chain => [chain, await getMerklRootState(chain)] as const,
        ),
      ),
    );
    return {
      status,
      plan: planClaimPhase({
        portfolioKey,
        status,
        entitlements,
        merklChains,
        chains,
        balances,
        payoutChain,
        lastExitAt: lastExitAt(portfolioKey),
        thresholds,
      }),
    };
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
      payoutChain,
      shareHoldings,
      thresholds,
    }),
  };
};

const planAll = async (phase: WindDownPhase) => {
  const [markets, chains] = await Promise.all([
    getMarkets(),
    getChainConditions(),
  ]);
  const keys = await listPortfolioKeys();
  const excluded = keys.filter(key => isExcluded(phase, key));
  const runLimited = makeConcurrencyLimiter(PLAN_CONCURRENCY);
  const outcomes = await Promise.all(
    keys
      .filter(key => !isExcluded(phase, key))
      .map(key =>
        runLimited(async () => {
          try {
            return {
              plan: (await planPortfolio(phase, key, markets, chains)).plan,
            };
          } catch (err) {
            const error = redact(err.message);
            console.warn(`⚠️ ${key}: ${error}`);
            return { failed: { portfolioKey: key, error } };
          }
        }),
      ),
  );
  // In portfolio order, whatever order they were planned in.
  const plans = outcomes.flatMap(o => ('plan' in o ? [o.plan!] : []));
  const failed = outcomes.flatMap(o => ('failed' in o ? [o.failed!] : []));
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
 * Settle every submission in flight whose outcome YDS reports, then return an
 * exit code if what remains blocks a new submission: one needing attention
 * always does; otherwise one in flight for the same portfolio, or as many in
 * flight as `maxInFlight`. YDS says how a broadcast submission ended; nothing
 * else is consulted.
 */
const checkLock = async (
  state: ToolState,
  {
    portfolioKey,
    maxInFlight = 1,
  }: {
    portfolioKey?: string;
    maxInFlight?: number;
  } = {},
): Promise<number | undefined> => {
  let attention = false;
  for (const inFlight of [...state.inFlight]) {
    const release = (outcome: string) => {
      state.history.push({
        ...inFlight,
        outcome,
        settledAt: new Date().toISOString(),
      });
      state.inFlight = state.inFlight.filter(f => f !== inFlight);
      writeState(state);
    };
    const label = `${inFlight.portfolioKey} (${inFlight.phase}, tx ${inFlight.txHash ?? 'unsigned'})`;
    if (!inFlight.txHash) {
      // The tool stopped between taking the lock and recording the signed
      // hash: nothing was broadcast by this tool.
      console.log(
        `❓ ${label}: no transaction was recorded. Check the planner wallet's transactions, then run ack-failure.`,
      );
      attention = true;
      continue;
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
        break;
      case 'never':
        console.log(
          `❌ ${flowLabel} ${verdict.reason}. No flow started; lock released.`,
        );
        release(verdict.reason);
        break;
      case 'attention':
        console.log(
          `❌ ${flowLabel}: ${verdict.reason}. Investigate, then run ack-failure.`,
        );
        attention = true;
        break;
      default:
        console.log(`⏳ ${flowLabel}: ${verdict.reason}; waiting.`);
    }
  }
  if (attention) return EXIT.refused;
  if (
    portfolioKey &&
    state.inFlight.some(f => f.portfolioKey === portfolioKey)
  ) {
    console.log(`${portfolioKey} already has a submission in flight.`);
    return EXIT.waiting;
  }
  if (state.inFlight.length >= maxInFlight) {
    if (maxInFlight > 1) {
      console.log(`${state.inFlight.length} in flight, the most allowed.`);
    }
    return EXIT.waiting;
  }
  return undefined;
};

/** `--max-in-flight`: 1 unless the phase may overlap; undefined if invalid. */
const parseMaxInFlight = (phase: WindDownPhase, value: string | undefined) => {
  if (value === undefined) return 1;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_IN_FLIGHT_CEILING) {
    console.log(
      `--max-in-flight must be a whole number from 1 to ${MAX_IN_FLIGHT_CEILING}.`,
    );
    return undefined;
  }
  if (n > 1 && !CONCURRENT_PHASES.includes(phase)) {
    console.log(
      `--max-in-flight above 1 applies to the ${CONCURRENT_PHASES.join(', ')} phase only.`,
    );
    return undefined;
  }
  return n;
};

// ----- output -----

const describePlan = (plan: PortfolioPhasePlan) => {
  const lines = [
    `${plan.portfolioKey}: ${plan.type === 'withdraw' ? 'pay out' : plan.oneInchSwaps ? 'swap' : plan.type === 'claimRewards' ? 'claim' : 'move'} ${formatUsd(plan.moveUusd)} in ${plan.steps.length} step(s)${plan.ready ? '' : ' (busy)'}; paid on ${plan.payoutChain ?? 'no EVM chain'}${plan.payee ? ` to ${plan.payee}` : ''}`,
  ];
  for (const d of plan.decisions) {
    if (d.action === 'empty') continue;
    if (d.balanceUusd === 0n && d.takeUusd === undefined) continue;
    const bal = d.balanceUusd === undefined ? '?' : formatUsd(d.balanceUusd);
    const take =
      d.takeUusd !== undefined ? ` take ${formatUsd(d.takeUusd)}` : '';
    lines.push(
      `  ${d.action.padEnd(11)} ${(d.token ? `${d.place} ${d.token}` : d.place).padEnd(24)} ${bal}${take}${d.reason ? ` (${d.reason})` : ''}`,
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
  const { chains, plans, failed } = await planAll(phase);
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
/**
 * Why the dust override can't be used now: a chain the steps touch where one
 * step costs more gas than the override allows.
 */
const overrideGasProblems = (
  plan: PortfolioPhasePlan,
  chains: Record<string, ChainConditions>,
  maxStepGasUusd = MAX_OVERRIDE_STEP_GAS_UUSD,
) =>
  [...new Set(plan.steps.flatMap(stepChains))].flatMap(chain => {
    const cost = chains[chain]?.stepGasUusd;
    return cost !== undefined && cost <= maxStepGasUusd
      ? []
      : [
          `${chain} gas is ${cost === undefined ? 'unknown' : `${formatUsd(cost)}/step`}, above the ${formatUsd(maxStepGasUusd)} the dust override allows`,
        ];
  });

/** `--max-step-gas` in dollars, as uusd; undefined if not a valid amount. */
const parseMaxStepGas = (usd: string) => {
  if (!/^\d+(\.\d{1,6})?$/.test(usd)) return undefined;
  const [whole, frac = ''] = usd.split('.');
  const uusd = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  return uusd > 0n && uusd <= MAX_OVERRIDE_STEP_GAS_CEILING_UUSD
    ? uusd
    : undefined;
};

const pickTarget = async (
  phase: WindDownPhase,
  target: `portfolio${number}`,
  dustOverride: boolean,
  maxStepGasUusd?: bigint,
  maxPriceGapBps?: number,
  allowNonCash = false,
  allowRunning: string[] = [],
) => {
  if (isExcluded(phase, target)) {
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
    const planned = await planPortfolio(
      phase,
      target,
      markets,
      chains,
      dustOverride ? DUST_OVERRIDE_THRESHOLDS : DEFAULT_THRESHOLDS,
      maxPriceGapBps,
      { allowNonCash },
    );
    plan = allowRunningFlows(planned.plan, planned.status, allowRunning);
  } catch (err) {
    console.log(`Could not plan ${target}: ${redact(err.message)}`);
    return EXIT.refused;
  }
  if (!plan.ready || !plan.steps.length) {
    console.log(`${describePlan(plan)}\n\n${target} has nothing to send now.`);
    return EXIT.refused;
  }
  if (dustOverride) {
    const problems = overrideGasProblems(plan, chains, maxStepGasUusd);
    if (problems.length) {
      console.log(`${describePlan(plan)}\n\nRefused: ${problems.join('; ')}.`);
      return EXIT.refused;
    }
    plan = harden({
      ...plan,
      flags: [
        ...plan.flags,
        'dust override: steps below the usual dust limits, for testing',
      ],
    });
  }
  if (maxPriceGapBps !== undefined) {
    plan = harden({
      ...plan,
      flags: [
        ...plan.flags,
        `slippage override: swaps accept quotes up to ${maxPriceGapBps} bps below the reference price, for testing`,
      ],
    });
  }
  if (allowNonCash) {
    plan = harden({
      ...plan,
      flags: [
        ...plan.flags,
        'non-cash override: pays out although positions or reward tokens remain',
      ],
    });
  }
  return { plan, chains, othersReady: undefined };
};

/** Plan every portfolio and pick the smallest ready one. */
const pickSmallest = async (phase: WindDownPhase) => {
  const { chains, plans, failed } = await planAll(phase);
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
    // Anything still to take, including on busy portfolios.
    const remaining = plans.filter(p =>
      p.decisions.some(
        d =>
          d.action === 'exit' ||
          d.action === 'chunk' ||
          d.action === 'claim' ||
          d.action === 'swap' ||
          d.action === 'transfer' ||
          d.action === 'payout' ||
          d.action === 'deferred',
      ),
    );
    if (remaining.length) {
      const busy = remaining.filter(p => !p.ready).map(p => p.portfolioKey);
      console.log(
        `Nothing can be sent now; ${remaining.length} portfolio(s) still have something to ${phase}${busy.length ? `, busy: ${busy.join(', ')}` : ''}. Run report.`,
      );
      return EXIT.waiting;
    }
    console.log(`Phase ${phase} complete: nothing left to ${phase}.`);
    return EXIT.done;
  }
  return {
    plan: candidates[0],
    chains,
    othersReady: candidates.length - 1,
  };
};

const cmdNext = async (
  phase: WindDownPhase,
  only: string | undefined,
  dustOverride: boolean,
  maxStepGas: string | undefined,
  slippageOverride: string | undefined,
  allowNonCash: boolean,
  allowRunningArg: string | undefined,
  maxInFlightArg?: string,
) => {
  const maxInFlight = parseMaxInFlight(phase, maxInFlightArg);
  if (maxInFlight === undefined) return EXIT.error;
  if (maxInFlight > 1 && !only) {
    console.log('--max-in-flight above 1 needs --portfolio.');
    return EXIT.error;
  }
  const allowRunning = allowRunningArg?.split(',').map(f => f.trim()) ?? [];
  if (allowRunningArg !== undefined) {
    if (!only) {
      console.log(
        '--allow-running needs --portfolio: one portfolio at a time.',
      );
      return EXIT.error;
    }
    if (!allowRunning.every(f => /^flow\d+$/.test(f))) {
      console.log('--allow-running takes flow ids, such as flow7,flow9.');
      return EXIT.error;
    }
  }
  if (allowNonCash && (phase !== 'withdraw' || !only)) {
    console.log(
      '--allow-non-cash applies to the withdraw phase, with --portfolio.',
    );
    return EXIT.error;
  }
  if (dustOverride && !only) {
    console.log('--dust-override needs --portfolio: one portfolio at a time.');
    return EXIT.error;
  }
  let maxPriceGapBps: number | undefined;
  if (slippageOverride !== undefined) {
    if (phase !== 'swap' || !only) {
      console.log(
        '--slippage-override applies to the swap phase, with --portfolio.',
      );
      return EXIT.error;
    }
    maxPriceGapBps = Number(slippageOverride);
    if (
      !/^\d+$/.test(slippageOverride) ||
      maxPriceGapBps < MAX_PRICE_GAP_BPS ||
      maxPriceGapBps > MAX_PRICE_GAP_OVERRIDE_BPS
    ) {
      console.log(
        `--slippage-override must be whole bps from ${MAX_PRICE_GAP_BPS} to ${MAX_PRICE_GAP_OVERRIDE_BPS}.`,
      );
      return EXIT.error;
    }
  }
  let maxStepGasUusd: bigint | undefined;
  if (maxStepGas !== undefined) {
    if (!dustOverride) {
      console.log('--max-step-gas only applies with --dust-override.');
      return EXIT.error;
    }
    maxStepGasUusd = parseMaxStepGas(maxStepGas);
    if (maxStepGasUusd === undefined) {
      console.log(
        `--max-step-gas must be a dollar amount above 0 and at most ${formatUsd(MAX_OVERRIDE_STEP_GAS_CEILING_UUSD)}.`,
      );
      return EXIT.error;
    }
  }
  const target = only && (/^\d+$/.test(only) ? `portfolio${only}` : only);
  const state = readState();
  const locked = await checkLock(state, {
    ...(target && { portfolioKey: target }),
    maxInFlight,
  });
  if (locked !== undefined) return locked;

  const picked = target
    ? await pickTarget(
        phase,
        target as `portfolio${number}`,
        dustOverride,
        maxStepGasUusd,
        maxPriceGapBps,
        allowNonCash,
        allowRunning,
      )
    : await pickSmallest(phase);
  if (typeof picked === 'number') return picked;
  const { plan, chains, othersReady } = picked;
  const gas = Object.fromEntries(
    [...new Set(plan.steps.flatMap(stepChains))].map(chain => [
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
    ...(dustOverride && { dustOverride: true as const }),
    ...(maxStepGasUusd !== undefined && { maxStepGasUusd }),
    ...(maxPriceGapBps !== undefined && { maxPriceGapBps }),
    ...(allowNonCash && { allowNonCash: true as const }),
    ...(allowRunning.length && { allowRunning }),
    ...(maxInFlight > 1 && { maxInFlight }),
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
  const maxInFlight = parseMaxInFlight(
    submission.phase,
    submission.maxInFlight === undefined
      ? undefined
      : `${submission.maxInFlight}`,
  );
  if (maxInFlight === undefined) return EXIT.refused;
  const confirmed = submission.plan;
  const state = readState();
  const locked = await checkLock(state, {
    portfolioKey: confirmed.portfolioKey,
    maxInFlight,
  });
  if (locked !== undefined) return locked;

  if (isExcluded(submission.phase, confirmed.portfolioKey)) {
    console.log(
      `Refused: ${confirmed.portfolioKey} is excluded by ${excludeVar}.`,
    );
    return EXIT.refused;
  }
  const [markets, chains] = await Promise.all([
    getMarkets(),
    getChainConditions(),
  ]);
  const planned = await planPortfolio(
    submission.phase,
    confirmed.portfolioKey,
    markets,
    chains,
    submission.dustOverride ? DUST_OVERRIDE_THRESHOLDS : DEFAULT_THRESHOLDS,
    submission.maxPriceGapBps,
    { allowNonCash: submission.allowNonCash === true },
  );
  // Only the flows named at review: one started since still holds it back.
  const fresh = allowRunningFlows(
    planned.plan,
    planned.status,
    submission.allowRunning ?? [],
  );
  const problems = [
    ...compareWithConfirmed(confirmed, fresh),
    ...(submission.dustOverride
      ? overrideGasProblems(fresh, chains, submission.maxStepGasUusd)
      : []),
    ...(submission.maxPriceGapBps !== undefined &&
    !(
      Number.isSafeInteger(submission.maxPriceGapBps) &&
      submission.maxPriceGapBps >= MAX_PRICE_GAP_BPS &&
      submission.maxPriceGapBps <= MAX_PRICE_GAP_OVERRIDE_BPS
    )
      ? [
          `the slippage override is outside ${MAX_PRICE_GAP_BPS}-${MAX_PRICE_GAP_OVERRIDE_BPS} bps`,
        ]
      : []),
    ...((submission.maxStepGasUusd ?? 0n) > MAX_OVERRIDE_STEP_GAS_CEILING_UUSD
      ? [
          `the step gas limit is above ${formatUsd(MAX_OVERRIDE_STEP_GAS_CEILING_UUSD)}`,
        ]
      : []),
  ];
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
    // An IBC step pays no GMP fee.
    ...(fee > 0n && { fee: AmountMath.make(BLD, fee) }),
  }));
  const observations = {
    balances: {},
    instrumentTvls: {},
    holdings: fresh.holdings,
    // The claim steps select these by index.
    ...(fresh.merklClaims && { merklClaims: fresh.merklClaims }),
    // The swap steps select these by index.
    ...(fresh.oneInchSwaps && { oneInchSwaps: fresh.oneInchSwaps }),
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

  const mnemonicVar = `MNEMONIC_${contract.toUpperCase()}`;
  const mnemonic =
    env[mnemonicVar] ||
    (console.error(`${mnemonicVar} is required to submit`),
    process.exit(EXIT.error));
  const { address, client } = await makeStargateClientKit(mnemonic, {
    connectWithSigner: SigningStargateClient.connectWithSigner,
    rpcAddr: networkConfig.rpcAddrs[0],
  });
  if (agoricNet === 'main') {
    const expected = MAINNET_PLANNER_ADDRESS[contract];
    if (address !== expected) {
      console.error(
        `Refused: ${mnemonicVar} signs as ${address}, not the ${contract} planner ${expected}. Nothing was sent.`,
      );
      return EXIT.error;
    }
  } else {
    console.warn(`⚠️ ${agoricNet}: the planner address is not checked.`);
  }
  console.log(`Signing as ${address}`);
  // Take the lock before signing: once broadcast, the next submission must
  // wait until YDS says how this one ended (or, with --max-in-flight, only
  // the next one for this portfolio, and any beyond the most allowed).
  const inFlight: FlowRef = {
    portfolioKey: fresh.portfolioKey,
    phase: submission.phase,
    digest,
    submittedAt: new Date().toISOString(),
  };
  state.inFlight.push(inFlight);
  writeState(state);

  // Sign first, so that the hash is recorded and reported to YDS even if the
  // broadcast outcome is unknown. Only a CheckTx rejection skips the report.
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
    // Claims carry Merkle proofs, which can take the tx past the usual
    // 400_000 gas: size it from a simulation, at the same price.
    const simulated = await client.simulate(address, [msg], '');
    const gas = Math.max(MIN_AGORIC_GAS, Math.ceil(simulated * 1.5));
    const fee = {
      gas: `${gas}`,
      amount: [{ denom: 'ubld', amount: `${Math.ceil(gas * UBLD_PER_GAS)}` }],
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
      state.inFlight = state.inFlight.filter(f => f !== inFlight);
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
  if (!state.inFlight.length) {
    console.log(`No submission in flight. ${state.history.length} in history.`);
    return EXIT.ok;
  }
  const code = await checkLock(state, {
    maxInFlight: Number.MAX_SAFE_INTEGER,
  });
  if (code !== undefined) return code;
  return state.inFlight.length ? EXIT.waiting : EXIT.ok;
};

const cmdAckFailure = (only: string | undefined) => {
  const state = readState();
  if (!state.inFlight.length) {
    console.log('No flow in flight.');
    return EXIT.ok;
  }
  const target = only && (/^\d+$/.test(only) ? `portfolio${only}` : only);
  if (!target && state.inFlight.length > 1) {
    console.log(
      `Several submissions in flight (${state.inFlight.map(f => f.portfolioKey).join(', ')}): name one with --portfolio.`,
    );
    return EXIT.error;
  }
  const cleared = target
    ? state.inFlight.find(f => f.portfolioKey === target)
    : state.inFlight[0];
  if (!cleared) {
    console.log(`No submission in flight for ${target}.`);
    return EXIT.error;
  }
  state.history.push({ ...cleared, outcome: 'cleared by ack-failure' });
  state.inFlight = state.inFlight.filter(f => f !== cleared);
  writeState(state);
  console.log(`Cleared ${cleared.portfolioKey}.`);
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
    'dust-override': { type: 'boolean' },
    'max-step-gas': { type: 'string' },
    'slippage-override': { type: 'string' },
    'allow-non-cash': { type: 'boolean' },
    'allow-running': { type: 'string' },
    'max-in-flight': { type: 'string' },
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
      return cmdNext(
        phase,
        values.portfolio,
        !!values['dust-override'],
        values['max-step-gas'],
        values['slippage-override'],
        !!values['allow-non-cash'],
        values['allow-running'],
        values['max-in-flight'],
      );
    case 'submit':
      if (rest.length !== 1) break;
      return cmdSubmit(rest[0], values.confirm, !!values['dry-run']);
    case 'status':
      return cmdStatus();
    case 'ack-failure':
      return cmdAckFailure(values.portfolio);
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
