/** @file Validate the upgrade's Cosmos portfolio payout associations. */
import type { AccountId, Bech32Address } from '@agoric/orchestration';
import { fromBech32 } from '@cosmjs/encoding';
import { Fail, q } from '@endo/errors';

/**
 * Validate configuration, relying on the upgrade operator for owner provenance.
 * `getSourceAccountId` must throw for a portfolio that does not exist.
 * @returns IDs of converted portfolios whose inherited entries are ignored.
 */
export const assertWindDownAgoricOwners = (
  enabled: boolean,
  owners: Record<string, Bech32Address>,
  getSourceAccountId: (id: number) => AccountId | undefined,
): readonly number[] => {
  const converted: number[] = [];
  for (const [key, address] of Object.entries(owners)) {
    enabled || Fail`Agoric wind-down owners require windDown`;
    const id = Number(key);
    (Number.isSafeInteger(id) && id >= 0 && String(id) === key) ||
      Fail`invalid wind-down portfolio ID ${q(key)}`;
    const sourceAccountId = getSourceAccountId(id);
    const decoded = fromBech32(address);
    (decoded.prefix === 'agoric' && decoded.data.length === 20) ||
      Fail`invalid Agoric wind-down owner ${q(address)}`;
    if (sourceAccountId) converted.push(id);
  }
  return harden(converted);
};
harden(assertWindDownAgoricOwners);
