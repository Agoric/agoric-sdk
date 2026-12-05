import { Fail, q } from '@endo/errors';
import type { CaipChainId } from '@agoric/orchestration';
import type { GasEstimator } from '@aglocal/portfolio-contract/tools/plan-solve.ts';
import type {
  AxelarChain,
  SupportedChain,
} from '@agoric/portfolio-api/src/constants.js';

const AGORIC_CHAIN = 'agoric';

/**
 * Estimate returned for every GMP fee paid in BLD. Plan-solve's
 * `makeGmpFeeAmount` pads estimates and floors them at its minimum GMP fee
 * (5 BLD), so an estimate of zero makes every GMP step pay exactly that
 * minimum, without asking Axelar. Note that this is below Axelar's own
 * estimates on most chains.
 */
const FIXED_BLD_FEE_ESTIMATE = 0n;

export const GAS_STATE_WINDOW_DURATIONS = Object.freeze([
  'PT15M',
  'PT24H',
  'P30D',
] as const);
export const GAS_STATE_WINDOW_METRICS = Object.freeze([
  'min',
  'mean',
  'p50',
  'p90',
  'max',
] as const);
export type GasStateWindowDuration =
  (typeof GAS_STATE_WINDOW_DURATIONS)[number];
export type GasStateWindowMetric = (typeof GAS_STATE_WINDOW_METRICS)[number];

/** cf. https://github.com/Agoric/ymax-web/blob/main/yds/src/api-schemas.ts: ChainGasState */
export type ChainGasState = {
  caip2Id: CaipChainId;
  chainName: SupportedChain;
  gasDenom: string;
  /** Each gasDenom is 10^gasDenomScale scaledGasDenoms, e.g. 1 ETH = 10^9 Gwei. */
  gasDenomScale: number;
  current: {
    sampleBaseFee: number;
    samplePriorityFee: number;
    /** scaledGasDenom per gas-unit */
    sample: number;
    /** micro-USD per gas-unit */
    sampleUusd: number | null;
    usdPerGasDenom: number | null;
    blockNumber: number | null;
    blockTimestampSec: number | null;
    takenAtSec: number;
  };
  /**
   * Statistics about gas cost in {scaledGasDenom,micro-USD} per gas-unit over
   * multiple windows (latest and immediately-preceding 15m windows, plus 24h
   * and 30d).
   */
  windows: {
    /** ISO 8601 duration. */
    duration: (typeof GAS_STATE_WINDOW_DURATIONS)[number] | string;
    untilSec: number;
    min: number;
    mean: number;
    p50: number;
    p90: number;
    max: number;
    minUusd: number;
    meanUusd: number;
    p50Uusd: number;
    p90Uusd: number;
    maxUusd: number;
    sampleCount: number;
  }[];
};

export const makeGasEstimator = ({
  axelarApiAddress,
  axelarChainIdMap,
  fetch: fetchUrl,
}: {
  axelarApiAddress: string;
  axelarChainIdMap: Record<AxelarChain, string>;
  fetch: typeof fetch;
}): GasEstimator => {
  URL.canParse(axelarApiAddress) ||
    Fail`Invalid Axelar API address: ${axelarApiAddress}`;
  // Allow trailing slashes in `axelarApiAddress`.
  const axelarEstimateGasAddress = `${axelarApiAddress.replace(/\/*$/, '')}/gmp/estimateGasFee`;

  /** @see {@link https://docs.axelarscan.io/gmp#estimateGasFee} */
  const queryAxelarGasAPI = async (
    sourceChainName: AxelarChain | 'agoric',
    destinationChainName: AxelarChain | 'agoric',
    gasLimit: bigint,
  ) => {
    const sourceChain = axelarChainIdMap[sourceChainName] || 'agoric';
    const destinationChain = axelarChainIdMap[destinationChainName] || 'agoric';
    const response = await fetchUrl(axelarEstimateGasAddress, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sourceChain,
        destinationChain,
        gasLimit: `${gasLimit}`,
        gasMultiplier: '1',
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => {});
      Fail`HTTP ${q(response.status)} error! ${response} ${body}`;
    }

    const body = await response.text();
    return BigInt(body.trim());
  };

  // GMP fees paid in BLD are fixed rather than estimated.
  const getWalletEstimate: GasEstimator['getWalletEstimate'] = async () =>
    FIXED_BLD_FEE_ESTIMATE;

  const getFactoryContractEstimate: GasEstimator['getFactoryContractEstimate'] =
    async () => FIXED_BLD_FEE_ESTIMATE;

  const getReturnFeeEstimate = async (chainName: AxelarChain) =>
    queryAxelarGasAPI(chainName, AGORIC_CHAIN, 1n);

  return {
    getWalletEstimate,
    getFactoryContractEstimate,
    getReturnFeeEstimate,
  };
};
