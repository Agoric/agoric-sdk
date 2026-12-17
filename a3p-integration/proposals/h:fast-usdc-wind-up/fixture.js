/** @file Accounting inputs for the FastUSDC wind-up fixture. */

/** USDC amounts are in micro-USDC. Holder shares are in FastLP base units. */
export const fixture = harden(
  /** @type {const} */ ({
    settlement: 12_634_742_981n,
    poolBank: 99_850n,
    principal: 299_739_207n,
    poolIncome: 41_160_881n,
    holders: [
      {
        address: 'agoric10lrwqsh64r0y7s20wn29k4d76pmr2d3fcke5xd',
        shares: 500_000_000n,
      },
      {
        address: 'agoric12mpc657pxmugtkpvja2nmqgwurpk7tpq8gsg4e',
        shares: 541_032_258n,
      },
    ],
    borrower: 'agoric14lnwwraccj6sd2u33vr9f2amszjdsa89w5738w',
    usdcDenom:
      'ibc/FE98AAD68F02F03565E9FA39A5E627946699B2B07115889ED812D8BA639576A9',
    opco: 'agoric15qxmfufeyj4zm9zwnsczp72elxsjsvd0vm4q8h',
    opcoCap: 12_335_103_624n,
  }),
);
