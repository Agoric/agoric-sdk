/**
 * @file Read the bank balances, FastLP supply and pool metrics for a snapshot.
 * @see {@link makeBalanceReader}
 */
/**
 * @import {VstorageKit} from '@agoric/client-utils';
 * @import {FastUsdcPublishedPathTypes} from '../../../packages/fast-usdc/src/types.js';
 * @import {BalanceSnapshot} from './accounting-files.js';
 * @typedef {{ denom: string, amount: string }} BankCoin
 * @typedef {{ balances?: BankCoin[], amount?: BankCoin }} QueryResponse
 */

/** @param {BankCoin} coin */
const toCoin = ({ denom, amount }) => ({ denom, amount: BigInt(amount) });

/**
 * Collect bank balances, FastLP supply and unmarshalled pool metrics.
 * @param {{
 *   query: (args: string[]) => Promise<QueryResponse>,
 *   vstorageKit: Pick<VstorageKit<FastUsdcPublishedPathTypes>, 'readPublished' | 'vstorage'>,
 * }} powers
 */
export const makeBalanceReader = ({ query, vstorageKit }) => {
  /** @returns {Promise<FastUsdcPublishedPathTypes['fastUsdc']>} */
  const readAccounts = async () => {
    // The contract publishes its address record as JSON rather than CapData.
    const { values } = await vstorageKit.vstorage.readAt('published.fastUsdc');
    const value = values.at(-1);
    if (typeof value !== 'string')
      throw Error('No published FastUSDC accounts');
    return JSON.parse(value);
  };
  /** @param {string} address */
  const readBankBalances = async address => {
    const { balances } = await query(['bank', 'balances', address]);
    assert(balances, `missing bank balances for ${address}`);
    return balances.map(toCoin);
  };

  /**
   * @param {{opco: string, borrower: string, holders: readonly {address: string}[]}} fixture
   * @returns {Promise<BalanceSnapshot>}
   */
  const captureBalances = async ({ opco, borrower, holders }) => {
    const { settlementAccount, poolAccount } = await readAccounts();
    const { amount: supply } = await query([
      'bank',
      'total-supply-of',
      'ufastlp',
    ]);
    assert(supply, 'missing FastLP bank supply');
    return {
      settlement: await readBankBalances(settlementAccount),
      opco: await readBankBalances(opco),
      poolBank: await readBankBalances(poolAccount),
      metrics: await vstorageKit.readPublished('fastUsdc.poolMetrics'),
      supply: toCoin(supply),
      holders: await Promise.all(
        holders.map(({ address }) => readBankBalances(address)),
      ),
      borrower: await readBankBalances(borrower),
    };
  };

  return { readAccounts, captureBalances };
};
