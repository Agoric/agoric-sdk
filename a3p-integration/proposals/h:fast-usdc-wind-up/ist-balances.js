import assert from 'node:assert/strict';
import { fixture } from './fixture.js';

const anchors = [
  'DAI_axl',
  'DAI_grv',
  'USDC',
  'USDC_axl',
  'USDC_grv',
  'USDT',
  'USDT_axl',
  'USDT_grv',
];

export const readPsmBalances = async (storage, query) => {
  const registry = await storage.readPublished('agoricNames.vbankAsset');
  const { balances } = await query(['bank', 'balances', fixture.dcf]);
  return Promise.all(
    anchors.map(async name => {
      const { anchorPoolBalance } = await storage.readPublished(
        `psm.IST.${name}.metrics`,
      );
      const asset = registry.find(
        ([, info]) => info.brand === anchorPoolBalance.brand,
      );
      assert(asset, `missing bank denom for ${name}`);
      const [denom] = asset;
      const bank = balances.find(coin => coin.denom === denom)?.amount ?? '0';
      return { name, denom, reserve: String(anchorPoolBalance.value), bank };
    }),
  );
};
