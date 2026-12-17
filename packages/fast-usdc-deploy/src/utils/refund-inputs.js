/** @file Read a consistent FastLP inventory and calculate reviewable refund inputs. */
import {
  decodeAddressHook,
  decodeBech32,
} from '@agoric/cosmic-proto/address-hooks.js';
import { AmountMath } from '@agoric/ertp';
import { floorMultiplyBy, multiplyBy } from '@agoric/ertp/src/ratio.js';
import { PoolMetricsShape } from '@agoric/fast-usdc/src/type-guards.js';
import {
  boardSlottingMarshaller,
  makeBoardRemote,
} from '@agoric/internal/src/marshal/board-client-utils.js';
import { Fail } from '@endo/errors';
import { mustMatch } from '@endo/patterns';

/**
 * @import {Coin} from '@agoric/cosmic-proto/cosmos/base/v1beta1/coin.js';
 * @import {DenomOwner, QueryDenomOwnersResponseSDKType, QuerySupplyOfResponse} from '@agoric/cosmic-proto/cosmos/bank/v1beta1/query.js';
 * @import {PageResponseSDKType} from '@agoric/cosmic-proto/cosmos/base/query/v1beta1/pagination.js';
 * @import {HeaderSDKType} from '@agoric/cosmic-proto/tendermint/types/types.js';
 * @import {JsonSafe} from '@agoric/cosmic-proto/json-safe';
 * @import {QueryDataResponse} from '@agoric/cosmic-proto/vstorage/query.js';
 * @import {PoolMetrics} from '@agoric/fast-usdc/src/types.js';
 * @import {RefundTerms} from '../refund-liquidity.core.js';
 */

/** Bank denomination registered for FastUSDC pool shares by the deployment. */
export const LP_DENOM = 'ufastlp';

/**
 * Integral height text; positivity and decimal formatting are checked on input.
 * @typedef {`${bigint}`} BlockHeight
 */

/**
 * @typedef {{ chainId: string; height: BlockHeight; blockTime: string;
 *   metrics: QueryDataResponse; supply: Coin; owners: DenomOwner[] }} RefundSnapshot
 * @callback QueryJSON
 * @param {string} path REST query path, including any pagination parameters.
 * @param {BlockHeight} [height] Required state height after selecting the snapshot.
 * @returns {Promise<{ data: unknown; height: string | null }>} Parsed response
 *   body and the server's response height, used to detect unpinned reads.
 */

/**
 * REST uses SDK field names, but serializes the protobuf timestamp as text.
 * The latest-block envelope accepts both legacy and SDK block representations.
 * @typedef {Omit<JsonSafe<HeaderSDKType>, 'time'> & { time: string }} RestBlockHeader
 * @typedef {{ block?: { header?: RestBlockHeader }; sdk_block?: { header?: RestBlockHeader } }} LatestBlockResponse
 */

/**
 * REST encodes pagination bytes as base64, with null marking the final page.
 * @typedef {Omit<JsonSafe<PageResponseSDKType>, 'next_key'> & { next_key: string | null }} RestPagination
 * @typedef {Omit<JsonSafe<QueryDenomOwnersResponseSDKType>, 'pagination'> & { pagination?: RestPagination }} DenomOwnersResponse
 */

/**
 * @param {string} value
 * @param {string} label
 */
const positiveInteger = (value, label) => {
  (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) ||
    Fail`${label} must be a positive integer string`;
  return BigInt(value);
};

/**
 * Read published FastUSDC pool metrics, FastLP bank supply, and every page of
 * FastLP holder balances at one chain height.
 * Select the latest block, then require metrics, supply, and holder responses
 * to confirm that height. Retain the raw metrics and bank responses for review;
 * this function neither calculates refunds nor submits transactions.
 *
 * The query adapter must preserve Cosmos SDK's state-height metadata and opaque
 * bank pagination keys. REST routes and response fields follow these ABIs.
 * @see {@link https://github.com/cosmos/cosmos-sdk/blob/main/proto/cosmos/bank/v1beta1/query.proto | Bank supply and denomination-owner queries}
 * @see {@link https://github.com/cosmos/cosmos-sdk/blob/main/proto/cosmos/base/tendermint/v1beta1/query.proto | Latest-block query}
 * @see {@link https://pkg.go.dev/github.com/cosmos/cosmos-sdk/types/grpc | Cosmos query-height metadata}
 *
 * @param {QueryJSON} query
 * @returns {Promise<RefundSnapshot>}
 */
export const readRefundSnapshot = async query => {
  const latest = await query('/cosmos/base/tendermint/v1beta1/blocks/latest');
  const block = /** @type {LatestBlockResponse} */ (latest.data);
  const header = block.block?.header || block.sdk_block?.header;
  if (!header) throw Fail`missing latest block header`;
  const { height: rawHeight, chain_id: chainId, time: blockTime } = header;
  positiveInteger(rawHeight, 'snapshot height');
  const height = /** @type {BlockHeight} */ (rawHeight);
  (typeof chainId === 'string' && chainId.length > 0) || Fail`missing chain ID`;
  (typeof blockTime === 'string' && blockTime.length > 0) ||
    Fail`missing block time`;

  /** @param {string} path */
  const atHeight = async path => {
    const response = await query(path, height);
    response.height === height ||
      Fail`height mismatch for ${path}: requested ${height}, received ${response.height}`;
    return response.data;
  };
  const [metricsRaw, supplyRaw] = await Promise.all([
    atHeight('/agoric/vstorage/data/published.fastUsdc.poolMetrics'),
    atHeight(`/cosmos/bank/v1beta1/supply/by_denom?denom=${LP_DENOM}`),
  ]);
  const metrics = /** @type {QueryDataResponse} */ (metricsRaw);
  const { amount: supply } = /** @type {QuerySupplyOfResponse} */ (supplyRaw);
  /** @type {DenomOwner[]} */
  const owners = [];
  const visited = new Set();
  let key = '';
  do {
    !visited.has(key) || Fail`repeated holder pagination key`;
    visited.add(key);
    const path = `/cosmos/bank/v1beta1/denom_owners/${LP_DENOM}?pagination.limit=1000&pagination.key=${encodeURIComponent(key)}`;
    const page = /** @type {DenomOwnersResponse} */ (await atHeight(path));
    Array.isArray(page.denom_owners) || Fail`missing holder page`;
    owners.push(...page.denom_owners);
    key = page.pagination?.next_key || '';
  } while (key);
  return { chainId, height, blockTime, metrics, supply, owners };
};

/**
 * Produce proposal inputs plus their source snapshot and valuation assumptions.
 * Encumbrance is reported, not written off or treated as a generation blocker.
 * Require all circulating shares to be covered by distinct bank holders, with
 * bank supply equal to the pool denominator minus its one-unit virtual seed.
 *
 * Each minimum is the holder's current share value rounded down, less one
 * micro-USDC per holder to cover cumulative redemption rounding in any order.
 * This bound assumes one redemption per holder and no other pool activity.
 * Reject dust positions needing explicit treatment rather than silently
 * omitting holders or emitting a nonpositive minimum.
 *
 * @param {RefundSnapshot} snapshot
 */
export const makeRefundInputs = snapshot => {
  const stream = JSON.parse(snapshot.metrics.value);
  const publicationHeight = positiveInteger(
    stream.blockHeight,
    'metrics publication height',
  );
  publicationHeight <= positiveInteger(snapshot.height, 'snapshot height') ||
    Fail`pool metrics are newer than snapshot`;
  (Array.isArray(stream.values) && stream.values.length > 0) ||
    Fail`missing pool metrics`;
  const marshaller = boardSlottingMarshaller((boardId, iface) =>
    makeBoardRemote({ boardId, iface }),
  );
  /** @type {PoolMetrics} */
  const metrics = marshaller.fromCapData(JSON.parse(stream.values.at(-1)));
  mustMatch(metrics, PoolMetricsShape);
  const { shareWorth, encumberedBalance } = metrics;
  const { numerator, denominator } = shareWorth;
  (numerator.brand === encumberedBalance.brand &&
    numerator.brand !== denominator.brand) ||
    Fail`inconsistent pool brands`;
  (numerator.value > encumberedBalance.value && denominator.value > 1n) ||
    Fail`invalid pool balances or no circulating shares`;
  snapshot.supply.denom === LP_DENOM || Fail`unexpected share supply denom`;
  const supply = positiveInteger(snapshot.supply.amount, 'share supply');
  supply === denominator.value - 1n ||
    Fail`bank supply ${supply} does not match outstanding shares ${denominator.value - 1n}`;
  snapshot.owners.length > 0 || Fail`no bank holders`;
  const seen = new Set();
  let totalShares = 0n;
  const owners = [...snapshot.owners].sort((a, b) =>
    a.address < b.address ? -1 : a.address > b.address ? 1 : 0,
  );
  for (const { address, balance } of owners) {
    decodeBech32(address);
    const decoded = decodeAddressHook(address);
    (decoded.baseAddress === address && address.startsWith('agoric1')) ||
      Fail`expected plain Agoric address ${address}`;
    !seen.has(address) || Fail`duplicate holder ${address}`;
    seen.add(address);
    balance.denom === LP_DENOM || Fail`unexpected holder denom`;
    totalShares += positiveInteger(balance.amount, `shares for ${address}`);
  }
  totalShares === supply ||
    Fail`holder sum ${totalShares} does not match bank supply ${supply}`;

  // Each earlier withdrawal contributes at most half a micro-USDC of rounding
  // error. Its effect on the next holder's value is bounded by that error sum,
  // since that holder owns at most all remaining shares. N micro-USDC is a
  // conservative bound including the next payout's rounding, in any order.
  const roundingAllowance = BigInt(owners.length);
  /** @type {RefundTerms[]} */
  const refunds = [];
  const valuations = owners.map(({ address, balance }) => {
    const shares = AmountMath.make(denominator.brand, BigInt(balance.amount));
    const value = multiplyBy(shares, shareWorth).value;
    const minimum =
      floorMultiplyBy(shares, shareWorth).value - roundingAllowance;
    minimum > 0n ||
      Fail`position ${address} is too small for a positive rounding-adjusted minimum`;
    refunds.push({ address, shares: `${shares.value}`, minimum: `${minimum}` });
    return {
      address,
      shares: balance.amount,
      estimatedUSDC: String(value),
      minimumUSDC: String(minimum),
    };
  });
  return {
    refunds,
    report: {
      snapshot,
      metricsPublicationHeight: stream.blockHeight,
      totalShares: String(totalShares),
      encumberedMicroUSDC: String(encumberedBalance.value),
      inferredAvailableMicroUSDC: String(
        numerator.value - encumberedBalance.value - 1n,
      ),
      roundingAllowanceMicroUSDC: String(roundingAllowance),
      minimumRule: 'floor(shares * shareWorth) - holderCount micro-USDC',
      assumptions: [
        'One redemption per listed holder; no other changes to pool share worth during the batch.',
        'Minimums allow only redemption rounding, not a loss allocation. Actual payouts use contract share worth.',
        'Current refund core-eval requires withdrawal-only mode and zero encumbrance at execution.',
      ],
      valuations,
    },
  };
};
