/**
 * @file Check the wind-down accounting in packages/fast-usdc-deploy/docs/settle-opco.md.
 */
import '@endo/init/debug.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { makeAgd } from '@agoric/synthetic-chain';
import {
  LOCAL_CONFIG,
  makeFromBoard,
  makeVstorageKit,
} from '@agoric/client-utils';
import { AmountMath as m } from '@agoric/ertp';
import { BalanceSnapshotShape, RefundsShape } from './accounting-files.js';
import { makeBalanceReader } from './balances.js';
import { fixture } from './fixture.js';
/* eslint-disable require-extensions/require-extensions -- evalBundles submits top-level .js files as CoreEvals. */
import { WIND_DOWN_COMPLETION } from './seed-submission/eval-fast-usdc-seed-completion-paths.mjs';
import * as configMarshal from './seed-submission/eval-fast-usdc-seed-config-marshal.mjs';
/* eslint-enable require-extensions/require-extensions */

/**
 * @import {Passable} from '@endo/marshal';
 * @import {Pattern, TypeFromPattern} from '@endo/patterns';
 * @import {BalanceSnapshot} from './accounting-files.js';
 * @typedef {{structure: unknown, slots: string[]}} LegibleFile
 */

// The config marshaller's wire type recurses on bigint. The decoded value
// gets its type from the pattern passed to fromExternalConfig.
const { fromExternalConfig } = /** @type {{
 *   fromExternalConfig: <P extends Pattern>(file: LegibleFile, context: Record<string, Passable>, shape: P) => TypeFromPattern<P>,
 * }} */ (/** @type {unknown} */ (configMarshal));

/** @param {string} spec @returns {Promise<LegibleFile>} */
const asset = async spec =>
  JSON.parse(await readFile(new URL(spec, import.meta.url), 'utf8'));

const assets = {
  refunds: await asset('./submission/eval-fast-usdc-wind-down-refunds.json'),
  openingBalances: await asset('./opening-balances.json'),
};

/**
 * @param {BalanceSnapshot} snapshot
 * @param {string} usdcDenom
 */
const snapshotAmounts = (snapshot, usdcDenom) => {
  /** @param {BalanceSnapshot['settlement']} coins */
  const amount = (coins, denom = usdcDenom) =>
    coins.find(coin => coin.denom === denom)?.amount ?? 0n;
  return {
    settlement: amount(snapshot.settlement),
    settlementOtherAssets: snapshot.settlement.filter(
      coin => coin.denom !== usdcDenom,
    ),
    poolBank: amount(snapshot.poolBank),
    opco: amount(snapshot.opco),
    borrowerUSDC: amount(snapshot.borrower),
    borrower: snapshot.borrower,
    holders: snapshot.holders.map(coins => ({
      usdc: amount(coins),
      shares: amount(coins, 'ufastlp'),
    })),
    shareSupply: snapshot.supply.amount,
    metrics: snapshot.metrics,
  };
};

const expected = (() => {
  const settlementBalance = fixture.settlement;
  const outstandingPrincipal = fixture.principal;
  const poolBankPrincipal = fixture.poolBank;
  const settlementPrincipal = outstandingPrincipal - poolBankPrincipal;
  const holders = fromExternalConfig(
    assets.refunds,
    harden({ __proto__: null }),
    RefundsShape,
  );
  assert.deepEqual(
    holders.map(({ address, shares }) => ({ address, shares })),
    fixture.holders,
    'refunds match the fixture holders and shares',
  );
  const shareSupply = fixture.holders.reduce(
    (sum, holder) => sum + holder.shares,
    0n,
  );
  const lpCapital = shareSupply + fixture.poolIncome;
  return {
    settlementBalance,
    outstandingPrincipal,
    poolBankPrincipal,
    settlementPrincipal,
    settlementAvailableAfterRepayment: settlementBalance - settlementPrincipal,
    opcoCap: fixture.opcoCap,
    holders,
    shareSupply,
    lpCapital,
    lpPoolCash: lpCapital - outstandingPrincipal,
  };
})();

test('Accounting presented to stakers', () => {
  const file = assets.openingBalances;
  const { convertSlotToVal } = makeFromBoard();
  const context = Object.fromEntries(
    file.slots.map(slot => [slot, convertSlotToVal(slot, undefined)]),
  );
  const snapshot = fromExternalConfig(file, context, BalanceSnapshotShape);
  const opening = snapshotAmounts(snapshot, fixture.usdcDenom);
  assert.equal(
    opening.settlement,
    expected.settlementBalance,
    'settlement balance',
  );
  assert.equal(
    opening.poolBank,
    expected.poolBankPrincipal,
    'pool bank balance',
  );
  assert.equal(
    opening.metrics.encumberedBalance.value,
    expected.outstandingPrincipal,
    'outstanding LP principal',
  );
  assert.equal(
    opening.metrics.shareWorth.numerator.value,
    expected.lpCapital + 1n,
    'opening LP capital plus virtual seed',
  );
  assert.equal(
    opening.metrics.shareWorth.denominator.value,
    expected.shareSupply + 1n,
    'opening share supply plus virtual seed',
  );
  assert.equal(
    opening.metrics.shareWorth.numerator.value -
      1n -
      expected.outstandingPrincipal,
    expected.lpPoolCash,
    'opening LP pool cash',
  );
  assert.equal(
    opening.shareSupply,
    expected.shareSupply,
    'opening bank supply',
  );
  assert.equal(
    opening.borrowerUSDC,
    expected.outstandingPrincipal,
    'advance must actually reach the borrower',
  );
  for (const [i, holder] of expected.holders.entries()) {
    assert.equal(
      opening.holders[i].shares,
      holder.shares,
      'opening holder shares',
    );
  }
});

const worldP = (async () => {
  const { query } = makeAgd({ execFileSync }).readOnly();
  const vstorageKit = makeVstorageKit({ fetch }, LOCAL_CONFIG);
  return { query, vstorageKit };
})();

test('wind-down fulfills and reconciles the closing balances', async t => {
  const { query, vstorageKit } = await worldP;
  const { openingBalances } = assets;
  const context = Object.fromEntries(
    openingBalances.slots.map(slot => [
      slot,
      vstorageKit.marshaller.fromCapData(
        harden({ body: '#"$0"', slots: [slot] }),
      ),
    ]),
  );
  const opening = snapshotAmounts(
    fromExternalConfig(openingBalances, context, BalanceSnapshotShape),
    fixture.usdcDenom,
  );
  assert.equal(
    await vstorageKit.readPublished(WIND_DOWN_COMPLETION),
    'fulfilled',
    'complete wind-down must fulfill',
  );
  const { captureBalances } = makeBalanceReader({ query, vstorageKit });
  const closing = snapshotAmounts(
    await captureBalances(fixture),
    fixture.usdcDenom,
  );
  const inferredSettlementPrincipal =
    opening.settlement - closing.settlement - (closing.opco - opening.opco);

  await t.test('Upgrade and repay principal', () => {
    assert.equal(
      opening.poolBank - closing.poolBank,
      expected.poolBankPrincipal,
      'repaid from returned principal in the pool bank account',
    );
    assert.equal(
      inferredSettlementPrincipal,
      expected.settlementPrincipal,
      'repaid from settlement',
    );
    assert.equal(closing.poolBank, 0n, 'closing pool bank USDC');
    assert.equal(
      closing.metrics.encumberedBalance.value,
      0n,
      'outstanding LP principal cleared',
    );
    assert.equal(
      m.subtract(closing.metrics.totalRepays, opening.metrics.totalRepays)
        .value,
      expected.outstandingPrincipal,
      'total principal repayment',
    );
    for (const fee of /** @type {const} */ ([
      'totalPoolFees',
      'totalContractFees',
    ])) {
      assert(
        m.isEqual(closing.metrics[fee], opening.metrics[fee]),
        'repayment charges no fees',
      );
    }
    assert.deepEqual(
      closing.borrower,
      opening.borrower,
      'repayment must not debit the original borrower',
    );
  });

  await t.test('Pay OpCo', () => {
    assert.equal(
      opening.settlement - inferredSettlementPrincipal,
      expected.settlementAvailableAfterRepayment,
      'settlement available after repayment',
    );
    assert.equal(
      closing.settlement,
      0n,
      'OpCo payment brings settlement USDC to zero',
    );
    assert.equal(
      closing.opco - opening.opco,
      expected.opcoCap,
      'maximum settlement payment to OpCo',
    );
    assert.deepEqual(
      closing.settlementOtherAssets,
      opening.settlementOtherAssets,
      'other settlement assets',
    );
  });

  await t.test('Redeem FastLP', () => {
    let payouts = 0n;
    for (const [i, holder] of expected.holders.entries()) {
      assert.equal(
        closing.holders[i].shares,
        0n,
        `closing shares for ${holder.address}`,
      );
      const paid = closing.holders[i].usdc - opening.holders[i].usdc;
      assert(paid >= holder.minimum, `minimum USDC for ${holder.address}`);
      payouts += paid;
    }
    assert.equal(
      payouts,
      expected.lpCapital,
      'full LP capital including rounding',
    );
    assert.equal(closing.shareSupply, 0n, 'closing bank FastLP supply');
    assert.equal(
      closing.metrics.shareWorth.denominator.value,
      1n,
      'only virtual share seed remains',
    );
    assert.equal(
      closing.metrics.shareWorth.numerator.value,
      1n,
      'closing LP pool cash is zero',
    );
  });
});
