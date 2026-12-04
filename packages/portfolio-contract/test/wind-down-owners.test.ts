/** @file Upgrade-only Cosmos payout association validation. */
import { test } from '@agoric/zoe/tools/prepare-test-env-ava.js';

import type { AccountId } from '@agoric/orchestration';
import { toBech32 } from '@cosmjs/encoding';
import { assertWindDownAgoricOwners } from '../src/wind-down-owners.ts';

const owner = toBech32('agoric', new Uint8Array(20)) as `agoric1${string}`;

test('upgrade mappings require opt-in, existing portfolios and canonical IDs', t => {
  const getOwner = (id: number): AccountId | undefined => {
    if (id === 12) return undefined;
    if (id === 13) return 'eip155:1:0x1111111111111111111111111111111111111111';
    throw Error('unknown portfolio');
  };
  t.notThrows(() =>
    assertWindDownAgoricOwners(true, { '12': owner }, getOwner),
  );
  t.notThrows(() => assertWindDownAgoricOwners(false, {}, getOwner));
  t.throws(() => assertWindDownAgoricOwners(false, { '12': owner }, getOwner), {
    message: /require windDown/,
  });
  t.deepEqual(
    assertWindDownAgoricOwners(true, { '13': owner }, getOwner),
    [13],
  );
  t.throws(() => assertWindDownAgoricOwners(true, { '14': owner }, getOwner), {
    message: /unknown portfolio/,
  });
  for (const key of ['012', '-1', '1.2', 'Infinity', '9007199254740992']) {
    t.throws(
      () => assertWindDownAgoricOwners(true, { [key]: owner }, getOwner),
      { message: /invalid wind-down portfolio ID/ },
    );
  }
});

test('upgrade mappings reject malformed, foreign-chain and wrong-length addresses', t => {
  for (const address of [
    'agoric1invalid',
    toBech32('noble', new Uint8Array(20)),
    toBech32('agoric', new Uint8Array(21)),
  ]) {
    t.throws(() =>
      assertWindDownAgoricOwners(
        true,
        { '12': address as `agoric1${string}` },
        () => undefined,
      ),
    );
    t.throws(() =>
      assertWindDownAgoricOwners(
        true,
        { '13': address as `agoric1${string}` },
        () => 'eip155:1:0x1111111111111111111111111111111111111111',
      ),
    );
  }
});

test('carried-over owner mappings tolerate portfolios converted to EVM', t => {
  const converted = new Set([13]);
  const getOwner = (id: number): AccountId | undefined =>
    converted.has(id)
      ? 'eip155:1:0x1111111111111111111111111111111111111111'
      : undefined;
  const owners = harden({ '12': owner, '13': owner });
  t.deepEqual(assertWindDownAgoricOwners(true, owners, getOwner), [13]);
  converted.add(12);
  t.deepEqual(assertWindDownAgoricOwners(true, owners, getOwner), [12, 13]);
});
