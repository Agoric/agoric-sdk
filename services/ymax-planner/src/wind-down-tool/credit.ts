/**
 * @file Credit the Agoric owners of cosmos-owned portfolios with what the
 * wind-down paid the recovery account for them (AGO-1813, AGO-1851).
 *
 * A cosmos-owned portfolio has no EVM owner to pay, so its wind-down
 * `withdraw` flows pay the contract's recovery account on an EVM chain. The
 * funds are then brought to an Agoric account off-chain, which credits each
 * owner's smart wallet with a bank send.
 *
 * What a portfolio is owed is read from chain only: each `withdraw` flow of a
 * portfolio without `sourceAccountId` that is `done` and paid out on the
 * recovery account's chain paid the recovery account its `amount` (the
 * contract pays no one else there). Each credit is its own bank transaction,
 * whose memo names the flows it covers, so the credits already sent are read
 * back from the crediting account's transactions, and a flow is never
 * credited twice.
 *
 * Pure planning: every input is an observation passed in.
 */

/** micro-USDC */
type Uusd = bigint;

export type PortfolioKey = `portfolio${number}`;

/** A wind-down payout to the recovery account, from a `withdraw` flow. */
export type RecoveryPayout = {
  portfolioKey: PortfolioKey;
  flowKey: `flow${number}`;
  amount: Uusd;
};

/** A credit already sent, as read back from its transaction's memo. */
export type PriorCredit = {
  contract: string;
  portfolioKey: PortfolioKey;
  flowKeys: string[];
  txHash: string;
};

/**
 * The portfolio's owner, as YDS reports it, and whether its smart wallet
 * confirms it: the wallet's offers published the portfolio.
 */
export type OwnerCheck =
  | { address: string; confirmed: true }
  | { address?: string; confirmed: false; reason: string };

export type CreditPlan = {
  portfolioKey: PortfolioKey;
  /** The owner's smart wallet, if known. */
  owner?: string;
  /** The payouts this credit covers. */
  flowKeys: string[];
  amount: Uusd;
  memo: string;
  /** False if it can't be sent now; `flags` says why. */
  ready: boolean;
  flags: string[];
};

export type CreditPhasePlan = {
  credits: CreditPlan[];
  /** What the ready credits send in all. */
  readyUusd: Uusd;
  /** What is owed in all, ready or not. */
  owedUusd: Uusd;
  flags: string[];
};

const MEMO_RE =
  /^(ymax\d+) wind-down recovery credit: (portfolio\d+) (flow\d+(?:,flow\d+)*)$/;

/** The memo of a credit, naming the flows it covers. */
export const creditMemo = (
  contract: string,
  portfolioKey: PortfolioKey,
  flowKeys: readonly string[],
) =>
  `${contract} wind-down recovery credit: ${portfolioKey} ${flowKeys.join(',')}`;

/** The credit a memo describes, if it is a credit's memo. */
export const parseCreditMemo = (
  memo: string,
):
  | { contract: string; portfolioKey: PortfolioKey; flowKeys: string[] }
  | undefined => {
  const m = MEMO_RE.exec(memo);
  if (!m) return undefined;
  return harden({
    contract: m[1],
    portfolioKey: m[2] as PortfolioKey,
    flowKeys: m[3].split(','),
  });
};

/**
 * A flow's published record pays the recovery account if it is a finished
 * `withdraw` to the recovery account's chain, of a portfolio without an EVM
 * owner.
 */
export const isRecoveryPayout = (
  flow: { type?: string; state?: string; toChain?: string },
  recoveryChain: string,
) =>
  flow.type === 'withdraw' &&
  flow.state === 'done' &&
  flow.toChain === recoveryChain;

const keyNum = (k: string) => Number(k.replace(/^\D+/, ''));

/**
 * Plan the credits still owed: for each portfolio, the payouts no earlier
 * credit names, sent to the owner its smart wallet confirms, as long as the
 * account holds enough for every credit before it.
 */
export const planCredits = ({
  contract,
  payouts,
  priorCredits,
  owners,
  balance,
}: {
  contract: string;
  payouts: readonly RecoveryPayout[];
  priorCredits: readonly PriorCredit[];
  /** Per portfolio with a payout still owed. */
  owners: Partial<Record<string, OwnerCheck>>;
  /** The crediting account's balance of the credited denom, if read. */
  balance: Uusd | undefined;
}): CreditPhasePlan => {
  const flags: string[] = [];
  const credited = new Map<string, string>();
  for (const c of priorCredits) {
    if (c.contract !== contract) continue;
    for (const f of c.flowKeys) {
      const id = `${c.portfolioKey}.${f}`;
      const earlier = credited.get(id);
      if (earlier) {
        flags.push(`${id} credited twice: ${earlier} and ${c.txHash}`);
      } else {
        credited.set(id, c.txHash);
      }
    }
  }
  const paid = new Set(payouts.map(p => `${p.portfolioKey}.${p.flowKey}`));
  for (const [id, txHash] of credited) {
    if (!paid.has(id)) {
      flags.push(`${id} was credited (${txHash}) but is not a recovery payout`);
    }
  }

  const owedByPortfolio = new Map<PortfolioKey, RecoveryPayout[]>();
  for (const p of payouts) {
    if (credited.has(`${p.portfolioKey}.${p.flowKey}`)) continue;
    if (p.amount <= 0n) continue;
    const list = owedByPortfolio.get(p.portfolioKey) ?? [];
    list.push(p);
    owedByPortfolio.set(p.portfolioKey, list);
  }

  const credits: CreditPlan[] = [];
  let owedUusd = 0n;
  let readyUusd = 0n;
  const keys = [...owedByPortfolio.keys()].sort(
    (a, b) => keyNum(a) - keyNum(b),
  );
  for (const portfolioKey of keys) {
    const owed = owedByPortfolio
      .get(portfolioKey)!
      .sort((a, b) => keyNum(a.flowKey) - keyNum(b.flowKey));
    const flowKeys = owed.map(p => p.flowKey);
    const amount = owed.reduce((sum, p) => sum + p.amount, 0n);
    owedUusd += amount;
    const owner = owners[portfolioKey];
    const creditFlags: string[] = [];
    let ready = true;
    if (!owner?.confirmed) {
      ready = false;
      creditFlags.push(
        `owner not confirmed: ${owner?.reason ?? 'not looked up'}`,
      );
    }
    if (ready) {
      if (balance === undefined) {
        ready = false;
        creditFlags.push('balance of the crediting account not read');
      } else if (readyUusd + amount > balance) {
        ready = false;
        creditFlags.push(
          `the crediting account holds ${balance}, short of this credit after ${readyUusd} of earlier ones`,
        );
      }
    }
    if (ready) readyUusd += amount;
    credits.push({
      portfolioKey,
      ...(owner?.address && { owner: owner.address }),
      flowKeys,
      amount,
      memo: creditMemo(contract, portfolioKey, flowKeys),
      ready,
      flags: creditFlags,
    });
  }
  return harden({ credits, readyUusd, owedUusd, flags });
};

/**
 * Why a fresh plan can't be sent in place of the confirmed credits, if it
 * can't: each confirmed credit must still be owed, to the same owner, for
 * exactly the same flows and amount. Amounts are exact: nothing accrues.
 */
export const compareCredits = (
  confirmed: readonly CreditPlan[],
  fresh: readonly CreditPlan[],
): string[] => {
  const problems: string[] = [];
  for (const c of confirmed) {
    const f = fresh.find(x => x.portfolioKey === c.portfolioKey);
    if (!f) {
      problems.push(`${c.portfolioKey}: no longer owed`);
      continue;
    }
    if (!f.ready) {
      problems.push(`${c.portfolioKey}: not ready: ${f.flags.join('; ')}`);
    }
    if (f.owner !== c.owner) {
      problems.push(
        `${c.portfolioKey}: owner changed: ${c.owner} -> ${f.owner}`,
      );
    }
    if (f.flowKeys.join(',') !== c.flowKeys.join(',')) {
      problems.push(
        `${c.portfolioKey}: flows changed: ${c.flowKeys} -> ${f.flowKeys}`,
      );
    }
    if (f.amount !== c.amount) {
      problems.push(
        `${c.portfolioKey}: amount changed: ${c.amount} -> ${f.amount}`,
      );
    }
  }
  return problems;
};
