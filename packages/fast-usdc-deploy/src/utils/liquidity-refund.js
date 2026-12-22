/** @file Coordinate one holder's FastLP redemption and retain its recovery state. */
import { E, Far } from '@endo/far';

/**
 * @import {Amount} from '@agoric/ertp';
 * @import {VirtualPurse} from '@agoric/vats/src/virtual-purse.js';
 * @import {Invitation} from '@agoric/zoe';
 * @import {ZoeService} from '@agoric/zoe';
 */

/**
 * A single, explicitly authorized redemption. Retain every payment and seat in
 * the bootstrap vat so a failed delivery can be retried without another debit.
 * This object is private to the core-eval's saved refund batch.
 * `run()` is idempotent after completion and coalesces concurrent retries.
 * Offer failure still retrieves payouts; delivery failure retains those payouts
 * for retry. An uncertain withdrawal or offer is never repeated automatically.
 *
 * Zoe's offer result and its asset payouts settle separately: rejecting the
 * result does not make the escrowed payments unavailable for recovery.
 * @see {@link https://docs.agoric.com/reference/zoe-api/zoe | Zoe offer and escrow API}
 * @see {@link https://docs.agoric.com/reference/zoe-api/user-seat | UserSeat results and payouts}
 *
 * @param {{
 *   address: string;
 *   shares: Amount<'nat'>;
 *   minimum: Amount<'nat'>;
 *   sharePurse: VirtualPurse;
 *   usdcPurse: VirtualPurse;
 *   publicFacet: { makeWithdrawInvitation(): Promise<Invitation> };
 *   zoe: ZoeService;
 * }} powers
 */
export const makeLiquidityRefund = ({
  address,
  shares,
  minimum,
  sharePurse,
  usdcPurse,
  publicFacet,
  zoe,
}) => {
  let phase = 'pending';
  let error;
  let running;
  let invitation;
  let withdrawal;
  let offer;
  let payment;
  let seat;
  let offerFailure;
  let payouts;
  const delivered = new Set();

  const getStatus = () =>
    harden({ address, shares, minimum, phase, ...(error && { error }) });

  const redeem = async () => {
    await null;
    error = undefined;
    try {
      if (!seat) {
        // Do not retry an uncertain offer or debit. Its payment/promise remains
        // reachable here for diagnosis; recovery needs an explicit core-eval.
        if (phase === 'withdrawing' || phase === 'offering') {
          throw Error(`manual recovery required at ${phase}`);
        }
        invitation ||= await E(publicFacet).makeWithdrawInvitation();
        if (!payment) {
          phase = 'withdrawing';
          withdrawal = E(sharePurse).withdraw(shares);
          payment = await withdrawal;
        }
        phase = 'offering';
        offer = E(zoe).offer(
          invitation,
          harden({ give: { PoolShare: shares }, want: { USDC: minimum } }),
          harden({ PoolShare: payment }),
        );
        seat = await offer;
      }
      phase = 'redeeming';
      try {
        await E(seat).getOfferResult();
      } catch (cause) {
        offerFailure = String(cause);
      }
      // Even a failed offer may have escrowed the shares. Return both brands.
      payouts ||= await E(seat).getPayouts();
      phase = 'delivering';
      for (const [keyword, payout] of Object.entries(payouts)) {
        if (keyword !== 'USDC' && keyword !== 'PoolShare') {
          throw Error(`unexpected payout keyword ${keyword}`);
        }
        if (delivered.has(keyword)) continue;
        const purse = keyword === 'USDC' ? usdcPurse : sharePurse;
        await E(purse).deposit(payout);
        delivered.add(keyword);
      }
      phase = offerFailure ? 'refunded-shares' : 'complete';
      error = offerFailure;
    } catch (cause) {
      error = String(cause);
      throw cause;
    }
    return getStatus();
  };

  return Far('Liquidity refund', {
    getStatus,
    run() {
      if (phase === 'complete' || phase === 'refunded-shares') {
        return Promise.resolve(getStatus());
      }
      running ||= redeem().finally(() => {
        running = undefined;
      });
      return running;
    },
    // Governance retains access to uncertain operations and live payments.
    getRecoveryState() {
      return harden({
        withdrawal,
        offer,
        payment,
        seat,
        payouts,
        delivered: [...delivered],
      });
    },
  });
};
