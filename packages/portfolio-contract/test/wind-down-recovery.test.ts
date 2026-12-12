// prepare-test-env has to go 1st; use a blank line to separate it
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';

import type { AccountId } from '@agoric/orchestration';
import { assertWindDownRecoveryAccount } from '../src/portfolio.contract.ts';

const chainIds = harden({ '42161': 'Arbitrum', '8453': 'Base' } as const);
const addr = '0x1234567890abcdef1234567890ABCDEF12345678';

test('accepts an EVM account on a supported chain', t => {
  t.notThrows(() =>
    assertWindDownRecoveryAccount(`eip155:42161:${addr}`, chainIds),
  );
});

test('rejects unusable recovery accounts', t => {
  const cases: [string, string | RegExp][] = [
    [addr, /malformed CAIP-10/],
    [
      `cosmos:agoric-3:agoric1abc`,
      'wind-down recovery account must be an eip155 account: "cosmos:agoric-3:agoric1abc"',
    ],
    [
      `eip155:1:${addr}`,
      'wind-down recovery account chain "1" is not supported',
    ],
    [
      `eip155:toString:${addr}`,
      'wind-down recovery account chain "toString" is not supported',
    ],
    [
      'eip155:42161:0x1234',
      'wind-down recovery account has a malformed address: "eip155:42161:0x1234"',
    ],
  ];
  for (const [accountId, message] of cases) {
    t.throws(
      () => assertWindDownRecoveryAccount(accountId as AccountId, chainIds),
      { message },
      accountId,
    );
  }
});
