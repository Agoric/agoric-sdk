/**
 * @file Seed spreadsheet-valued income and an outstanding paid advance in a3p.
 * @see {@link start}
 */
import { AmountMath } from '@agoric/ertp';
import { withOrchestration } from '@agoric/orchestration';
import {
  depositToSeat,
  fromOnly,
} from '@agoric/zoe/src/contractSupport/index.js';
import { E, Far } from '@endo/far';
import { contract } from '@aglocal/fast-usdc-contract/src/fast-usdc.contract.ts';

/**
 * @import {LiquidityPoolKit} from '@aglocal/fast-usdc-contract/src/exos/liquidity-pool.ts';
 * @import {Payment, Purse} from '@agoric/ertp';
 * @import {FarRef} from '@endo/far';
 */

/**
 * Test-only upgrade: retain the deployed pool, accrue LP income and pay an
 * advance into a fixture bank purse. The production upgrade replaces this code.
 * No test operation is added to the production creator or public facet.
 * @see {@link https://docs.agoric.com/guides/zoe/contract-upgrade | Zoe upgrades}
 */
export const start = withOrchestration(
  /**
   * @param {Parameters<typeof contract>[0]} zcf
   * @param {Parameters<typeof contract>[1] & {seedControlReceiver: FarRef<{receive(control: unknown): void}>}} privateArgs
   * @param {Parameters<typeof contract>[2]} zone
   * @param {Parameters<typeof contract>[3]} tools
   */
  async (zcf, privateArgs, zone, tools) => {
    const result = await contract(zcf, privateArgs, zone, tools);
    const pool = /** @type {LiquidityPoolKit} */ (
      tools.baggage.get('contract').get('Liquidity Pool kit')
    );
    const { USDC } = zcf.getTerms().brands;
    const amount = value => AmountMath.make(USDC, BigInt(value));
    void E(privateArgs.seedControlReceiver).receive(
      Far('a3p advance setup', {
        /**
         * @param {Payment<'nat'>} seedFeePayment
         * @param {Purse<'nat'>} seedBorrowerPurse
         * @param {string} seedPrincipal
         * @param {string} seedPoolIncome
         */
        async run(
          seedFeePayment,
          seedBorrowerPurse,
          seedPrincipal,
          seedPoolIncome,
        ) {
          const { zcfSeat, userSeat } = zcf.makeEmptySeatKit();
          // A one-micro advance repaid with the historical LP income establishes the
          // spreadsheet's shareWorth without minting extra shares or altering storage.
          pool.borrower.borrow(zcfSeat, amount(1));
          await depositToSeat(
            zcf,
            zcfSeat,
            harden({ USDC: amount(seedPoolIncome) }),
            harden({ USDC: seedFeePayment }),
          );
          pool.repayer.repay(
            fromOnly(zcfSeat, { USDC: amount(BigInt(seedPoolIncome) + 1n) }),
            harden({
              Principal: amount(1),
              PoolFee: amount(seedPoolIncome),
              ContractFee: amount(0),
              RelayFee: amount(0),
            }),
          );
          pool.borrower.borrow(zcfSeat, amount(seedPrincipal));
          zcfSeat.exit();
          await E(seedBorrowerPurse).deposit(
            await E(userSeat).getPayout('USDC'),
          );
        },
      }),
    );
    return result;
  },
);
harden(start);
