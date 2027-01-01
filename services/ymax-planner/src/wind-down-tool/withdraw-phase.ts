/**
 * @file Wind-down payouts: pay the USDC in a portfolio's EVM accounts out to
 * its EVM owner, in one `withdraw` flow per portfolio (AGO-1813).
 *
 * Pure planning, like the other phases: every input is an observation passed
 * in. The contract pays an EVM owner only on the chain the portfolio was
 * opened from (`sourceAccountId`). A cosmos-owned portfolio, which has no EVM
 * owner, is paid to the contract's wind-down recovery account instead, if it
 * has one, on that account's chain, for off-chain reimbursement (AGO-1851).
 * Either way, the flow:
 *
 * - moves the USDC in the accounts on other EVM chains to the payout chain's
 *   account, by CCTPv2 (standard transfer, no fee), all at once;
 * - then pays the payout chain's account out to the owner (`@X -> -X`), once
 *   every transfer has landed.
 *
 * Only cash is paid out: the earlier phases turn positions and rewards into
 * cash. A portfolio that still holds anything else (a position or a reward
 * token, stuck or not) is held back unless `allowNonCash` is set, so that
 * each owner gets one payout. Positions the exit phase leaves as dust, and
 * reward tokens the swap phase leaves as dust, don't count: they would never
 * be turned into cash. USDC in the Agoric account moves to the Noble account
 * by IBC, and from there, with Noble's own, to the payout chain by CCTP (v1,
 * from Noble), alongside the other transfers, when the two together are at
 * least the route's minimum (1 USDC).
 * Without a recovery account, cosmos-owned portfolios are not paid. The
 * contract creates the portfolio's account on the recovery chain if it has
 * none, as the first transfer there runs. It refuses a payout while an
 * ownership transfer is pending.
 *
 * A chain's USDC is moved only when it is not dust: at least `gasMultiple`
 * times the gas of the transfer, at least the CCTPv2 minimum, and, with
 * everything the portfolio holds on that chain, at least `minChainUusd`. The
 * payout itself must be worth `gasMultiple` times its own gas. If a transfer
 * worth making has to wait for gas, the whole payout waits.
 */
import { ACCOUNT_DUST_EPSILON } from '@agoric/portfolio-api';

import {
  BLD_PER_STEP_UBLD,
  classifyPosition,
  DEFAULT_THRESHOLDS,
  dustStepGasUusd,
  formatUsd,
  type ChainConditions,
  type PlainStep,
  type PortfolioPhasePlan,
  type PortfolioStatusView,
  type PositionDecision,
  runningFlows,
  type WindDownThresholds,
} from './exit-phase.ts';
import { swapKey, type RewardTokenBalance } from './swap-phase.ts';

/** micro-USD (or micro-USDC, treated at parity) */
type Uusd = bigint;

const bigintMax = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));

export type WithdrawPlanArgs = {
  portfolioKey: `portfolio${number}`;
  status: PortfolioStatusView & { accountIdByChain: Record<string, string> };
  /**
   * Observed balances: the USDC of each EVM account (`@Chain`), and the value
   * of each position. Undefined if it couldn't be read.
   */
  balances: Record<string, Uusd | undefined>;
  /** Reward tokens the EVM accounts hold (other than USDC). */
  rewardTokens: RewardTokenBalance[];
  /**
   * USDC in the Agoric and Noble accounts, by place; undefined if it couldn't
   * be read. Both move to the payout chain through Noble.
   */
  cosmosCash: Record<string, Uusd | undefined>;
  chains: Record<string, ChainConditions>;
  /** The chain of the payee: the EVM owner, or else the recovery account. */
  payoutChain?: string;
  /**
   * The contract's wind-down recovery account (CAIP-10), which it pays for a
   * portfolio without an EVM owner. Undefined if it has none.
   */
  recoveryAccountId?: string;
  /**
   * The CCTPv2 minimum from one EVM chain to another, or undefined if there
   * is no such route.
   */
  cctpV2Min: (src: string, dest: string) => Uusd | undefined;
  /**
   * The CCTP minimum from Noble to an EVM chain, or undefined if there is no
   * such route.
   */
  cctpFromNobleMin?: (dest: string) => Uusd | undefined;
  thresholds?: WindDownThresholds;
  /** Pay out even though non-cash holdings remain. */
  allowNonCash?: boolean;
  /** Positions the exit phase leaves as dust: they don't hold a payout back. */
  exitDust?: ReadonlySet<string>;
  /**
   * Reward tokens the swap phase leaves as dust, by `swapKey`: they don't
   * hold a payout back.
   */
  swapDust?: ReadonlySet<string>;
};

/** What is left in the portfolio other than cash, as decisions to report. */
const nonCashHoldings = ({
  status,
  balances,
  rewardTokens,
  exitDust,
  swapDust,
}: WithdrawPlanArgs): PositionDecision[] => {
  const held: PositionDecision[] = [];
  for (const place of status.positionKeys) {
    const balanceUusd = balances[place];
    // Below the dust epsilon, the planner and UI treat a position as empty.
    if (balanceUusd !== undefined && balanceUusd < ACCOUNT_DUST_EPSILON) {
      continue;
    }
    if (exitDust?.has(place)) continue;
    held.push({
      place,
      chain: classifyPosition(place)?.chain,
      ...(balanceUusd !== undefined && { balanceUusd }),
      action: 'report-only',
      reason:
        balanceUusd === undefined
          ? 'position not read; not cash'
          : 'position; not cash',
    });
  }
  for (const t of rewardTokens) {
    if (t.amount === 0n) continue;
    if (
      t.referenceUusd !== undefined &&
      t.referenceUusd < ACCOUNT_DUST_EPSILON
    ) {
      continue;
    }
    if (swapDust?.has(swapKey(t.chain, t.tokenId))) continue;
    held.push({
      place: `@${t.chain}`,
      chain: t.chain,
      token: t.symbol ?? t.tokenId,
      ...(t.referenceUusd !== undefined && { balanceUusd: t.referenceUusd }),
      action: 'report-only',
      reason: 'reward token; not cash',
    });
  }
  return held;
};

/** Plan one portfolio's payout to its EVM owner, in one flow. */
export const planWithdrawPhase = (
  args: WithdrawPlanArgs,
): PortfolioPhasePlan => {
  const {
    portfolioKey,
    status,
    balances,
    cosmosCash,
    chains,
    payoutChain,
    recoveryAccountId,
    cctpV2Min,
    cctpFromNobleMin = () => undefined,
    allowNonCash = false,
  } = args;
  const payee = status.sourceAccountId ?? recoveryAccountId;
  const paysRecovery = !status.sourceAccountId && !!recoveryAccountId;
  const thresholds = args.thresholds ?? DEFAULT_THRESHOLDS;
  const portfolioId = Number(portfolioKey.replace(/^portfolio/, ''));
  const decisions: PositionDecision[] = [];
  const flags: string[] = [];
  const steps: PlainStep[] = [];

  const finish = (): PortfolioPhasePlan => {
    const { ready, flag: flowFlag } = runningFlows(status);
    const moveUusd = steps.length ? steps[steps.length - 1].amount : 0n;
    if (steps.length) {
      if (paysRecovery) {
        flags.unshift(
          `pays the recovery account ${recoveryAccountId} on ${payoutChain}, for off-chain reimbursement: the portfolio has no EVM owner`,
        );
        if (!status.accountIdByChain[payoutChain!]) {
          flags.push(
            `the portfolio has no ${payoutChain} account: the first transfer creates it`,
          );
        }
      }
      if (flowFlag) flags.unshift(flowFlag);
      if (moveUusd >= thresholds.largeFlowUusd) {
        flags.push(`large payout: ${formatUsd(moveUusd)}`);
      }
      for (const d of decisions) {
        if (d.action === 'deferred') {
          flags.push(`${d.place} deferred: ${d.reason}`);
        }
      }
      for (const d of decisions) {
        if (
          d.action === 'report-only' &&
          (d.place === '@agoric' || d.place === '@noble')
        ) {
          flags.push(
            `${d.place} cash not paid out: ${formatUsd(d.balanceUusd ?? 0n)}`,
          );
        }
      }
    }
    const last = steps.length - 1;
    // The transfers run at once, except Noble's CCTP, which waits for the
    // Agoric cash it carries; the payout waits for all of them.
    const ibcIndex = steps.findIndex(st => st.src === '@agoric');
    const cctpFromNobleIndex = steps.findIndex(st => st.src === '@noble');
    const order: [number, number[]][] =
      last > 0
        ? [
            ...(ibcIndex >= 0 && cctpFromNobleIndex >= 0
              ? [[cctpFromNobleIndex, [ibcIndex]] as [number, number[]]]
              : []),
            [last, [...Array(last).keys()]],
          ]
        : [];
    return harden({
      portfolioKey,
      portfolioId,
      type: 'withdraw' as const,
      syncState: {
        policyVersion: status.policyVersion,
        rebalanceCount: status.rebalanceCount,
      },
      ...(payoutChain && { payoutChain }),
      ...(payoutChain && payee && { payee }),
      ready,
      steps,
      ...(last > 0 && { order }),
      holdings: [],
      decisions,
      moveUusd,
      flags,
    });
  };

  const nonCash = nonCashHoldings(args);
  decisions.push(...nonCash);
  const noPayout = !payee
    ? 'cosmos-owned portfolio: no EVM owner to pay, and no recovery account'
    : !payoutChain
      ? `unknown payout chain for ${payee}`
      : undefined;
  // Agoric and Noble cash is paid out with the rest, unless nothing is.
  for (const [place, uusd] of noPayout ? Object.entries(cosmosCash) : []) {
    if (uusd === undefined || uusd < ACCOUNT_DUST_EPSILON) continue;
    decisions.push({
      place,
      chain: place.slice(1),
      balanceUusd: uusd,
      action: 'report-only',
      reason: noPayout,
    });
  }

  /** Everything the portfolio holds per EVM chain: cash and positions. */
  const chainTotals = new Map<string, Uusd>();
  const addToChain = (chain: string | undefined, uusd: Uusd | undefined) => {
    if (!chain || !uusd) return;
    chainTotals.set(chain, (chainTotals.get(chain) ?? 0n) + uusd);
  };
  for (const [place, uusd] of Object.entries(balances)) {
    addToChain(
      place.startsWith('@') ? place.slice(1) : classifyPosition(place)?.chain,
      uusd,
    );
  }

  /** The USDC of each EVM account, payout chain first, then by name. */
  const cash = Object.entries(balances)
    .flatMap(([place, uusd]) =>
      place.startsWith('@') ? [[place.slice(1), uusd] as const] : [],
    )
    .sort(([a], [b]) =>
      a === payoutChain ? -1 : b === payoutChain ? 1 : a < b ? -1 : 1,
    );

  const cashDecision = (
    chain: string,
    balanceUusd: Uusd | undefined,
    action: PositionDecision['action'],
    reason?: string,
  ): PositionDecision => {
    const d: PositionDecision = {
      place: `@${chain}`,
      chain,
      ...(balanceUusd !== undefined && { balanceUusd }),
      action,
      ...(reason && { reason }),
    };
    decisions.push(d);
    return d;
  };

  if (noPayout) {
    for (const [chain, uusd] of cash) {
      if (!uusd) continue;
      cashDecision(chain, uusd, 'report-only', noPayout);
    }
    return finish();
  }
  const payout = payoutChain!;

  /** Cash decisions, and the transfers worth making. */
  const transfers: { chain: string; uusd: Uusd; decision: PositionDecision }[] =
    [];
  let payoutCash: Uusd = 0n;
  let payoutDecision: PositionDecision | undefined;
  /** A transfer worth making waits for gas: the whole payout waits. */
  const waiting: string[] = [];
  for (const [chain, uusd] of cash) {
    if (uusd === undefined) {
      cashDecision(chain, uusd, 'deferred', 'balance not read');
      waiting.push(`@${chain} balance not read`);
      continue;
    }
    if (uusd < ACCOUNT_DUST_EPSILON) {
      if (uusd > 0n) cashDecision(chain, uusd, 'dust', 'below dust epsilon');
      continue;
    }
    if (chain === payout) {
      payoutCash = uusd;
      payoutDecision = cashDecision(chain, uusd, 'payout');
      continue;
    }
    const conditions = chains[chain];
    const routeMin = cctpV2Min(chain, payout);
    const chainTotal = chainTotals.get(chain) ?? 0n;
    if (routeMin === undefined) {
      cashDecision(chain, uusd, 'report-only', `no CCTPv2 route to ${payout}`);
      continue;
    }
    if (!conditions) {
      cashDecision(chain, uusd, 'deferred', 'no gas data for chain');
      waiting.push(`@${chain}: no gas data`);
      continue;
    }
    const minUusd = bigintMax(
      thresholds.minUusd,
      ACCOUNT_DUST_EPSILON,
      routeMin,
      thresholds.gasMultiple * dustStepGasUusd(conditions),
    );
    if (uusd < minUusd) {
      cashDecision(
        chain,
        uusd,
        'dust',
        `below ${formatUsd(minUusd)} (CCTPv2 minimum, ${thresholds.gasMultiple}x the gas of the transfer)`,
      );
      continue;
    }
    if (chainTotal < thresholds.minChainUusd) {
      cashDecision(
        chain,
        uusd,
        'dust',
        `${chain} holds ${formatUsd(chainTotal)} in all, below ${formatUsd(thresholds.minChainUusd)}, and is not the payout chain`,
      );
      continue;
    }
    if (!conditions.gas.ok) {
      cashDecision(chain, uusd, 'deferred', 'gas above 150% of 30-day median');
      waiting.push(`@${chain}: gas above 150% of 30-day median`);
      continue;
    }
    const decision = cashDecision(
      chain,
      uusd,
      'transfer',
      `CCTPv2 to ${payout}`,
    );
    decision.takeUusd = uusd;
    transfers.push({ chain, uusd, decision });
  }

  // Agoric's USDC goes to Noble by IBC, then with Noble's own by CCTP from
  // Noble: neither spends EVM gas.
  /** Agoric's USDC, when it goes through Noble. */
  let viaNoble: { uusd: Uusd; decision: PositionDecision } | undefined;
  const cosmosPlaces = ['@agoric', '@noble'].filter(p =>
    Object.hasOwn(cosmosCash, p),
  );
  if (cosmosPlaces.length) {
    const unread = cosmosPlaces.filter(p => cosmosCash[p] === undefined);
    const agoricUusd = cosmosCash['@agoric'] ?? 0n;
    const nobleUusd = cosmosCash['@noble'] ?? 0n;
    const moves = (uusd: Uusd) => uusd >= ACCOUNT_DUST_EPSILON;
    const cosmosTotal =
      (moves(agoricUusd) ? agoricUusd : 0n) +
      (moves(nobleUusd) ? nobleUusd : 0n);
    const routeMin = cctpFromNobleMin(payout);
    const minUusd = bigintMax(
      thresholds.minUusd,
      ACCOUNT_DUST_EPSILON,
      routeMin ?? 0n,
    );
    const each = (action: PositionDecision['action'], reason: string) => {
      for (const p of cosmosPlaces) {
        const uusd = cosmosCash[p];
        if (uusd !== undefined && uusd > 0n) {
          cashDecision(p.slice(1), uusd, action, reason);
        }
      }
    };
    if (unread.length) {
      for (const p of unread)
        cashDecision(p.slice(1), undefined, 'deferred', 'balance not read');
      waiting.push(...unread.map(p => `${p} balance not read`));
    } else if (cosmosTotal === 0n) {
      each('dust', 'below dust epsilon');
    } else if (routeMin === undefined) {
      each('report-only', `no CCTP route from Noble to ${payout}`);
    } else if (cosmosTotal < minUusd) {
      each(
        'dust',
        `Agoric and Noble hold ${formatUsd(cosmosTotal)}, below ${formatUsd(minUusd)} (CCTP minimum)`,
      );
    } else {
      if (moves(agoricUusd)) {
        const decision = cashDecision(
          'agoric',
          agoricUusd,
          'transfer',
          `IBC to Noble, then CCTP to ${payout}`,
        );
        decision.takeUusd = agoricUusd;
        viaNoble = { uusd: agoricUusd, decision };
      } else if (agoricUusd > 0n) {
        cashDecision('agoric', agoricUusd, 'dust', 'below dust epsilon');
      }
      const decision = cashDecision(
        'noble',
        nobleUusd,
        'transfer',
        `CCTP to ${payout}`,
      );
      decision.takeUusd = cosmosTotal;
      transfers.push({ chain: 'noble', uusd: cosmosTotal, decision });
    }
  }

  const total = transfers.reduce((acc, t) => acc + t.uusd, payoutCash);
  if (!payoutDecision && total > 0n) {
    payoutDecision = cashDecision(payout, 0n, 'payout');
  }
  /** Hold back the whole payout, leaving the cash where it is. */
  const holdBack = (action: PositionDecision['action'], reason: string) => {
    for (const t of viaNoble ? [...transfers, viaNoble] : transfers) {
      t.decision.action = action;
      t.decision.reason = reason;
      delete t.decision.takeUusd;
    }
    if (payoutDecision) {
      payoutDecision.action = action;
      payoutDecision.reason = reason;
      delete payoutDecision.takeUusd;
    }
  };
  if (total === 0n) return finish();
  if (status.pendingOwnerTransfer) {
    holdBack(
      'deferred',
      `an ownership transfer to ${status.pendingOwnerTransfer.evmAddress} is pending: no payout meanwhile`,
    );
    return finish();
  }

  const conditions = chains[payout];
  if (!conditions) {
    holdBack('deferred', `no gas data for ${payout}`);
    return finish();
  }
  const minPayout = bigintMax(
    thresholds.minUusd,
    ACCOUNT_DUST_EPSILON,
    thresholds.gasMultiple * dustStepGasUusd(conditions),
  );
  if (total < minPayout) {
    holdBack(
      'dust',
      `payout of ${formatUsd(total)} below ${formatUsd(minPayout)} (${thresholds.gasMultiple}x the gas of the payout)`,
    );
    return finish();
  }
  if (waiting.length) {
    holdBack('deferred', `waiting for: ${waiting.join('; ')}`);
    return finish();
  }
  if (!conditions.gas.ok) {
    holdBack('deferred', `${payout} gas above 150% of 30-day median`);
    return finish();
  }
  if (nonCash.length && !allowNonCash) {
    holdBack(
      'deferred',
      'non-cash holdings remain; pay out anyway with --allow-non-cash',
    );
    return finish();
  }

  if (viaNoble) {
    steps.push({
      src: '@agoric',
      dest: '@noble',
      amount: viaNoble.uusd,
      // IBC: no GMP fee
      fee: 0n,
    });
  }
  for (const t of transfers) {
    steps.push({
      src: `@${t.chain}`,
      dest: `@${payout}`,
      amount: t.uusd,
      fee: BLD_PER_STEP_UBLD,
      // CCTP from Noble is v1, the default.
      ...(t.chain !== 'noble' && { detail: { cctpVersion: 2n } }),
    });
  }
  steps.push({
    src: `@${payout}`,
    dest: `-${payout}`,
    amount: total,
    fee: BLD_PER_STEP_UBLD,
  });
  payoutDecision!.takeUusd = total;
  if (nonCash.length) {
    flags.push(
      `non-cash holdings remain (--allow-non-cash): ${nonCash
        .map(
          d =>
            `${d.token ? `${d.place} ${d.token}` : d.place} ${d.balanceUusd === undefined ? '?' : formatUsd(d.balanceUusd)}`,
        )
        .join(', ')}`,
    );
  }
  if (transfers.length) {
    flags.push(
      `pays out after CCTP transfers from ${transfers.map(t => t.chain).join(', ')} land (finality: ~15-20 min from EVM chains, ~1 min from Noble)`,
    );
  }
  for (const t of transfers) {
    if (t.uusd > thresholds.maxStepUusd) {
      flags.push(
        `large ${t.chain === 'noble' ? 'CCTP' : 'CCTPv2'} transfer from ${t.chain}: ${formatUsd(t.uusd)}`,
      );
    }
  }
  return finish();
};
