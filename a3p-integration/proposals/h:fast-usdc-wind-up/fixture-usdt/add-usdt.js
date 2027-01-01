/* global E */
// The synthetic predecessor includes proposal 59's PSM bootstrap bundle.
async powers => {
  const id =
    'b1-4c34c89b707bc8ece5a41e97e6a354081f7ae8a40391f1462848348613dd1218dcce574b3e30901a9825a966cb85bda6a92ba9f9ce9ba325e4c475f9a678b930';
  const cap = await E(powers.consume.vatAdminSvc).getBundleCap(id);
  const behaviors = await powers.evaluateBundleCap(cap);
  const anchorOptions = {
    decimalPlaces: 6,
    denom:
      'ibc/079DAF1995A28BCD3B4E3D38948BB0FBC1CDE47939820CBAB7C02AFB88FF31A3',
    keyword: 'USDT',
    proposedName: 'USDT',
  };
  const { manifest, options } = behaviors.getManifestForPsm(
    { restoreRef: () => undefined },
    { installKeys: {}, anchorOptions },
  );
  await powers.modules.utils.runModuleBehaviors({
    allPowers: powers,
    behaviors,
    manifest,
    makeConfig: () => ({ options }),
  });
};
