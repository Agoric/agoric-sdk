#!/usr/bin/env -S node --import ts-blank-space/register
/* global process */
/**
 * @file Credit the Agoric owners of cosmos-owned portfolios with what the
 * wind-down paid the recovery account for them (AGO-1813, AGO-1851).
 *
 * The recovery account's funds are brought to an Agoric account off-chain
 * (e.g. through Skip.go), in the denom the route delivers (USDC.inj). This
 * tool then sends each owner's smart wallet what its portfolio's `withdraw`
 * flows paid the recovery account (see `../src/wind-down-tool/credit.ts`).
 *
 * Commands:
 *
 * - `report`: what is owed, to whom, and what is ready to send (read-only).
 * - `next [--portfolio <id>]`: write a submission file of the ready credits
 *   (or that portfolio's), with its digest.
 * - `submit <file> --confirm <digest> [--dry-run]`: plan again, check that
 *   nothing changed, and send one bank transaction per credit, back to back
 *   at consecutive sequence numbers, each with a memo naming the flows it
 *   covers and a timeout height, so that a transaction whose outcome is
 *   unknown can't land after a retry.
 * - `status`: settle the credits whose outcome was unknown.
 *
 * Owners: YDS reports a portfolio's owner, and the owner's smart wallet must
 * confirm it: its offers published the portfolio.
 *
 * Exit codes, for agents: 0 ok, 2 waiting on a transaction, 3 nothing left
 * to do, 4 refused or needs attention, 1 error.
 *
 * Environment (also read from `$DOTENV`, default `.env.wind-down`):
 * CONTRACT_INSTANCE (ymax0 | ymax1), AGORIC_NET (default main),
 * YDS_URL (default per instance), STATE_DIR,
 * RECOVERY_AGORIC_ADDRESS_YMAX0 / _YMAX1 (the crediting account; ymax0 has a
 * default), RECOVERY_PRIVATE_KEY_YMAX0 / _YMAX1 (submit only: its secp256k1
 * private key, hex; never printed).
 */
import '@endo/init/pre-remoting.js';
import '../src/shims.cjs';
import '../src/lockdown.js';

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';

import { fromHex } from '@cosmjs/encoding';
import { decodeTxRaw, DirectSecp256k1Wallet } from '@cosmjs/proto-signing';
import {
  BroadcastTxError,
  SigningStargateClient,
  StargateClient,
} from '@cosmjs/stargate';
import { TxRaw } from '@agoric/cosmic-proto/cosmos/tx/v1beta1/tx.js';

import {
  fetchEnvNetworkConfig,
  makeSmartWalletKit,
} from '@agoric/client-utils';
import { CaipChainIds } from '@agoric/portfolio-api/src/constants.js';
import { parseAccountId } from '@agoric/orchestration/src/utils/address.js';

import { signThenBroadcast } from '../src/wind-down-tool/broadcast.ts';
import {
  compareCredits,
  isRecoveryPayout,
  parseCreditMemo,
  planCredits,
  type CreditPhasePlan,
  type CreditPlan,
  type OwnerCheck,
  type PortfolioKey,
  type PriorCredit,
  type RecoveryPayout,
} from '../src/wind-down-tool/credit.ts';
import {
  parseWithBigints,
  stringifyCanonical,
  SUBMISSION_MAX_AGE_MS,
} from '../src/wind-down-tool/submission.ts';
import { formatUsd } from '../src/wind-down-tool/exit-phase.ts';

const EXIT = { ok: 0, error: 1, waiting: 2, done: 3, refused: 4 } as const;

/** The crediting account per instance, on mainnet. */
const DEFAULT_RECOVERY_AGORIC_ADDRESS: Partial<Record<string, string>> = harden(
  { ymax0: 'agoric12wsywne726ya2e39g33969ppy9ce0w5hslsdx6' },
);

/** The vbank asset the off-chain route delivers. */
const CREDIT_ISSUER_NAME = 'USDC.inj';

/** A bank send, with a margin; priced like the planner's transactions. */
const SEND_GAS = 120_000;
const UBLD_PER_GAS = 0.025;
/** Blocks after which an unconfirmed credit can no longer land. */
const TIMEOUT_BLOCKS = 30n;

const usage = `Usage: ./scripts/wind-down-credit.ts <command> [options]

  report [--json] [--owner <portfolioN=agoric1…>...]
                                       what is owed, to whom (read-only)
  next [--portfolio <id>] [--owner <portfolioN=agoric1…>...]
                                       write a submission of the ready credits;
                                       --owner names the owner of a
                                       portfolio YDS has none for (still
                                       confirmed by its smart wallet)
  submit <file> --confirm <digest> [--dry-run]
                                       send them, one bank send per credit
  status                               settle a credit of unknown outcome`;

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
const INSTANCE = contract.toUpperCase();
const agoricNet = env.AGORIC_NET || 'main';
const ydsUrl = (
  env.YDS_URL ||
  (contract === 'ymax0' ? 'https://main0.ymax.app' : 'https://ymax.app')
).replace(/\/*$/, '');
const stateDir = env.STATE_DIR || join('wind-down-state', contract);
const statePath = join(stateDir, 'credit-state.json');
const fromAddress =
  env[`RECOVERY_AGORIC_ADDRESS_${INSTANCE}`] ||
  (agoricNet === 'main' ? DEFAULT_RECOVERY_AGORIC_ADDRESS[contract] : '');
if (!fromAddress) {
  console.error(`RECOVERY_AGORIC_ADDRESS_${INSTANCE} is required`);
  process.exit(EXIT.error);
}

/** A credit, from signing until its outcome is known. */
type SentCredit = {
  portfolioKey: PortfolioKey;
  flowKeys: string[];
  owner: string;
  amount: bigint;
  txHash: string;
  /** The account sequence it was signed at. */
  sequence: number;
  timeoutHeight: bigint;
  sentAt: string;
  outcome?: string;
};
/** `pending`: signed, outcome not yet known; settled into `history`. */
type CreditState = { pending?: SentCredit[]; history: SentCredit[] };

const readState = (): CreditState =>
  existsSync(statePath)
    ? parseWithBigints<CreditState>(readFileSync(statePath, 'utf8'))
    : { history: [] };
const writeState = (state: CreditState) => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, `${stringifyCanonical(state, 2)}\n`);
};

type CreditSubmission = {
  version: 1;
  kind: 'credit';
  contract: string;
  createdAt: string;
  from: string;
  denom: string;
  credits: CreditPlan[];
  /** Owners given where YDS has none; submit plans with them too. */
  ownerHints?: OwnerHints;
};
const digestOfCredit = (s: CreditSubmission) =>
  createHash('sha256').update(stringifyCanonical(s)).digest('hex').slice(0, 16);

// ----- chain and API access -----

const delay = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));
const networkConfig = await fetchEnvNetworkConfig({
  env: { AGORIC_NET: agoricNet },
  fetch,
});
const walletUtils = await makeSmartWalletKit({ fetch, delay }, networkConfig);
const rpcAddr = networkConfig.rpcAddrs[0];

/** The Agoric RPC node rate-limits queries: space them, retry on 429. */
const SPACING_MS = 100;
let nextSlotAt = 0;
const slot = async () => {
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + SPACING_MS;
  if (at > now) await delay(at - now);
};
const readPublished = async <T>(path: string): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    await slot();
    try {
      return (await walletUtils.readPublished(path as any)) as T;
    } catch (err) {
      if (attempt >= 5 || !/HTTP 429/.test(String(err?.message))) throw err;
      await delay(2_000 * attempt);
    }
  }
};

const getCreditDenom = () => {
  const { vbankAsset } = walletUtils.agoricNames as unknown as {
    vbankAsset: Record<string, { issuerName: string }>;
  };
  const denom = Object.entries(vbankAsset).find(
    ([_d, a]) => a.issuerName === CREDIT_ISSUER_NAME,
  )?.[0];
  if (!denom) throw Error(`no ${CREDIT_ISSUER_NAME} vbank asset`);
  return denom;
};

/** The chain name of the contract's recovery account, e.g. `Base`. */
const getRecoveryChain = async (): Promise<string> => {
  const record = await readPublished<{ windDownRecoveryAccount?: string }>(
    contract,
  );
  const accountId =
    record.windDownRecoveryAccount ??
    Fail(`${contract} has no windDownRecoveryAccount`);
  const { namespace, reference } = parseAccountId(accountId as any);
  const caip = `${namespace}:${reference}`;
  const chain = Object.entries(CaipChainIds.mainnet).find(
    ([_name, id]) => id === caip,
  )?.[0];
  return chain ?? Fail(`unknown chain for recovery account ${accountId}`);
};

function Fail(message: string): never {
  throw Error(message);
}

type StatusView = { sourceAccountId?: string; flowCount?: number };

const listPortfolioKeys = async (): Promise<PortfolioKey[]> => {
  const keys: string[] = await walletUtils.vstorage.keys(
    `published.${contract}.portfolios`,
  );
  return keys
    .filter(k => /^portfolio\d+$/.test(k))
    .sort((a, b) => Number(a.slice(9)) - Number(b.slice(9))) as any;
};

/** The payouts to the recovery account, from every portfolio's flows. */
const getRecoveryPayouts = async (
  recoveryChain: string,
): Promise<RecoveryPayout[]> => {
  const payouts: RecoveryPayout[] = [];
  for (const key of await listPortfolioKeys()) {
    const status = await readPublished<StatusView>(
      `${contract}.portfolios.${key}`,
    );
    // An EVM-owned portfolio is paid at its owner, never the recovery.
    if (status.sourceAccountId) continue;
    for (let i = 1; i <= Number(status.flowCount ?? 0); i += 1) {
      const flowKey = `flow${i}` as const;
      let flow: {
        type?: string;
        state?: string;
        toChain?: string;
        amount?: { value: bigint };
      };
      try {
        flow = await readPublished(
          `${contract}.portfolios.${key}.flows.${flowKey}`,
        );
      } catch (err) {
        // Some flows were never published, or published empty.
        if (
          /no data|not found|could not get|Unexpected end of JSON/i.test(
            String(err?.message),
          )
        )
          continue;
        throw err;
      }
      if (isRecoveryPayout(flow, recoveryChain) && flow.amount) {
        payouts.push({
          portfolioKey: key,
          flowKey,
          amount: flow.amount.value,
        });
      }
    }
  }
  return payouts;
};

/** Credits already sent, read back from the crediting account's memos. */
const getPriorCredits = async (
  client: StargateClient,
): Promise<PriorCredit[]> => {
  const txs = await client.searchTx([
    { key: 'message.sender', value: fromAddress },
  ]);
  const credits: PriorCredit[] = [];
  for (const tx of txs) {
    if (tx.code !== 0) continue;
    const parsed = parseCreditMemo(decodeTxRaw(tx.tx).body.memo);
    if (parsed) credits.push({ ...parsed, txHash: tx.hash });
  }
  return credits;
};

/**
 * Owners to use where YDS has none (`--owner portfolio20=agoric1…`), e.g.
 * found from the wallet offer that opened the portfolio. Each is still
 * confirmed by its smart wallet, like an owner YDS reports.
 */
type OwnerHints = Partial<Record<PortfolioKey, string>>;

/**
 * The owner YDS reports, or else the hint given for the portfolio, confirmed
 * by its smart wallet: its offers published the portfolio.
 */
const checkOwner = async (
  key: PortfolioKey,
  hint?: string,
): Promise<OwnerCheck> => {
  let address: string | undefined;
  try {
    const resp = await fetch(`${ydsUrl}/portfolios/${key}`);
    if (!resp.ok) throw Error(`HTTP ${resp.status}`);
    ({
      data: { walletAddress: address },
    } = (await resp.json()) as { data: { walletAddress?: string } });
  } catch (err) {
    return { confirmed: false, reason: `YDS owner lookup: ${err.message}` };
  }
  if (hint) {
    if (address && address !== hint) {
      return {
        address,
        confirmed: false,
        reason: `YDS reports owner ${address}, not the given ${hint}`,
      };
    }
    address = hint;
  }
  if (!address || !/^agoric1[02-9ac-hj-np-z]{38,}$/.test(address)) {
    return {
      ...(address && { address }),
      confirmed: false,
      reason: `YDS owner is not an Agoric account: ${address}`,
    };
  }
  const path = `published.${contract}.portfolios.${key}`;
  try {
    const current = await readPublished<{
      offerToPublicSubscriberPaths?: [string, Record<string, string>][];
    }>(`wallet.${address}.current`);
    const published = (current.offerToPublicSubscriberPaths ?? []).some(
      ([_offerId, paths]) => Object.values(paths).includes(path),
    );
    return published
      ? { address, confirmed: true }
      : {
          address,
          confirmed: false,
          reason: `the smart wallet ${address} did not publish ${path}`,
        };
  } catch (err) {
    return {
      address,
      confirmed: false,
      reason: `smart wallet ${address}: ${err.message}`,
    };
  }
};

/**
 * Settle the pending credits: each landed, failed, or expired (past its
 * timeout height without landing). Returns how many are still pending.
 */
const settlePending = async (
  client: StargateClient,
  state: CreditState,
): Promise<number> => {
  if (!state.pending?.length) return 0;
  const height = BigInt(await client.getHeight());
  const still: SentCredit[] = [];
  for (const sent of state.pending) {
    const tx = await client.getTx(sent.txHash);
    let outcome: string | undefined;
    if (tx) {
      outcome = tx.code === 0 ? 'done' : `failed: code ${tx.code} ${tx.rawLog}`;
    } else if (height > sent.timeoutHeight) {
      outcome = 'expired: never landed';
    }
    if (!outcome) {
      still.push(sent);
      continue;
    }
    state.history.push({ ...sent, outcome });
    console.log(`${sent.portfolioKey} credit ${sent.txHash}: ${outcome}`);
  }
  if (still.length) state.pending = still;
  else delete state.pending;
  writeState(state);
  return still.length;
};

const plan = async (
  client: StargateClient,
  ownerHints: OwnerHints,
  only?: PortfolioKey,
): Promise<{ denom: string; ubld: bigint; result: CreditPhasePlan }> => {
  const denom = getCreditDenom();
  const recoveryChain = await getRecoveryChain();
  const [payouts, priorCredits, balance, ubld] = await Promise.all([
    getRecoveryPayouts(recoveryChain),
    getPriorCredits(client),
    client.getBalance(fromAddress, denom),
    client.getBalance(fromAddress, 'ubld'),
  ]);
  const relevant = only
    ? payouts.filter(p => p.portfolioKey === only)
    : payouts;
  const credited = new Set(
    priorCredits.flatMap(c =>
      c.contract === contract
        ? c.flowKeys.map(f => `${c.portfolioKey}.${f}`)
        : [],
    ),
  );
  const owedKeys = [
    ...new Set(
      relevant
        .filter(p => !credited.has(`${p.portfolioKey}.${p.flowKey}`))
        .map(p => p.portfolioKey),
    ),
  ];
  const owners: Record<string, OwnerCheck> = {};
  for (const key of owedKeys) {
    owners[key] = await checkOwner(key, ownerHints[key]);
  }
  const result = planCredits({
    contract,
    payouts: relevant,
    priorCredits,
    owners,
    balance: BigInt(balance.amount),
  });
  return { denom, ubld: BigInt(ubld.amount), result };
};

const feeUbld = BigInt(Math.ceil(SEND_GAS * UBLD_PER_GAS));

const show = (
  { credits, readyUusd, owedUusd, flags }: CreditPhasePlan,
  ubld: bigint,
) => {
  for (const c of credits) {
    console.log(
      `${c.ready ? '🟢' : '⏸️ '} ${c.portfolioKey}: ${formatUsd(c.amount)} (${c.amount}) to ${c.owner ?? '?'} for ${c.flowKeys.join(',')}`,
    );
    for (const f of c.flags) console.log(`  ⚠️ ${f}`);
  }
  for (const f of flags) console.log(`⚠️ ${f}`);
  const ready = credits.filter(c => c.ready).length;
  console.log(
    `\nOwed ${formatUsd(owedUusd)} over ${credits.length} portfolio(s); ready ${formatUsd(readyUusd)} over ${ready}.`,
  );
  const fees = feeUbld * BigInt(ready);
  if (ubld < fees) {
    console.log(
      `⚠️ ${fromAddress} holds ${ubld} ubld, short of ${fees} ubld for ${ready} credit fee(s).`,
    );
  }
};

// ----- commands -----

const cmdReport = async (json: boolean, ownerHints: OwnerHints) => {
  const client = await StargateClient.connect(rpcAddr);
  const { denom, ubld, result } = await plan(client, ownerHints);
  if (json) {
    console.log(
      stringifyCanonical({ from: fromAddress, denom, ubld, ...result }, 2),
    );
  } else {
    console.log(
      `Crediting from ${fromAddress} in ${denom} (${CREDIT_ISSUER_NAME})\n`,
    );
    show(result, ubld);
  }
  return result.credits.length ? EXIT.ok : EXIT.done;
};

const cmdNext = async (ownerHints: OwnerHints, only?: PortfolioKey) => {
  const client = await StargateClient.connect(rpcAddr);
  const state = readState();
  if (await settlePending(client, state)) {
    console.log(
      `Waiting: ${state.pending!.map(p => p.txHash).join(', ')} have no outcome yet; run status.`,
    );
    return EXIT.waiting;
  }
  const { denom, ubld, result } = await plan(client, ownerHints, only);
  show(result, ubld);
  const credits = result.credits.filter(c => c.ready);
  if (!credits.length) {
    console.log('\nNothing ready to send.');
    return result.credits.length ? EXIT.refused : EXIT.done;
  }
  if (ubld < feeUbld * BigInt(credits.length)) {
    console.log('\nRefused: not enough BLD for the fees.');
    return EXIT.refused;
  }
  const submission: CreditSubmission = {
    version: 1,
    kind: 'credit',
    contract,
    createdAt: new Date().toISOString(),
    from: fromAddress,
    denom,
    credits,
    ...(Object.keys(ownerHints).length && { ownerHints }),
  };
  const digest = digestOfCredit(submission);
  const dir = join(stateDir, 'submissions');
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `${submission.createdAt.replace(/[:.]/g, '-')}-credit${only ? `-${only}` : ''}.json`,
  );
  writeFileSync(file, `${stringifyCanonical(submission, 2)}\n`);
  console.log(`\nSubmission: ${file}\nDigest:     ${digest}`);
  console.log(
    `\nTo send ${credits.length} credit(s), ${formatUsd(result.readyUusd)} in all, within 15 minutes:\n  ./scripts/wind-down-credit.ts submit ${file} --confirm ${digest}`,
  );
  return EXIT.ok;
};

const cmdSubmit = async (file: string, confirm: string, dryRun: boolean) => {
  const submission = parseWithBigints<CreditSubmission>(
    readFileSync(file, 'utf8'),
  );
  const digest = digestOfCredit(submission);
  if (digest !== confirm) {
    console.log(`Refused: the file's digest is ${digest}, not ${confirm}.`);
    return EXIT.refused;
  }
  if (submission.kind !== 'credit' || submission.contract !== contract) {
    console.log(`Refused: not a ${contract} credit submission.`);
    return EXIT.refused;
  }
  if (submission.from !== fromAddress) {
    console.log(`Refused: made for ${submission.from}, not ${fromAddress}.`);
    return EXIT.refused;
  }
  if (Date.now() - Date.parse(submission.createdAt) > SUBMISSION_MAX_AGE_MS) {
    console.log('Refused: the submission is older than 15 minutes.');
    return EXIT.refused;
  }
  const readClient = await StargateClient.connect(rpcAddr);
  const state = readState();
  if (await settlePending(readClient, state)) {
    console.log(
      `Waiting: ${state.pending!.map(p => p.txHash).join(', ')} have no outcome yet; run status.`,
    );
    return EXIT.waiting;
  }
  const { denom, ubld, result } = await plan(
    readClient,
    submission.ownerHints ?? {},
  );
  if (denom !== submission.denom) {
    console.log(`Refused: the denom is now ${denom}.`);
    return EXIT.refused;
  }
  const problems = compareCredits(submission.credits, result.credits);
  // The fresh plan checks the balance for every credit; only the confirmed
  // ones are sent, which needs no more.
  if (problems.length) {
    console.log('Refused: the credits changed since review:');
    for (const p of problems) console.log(`  - ${p}`);
    return EXIT.refused;
  }
  if (ubld < feeUbld * BigInt(submission.credits.length)) {
    console.log('Refused: not enough BLD for the fees.');
    return EXIT.refused;
  }
  if (dryRun) {
    console.log('Dry run; would send:');
    for (const c of submission.credits) {
      console.log(`  ${c.amount} ${denom} to ${c.owner}, memo "${c.memo}"`);
    }
    return EXIT.ok;
  }

  const keyVar = `RECOVERY_PRIVATE_KEY_${INSTANCE}`;
  const keyHex = (env[keyVar] ?? '').replace(/^0x/, '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
    console.error(`${keyVar} (64 hex digits) is required to submit`);
    return EXIT.error;
  }
  const signer = await DirectSecp256k1Wallet.fromKey(fromHex(keyHex), 'agoric');
  const [{ address }] = await signer.getAccounts();
  if (address !== fromAddress) {
    console.error(
      `Refused: ${keyVar} signs as ${address}, not ${fromAddress}. Nothing was sent.`,
    );
    return EXIT.error;
  }
  const client = await SigningStargateClient.connectWithSigner(rpcAddr, signer);
  const fee = {
    gas: `${SEND_GAS}`,
    amount: [{ denom: 'ubld', amount: `${feeUbld}` }],
  };
  // Sign each credit at the next sequence number, without waiting for the
  // previous one to land. A CheckTx rejection doesn't consume its sequence,
  // so the ones after it can't land either: stop there.
  const chainId = await client.getChainId();
  const { accountNumber, sequence } = await client.getSequence(fromAddress);
  const timeoutHeight = BigInt(await client.getHeight()) + TIMEOUT_BLOCKS;
  state.pending = [];
  for (const [i, c] of submission.credits.entries()) {
    const msg = {
      typeUrl: '/cosmos.bank.v1beta1.MsgSend',
      value: {
        fromAddress,
        toAddress: c.owner!,
        amount: [{ denom, amount: `${c.amount}` }],
      },
    };
    const sent: SentCredit = {
      portfolioKey: c.portfolioKey,
      flowKeys: c.flowKeys,
      owner: c.owner!,
      amount: c.amount,
      txHash: '',
      sequence: sequence + i,
      timeoutHeight,
      sentAt: new Date().toISOString(),
    };
    try {
      const { broadcastError } = await signThenBroadcast({
        sign: async () =>
          TxRaw.encode(
            await client.sign(
              fromAddress,
              [msg],
              fee,
              c.memo,
              { accountNumber, sequence: sequence + i, chainId },
              timeoutHeight,
            ),
          ).finish(),
        broadcastSync: txBytes => client.broadcastTxSync(txBytes),
        isCheckTxRejection: err => err instanceof BroadcastTxError,
        onSigned: hash => {
          sent.txHash = hash;
          state.pending!.push(sent);
          writeState(state);
        },
        onBroadcast: async () => {},
      });
      if (broadcastError) {
        console.log(
          `❓ ${c.portfolioKey}: ${sent.txHash}: broadcast outcome unknown (${(broadcastError as Error).message}); stopping, run status.`,
        );
        break;
      }
      console.log(
        `Sent ${c.portfolioKey}: ${formatUsd(c.amount)} to ${c.owner} at sequence ${sent.sequence}, tx ${sent.txHash}`,
      );
    } catch (err) {
      if (sent.txHash) {
        state.pending = state.pending!.filter(p => p !== sent);
        state.history.push({ ...sent, outcome: `not sent: ${err.message}` });
        writeState(state);
      }
      console.log(`❌ ${c.portfolioKey}: not sent: ${err.message}. Stopping.`);
      break;
    }
  }
  // Follow them until each lands or times out.
  for (let i = 0; i < 40 && (await settlePending(readClient, state)); i += 1) {
    await delay(3_000);
  }
  const ours = new Set(submission.credits.map(c => c.portfolioKey));
  const settled = state.history.filter(
    h => ours.has(h.portfolioKey) && h.sentAt >= submission.createdAt,
  );
  const done = settled.filter(h => h.outcome === 'done');
  console.log(
    `\n${done.length} of ${submission.credits.length} credit(s) done${state.pending ? `; ${state.pending.length} without outcome yet (run status)` : ''}.`,
  );
  if (state.pending) return EXIT.waiting;
  return done.length === submission.credits.length ? EXIT.ok : EXIT.refused;
};

const cmdStatus = async () => {
  const client = await StargateClient.connect(rpcAddr);
  const state = readState();
  if (!state.pending?.length) {
    console.log('No credit pending.');
    return EXIT.ok;
  }
  if (await settlePending(client, state)) {
    for (const p of state.pending!) {
      console.log(
        `${p.portfolioKey}: ${p.txHash} (sequence ${p.sequence}) has no outcome yet; times out after height ${p.timeoutHeight}.`,
      );
    }
    return EXIT.waiting;
  }
  return EXIT.ok;
};

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    portfolio: { type: 'string' },
    owner: { type: 'string', multiple: true },
    confirm: { type: 'string' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
  },
});
const [command, ...rest] = positionals;
/** `--owner portfolio20=agoric1…`, repeatable. */
const ownerHints: OwnerHints = {};
for (const spec of values.owner ?? []) {
  const m = /^(?:portfolio)?(\d+)=(agoric1[02-9ac-hj-np-z]{38,})$/.exec(spec);
  if (!m) {
    console.error(`--owner must be portfolio<id>=agoric1…, not ${spec}`);
    process.exit(EXIT.error);
  }
  ownerHints[`portfolio${m[1]}` as PortfolioKey] = m[2];
}
const portfolio = values.portfolio
  ? (`portfolio${values.portfolio.replace(/^portfolio/, '')}` as PortfolioKey)
  : undefined;
try {
  let code: number;
  switch (command) {
    case 'report':
      code = await cmdReport(!!values.json, ownerHints);
      break;
    case 'next':
      code = await cmdNext(ownerHints, portfolio);
      break;
    case 'submit':
      if (!rest[0] || !values.confirm) {
        console.error(usage);
        code = EXIT.error;
        break;
      }
      code = await cmdSubmit(rest[0], values.confirm, !!values['dry-run']);
      break;
    case 'status':
      code = await cmdStatus();
      break;
    default:
      console.error(usage);
      code = EXIT.error;
  }
  process.exit(code);
} catch (err) {
  console.error(err);
  process.exit(EXIT.error);
}
