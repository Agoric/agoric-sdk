/** @file tests for the wind-down tool's reward swap phase (AGO-1813) */
import test from 'ava';
import { encodeFunctionData, type Hex } from 'viem';

import { oneInchRouterABI } from '@aglocal/portfolio-contract/src/interfaces/one-inch.js';
import {
  BLD_PER_STEP_UBLD,
  DUST_OVERRIDE_THRESHOLDS,
  type ChainConditions,
} from '../src/wind-down-tool/exit-phase.ts';
import { checkGas } from '../src/wind-down-tool/gas-gate.ts';
import { compareWithConfirmed } from '../src/wind-down-tool/submission.ts';
import {
  makeSwapInstructions,
  planSwapPhase,
  SWAP_INSTRUCTIONS_TTL_S,
  swapCandidates,
  swapKey,
  type OneInchSwapResponse,
  type RewardTokenBalance,
  type SwapQuote,
} from '../src/wind-down-tool/swap-phase.ts';

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const ROUTER = '0x111111125421cA6dc452d289314280a0f8842A65';
const FXN = '0x365AccFCa291e7D3914637ABf1F7635dB165Bb09';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const ACCOUNT = '0x4a291f884e2c4a4cb9dfd1d33518f06e33652981';
const EXECUTOR = '0x5141b82f5ffda4c6fe1e372978f1c5427640a190';
const NOW_S = 1_796_760_000n;

const okChain = (stepGasUsd = 0.2): ChainConditions => ({
  gas: checkGas('Ethereum', 150_000_000n),
  stepGasUusd: usd(stepGasUsd),
});

/** A 1inch `/swap` response like the real ones, suffix included. */
const swapResponse = ({
  amount = 10n ** 18n,
  dstAmount = usd(11),
  minReturn = (usd(11) * 98n) / 100n,
  flags = 0n,
  receiver = ACCOUNT,
  to = ROUTER,
  suffix = '8b1ccac8',
}: {
  amount?: bigint;
  dstAmount?: bigint;
  minReturn?: bigint;
  flags?: bigint;
  receiver?: string;
  to?: string;
  suffix?: string;
} = {}): OneInchSwapResponse => ({
  dstAmount: `${dstAmount}`,
  tx: {
    from: ACCOUNT,
    to,
    value: '0',
    data: `${encodeFunctionData({
      abi: oneInchRouterABI,
      functionName: 'swap',
      args: [
        EXECUTOR,
        {
          srcToken: FXN,
          dstToken: USDC,
          srcReceiver: EXECUTOR,
          dstReceiver: receiver as Hex,
          amount,
          minReturnAmount: minReturn,
          flags,
        },
        '0xdeadbeef',
      ],
    })}${suffix}`,
  },
});

const instructionsFor = (
  response: OneInchSwapResponse,
  referenceUusd = usd(11.2),
  maxPriceGapBps = 200,
) =>
  makeSwapInstructions({
    accountPlace: '@Ethereum',
    account: ACCOUNT,
    router: ROUTER,
    tokenIn: FXN,
    tokenOut: USDC,
    amountIn: 10n ** 18n,
    referenceUusd,
    maxPriceGapBps,
    response,
    nowS: NOW_S,
  });

test('swap instructions keep the suffix apart and floor at the reference', t => {
  const ins = instructionsFor(swapResponse());
  t.is(ins.calldataSuffix, '0x8b1ccac8');
  t.is(ins.data, '0xdeadbeef');
  t.is(ins.executor, EXECUTOR);
  t.is(ins.srcReceiver, EXECUTOR);
  t.is(ins.flags, 0n);
  t.is(ins.slippageBps, 200);
  t.is(ins.quotedAmountOut, usd(11));
  // 98% of the $11.20 reference is above 98% of the $11 quote.
  t.is(ins.minAmountOut, usd(10.976));
  t.is(ins.expiresAt, NOW_S + SWAP_INSTRUCTIONS_TTL_S);

  // A quote above the reference: 98% of the quote.
  const above = instructionsFor(
    swapResponse({ dstAmount: usd(12) }),
    usd(11.2),
  );
  t.is(above.minAmountOut, usd(11.76));
});

test('swap instructions refuse a quote too far below the reference', t => {
  t.throws(() => instructionsFor(swapResponse({ dstAmount: usd(10.9) })), {
    message:
      /1inch quotes \$10\.90, 267 bps below the reference \$11\.20 \(at most 200 allowed\)/,
  });
  // The slippage override lets it through, with the floor it implies.
  const ins = instructionsFor(
    swapResponse({ dstAmount: usd(3) }),
    usd(11.2),
    8_000,
  );
  t.is(ins.minAmountOut, usd(2.94));
});

test('swap instructions refuse what the contract would not rebuild', t => {
  t.throws(() => instructionsFor(swapResponse({ flags: 4n })), {
    message: /flags 4/,
  });
  t.throws(
    () =>
      instructionsFor(
        swapResponse({
          receiver: '0x00000000000000000000000000000000000000bb',
        }),
      ),
    { message: /dstReceiver/ },
  );
  t.throws(() => instructionsFor(swapResponse({ amount: 5n })), {
    message: /amount 5, not 1000000000000000000/,
  });
  t.throws(
    () =>
      instructionsFor(
        swapResponse({ to: '0x00000000000000000000000000000000000000cc' }),
      ),
    { message: /is not the router/ },
  );
  t.throws(() => instructionsFor(swapResponse({ suffix: 'ab'.repeat(33) })), {
    message: /33 bytes after the arguments/,
  });
});

const status = {
  positionKeys: [],
  policyVersion: 3,
  rebalanceCount: 1,
  sourceAccountId: 'eip155:1:0x00000000000000000000000000000000000000aa',
};

const fxn = (valueUsd?: number, over: Partial<RewardTokenBalance> = {}) =>
  ({
    chain: 'Ethereum',
    tokenId: FXN,
    symbol: 'FXN',
    decimals: 18,
    amount: 10n ** 18n,
    ...(valueUsd !== undefined && { referenceUusd: usd(valueUsd) }),
    ...over,
  }) as RewardTokenBalance;

const args = (tokens: RewardTokenBalance[], over = {}) => ({
  portfolioKey: 'portfolio81' as const,
  status,
  tokens,
  chains: { Ethereum: okChain() },
  balances: {},
  payoutChain: 'Ethereum',
  ...over,
});

test('swap candidates skip dust, unpriced and empty tokens', t => {
  const tokens = [
    fxn(11.2),
    fxn(1.5, { tokenId: '0x00000000000000000000000000000000000000d1' }),
    fxn(undefined, {
      tokenId: '0x00000000000000000000000000000000000000d2',
      priceError: 'CoinGecko has no price for it',
    }),
    fxn(0, {
      tokenId: '0x00000000000000000000000000000000000000d3',
      amount: 0n,
    }),
  ];
  t.deepEqual(swapCandidates(args(tokens)), [tokens[0]]);
  const p = planSwapPhase({ ...args(tokens), quotes: {} });
  t.deepEqual(
    p.decisions.map(d => [d.action, d.reason]),
    [
      ['dust', 'below $2.00 (10x the gas of the swap)'],
      ['report-only', 'no reference price: CoinGecko has no price for it'],
      ['empty', undefined],
      ['deferred', 'not quoted'],
    ],
  );
  // The dust override swaps the small one too.
  t.is(
    swapCandidates(args(tokens, { thresholds: DUST_OVERRIDE_THRESHOLDS }))
      .length,
    2,
  );
});

test('swap waits for gas, and not on a chain with too little', t => {
  const high = {
    gas: checkGas('Ethereum', 10n ** 12n),
    stepGasUusd: usd(0.2),
  };
  const p = planSwapPhase({
    ...args([fxn(11.2)], { chains: { Ethereum: high } }),
    quotes: {},
  });
  t.is(p.decisions[0].action, 'deferred');
  t.regex(p.decisions[0].reason!, /gas above/);

  const offPayout = swapCandidates(
    args([fxn(0.5, { chain: 'Arbitrum' })], {
      chains: { Arbitrum: okChain(0.01) },
    }),
  );
  t.deepEqual(offPayout, []);
});

test('swap plan selects instructions by index, amount is the minimum', t => {
  const other = fxn(50, {
    tokenId: '0x00000000000000000000000000000000000000d4',
    symbol: 'XYZ',
  });
  const ins = instructionsFor(swapResponse());
  const quotes: Record<string, SwapQuote> = {
    [swapKey('Ethereum', FXN)]: { instructions: ins },
    [swapKey('Ethereum', other.tokenId)]: {
      error: '1inch swap: HTTP 400 insufficient liquidity',
    },
  };
  const p = planSwapPhase({ ...args([fxn(11.2), other]), quotes });
  t.is(p.type, 'claimRewards');
  t.deepEqual(p.steps, [
    {
      src: '@Ethereum',
      dest: '@Ethereum',
      amount: ins.minAmountOut,
      fee: BLD_PER_STEP_UBLD,
      swap: { provider: '1inch', index: 0 },
    },
  ]);
  t.deepEqual(p.oneInchSwaps, [ins]);
  t.is(p.moveUusd, usd(11));
  t.true(
    p.flags.some(f => /XYZ deferred: 1inch: .*insufficient liquidity/.test(f)),
  );
  t.is(p.order, undefined);
});

test('a fresh swap plan must swap the same tokens, by about as much', t => {
  const quote = (over = {}) => ({
    [swapKey('Ethereum', FXN)]: {
      instructions: { ...instructionsFor(swapResponse()), ...over },
    },
  });
  const confirmed = planSwapPhase({ ...args([fxn(11.2)]), quotes: quote() });
  t.deepEqual(
    compareWithConfirmed(
      confirmed,
      planSwapPhase({ ...args([fxn(11.2)]), quotes: quote({ data: '0x01' }) }),
    ),
    [],
  );
  t.deepEqual(
    compareWithConfirmed(
      confirmed,
      planSwapPhase({
        ...args([fxn(11.2)]),
        quotes: quote({ amountIn: 2n * 10n ** 18n }),
      }),
    ),
    [
      `@Ethereum ${FXN} swap input moved by more than 100 bps: 1000000000000000000 -> 2000000000000000000`,
    ],
  );
  const moved = compareWithConfirmed(
    confirmed,
    planSwapPhase({
      ...args([fxn(11.2)]),
      quotes: quote({ minAmountOut: usd(10) }),
    }),
  );
  t.true(moved.some(p => /amount moved by more than 100 bps/.test(p)));
});
