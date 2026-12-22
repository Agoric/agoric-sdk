# FastUSDC pool bank refunds

Five failed March 2025 IBC advances returned **0.099850 USDC** of outstanding LP principal to `poolAccount` (`agoric1zcqu6ug37luep6eq6hd8jzl478ku9mg9jyvtmuvaqfv39qe5j58qhz8ydx`). Each advance was for 0.019970 USDC after fees on a 0.030000-USDC deposit. Packet forwarding exhausted its retries and the Agoric acknowledgement credited the refund to the pool bank account. These refunds are separate from the [24 settlement replacement payments](settle-opco-payments.json).

The sends used Agoric `transfer/channel-62` to Noble `transfer/channel-21`. Match each acknowledgement to its send by packet sequence, then match the send to the FastUSDC advance by destination, principal, and block height. The send was in the same block as the `ADVANCING` record or one block later. The five records were still `ADVANCING` in the 15 December 2026 reconciliation of the 299.739207-USDC pool encumbrance.

| Packet | Advance record (EVM tx) | Destination chain | Agoric send height | Agoric refund acknowledgement | Pool bank USDC after refund |
| --- | --- | --- | ---: | --- | ---: |
| 1641 | `0xd4f8eac302ae32ec0e938595765dc197383d0e955bb4a636545fb66910f541e5` | Terra | [18748516](https://main-a.rpc.agoric.net/block_results?height=18748516) | [18748914](https://www.mintscan.io/agoric/tx/89FE25F772F256B1E83A1E896DE5677BB045794716048F46C11FB9B07F4FA816) | 0.019970 |
| 1669 | `0xbacfcb541377bbc127b4dbe31964cf0817d90d8a3ebd2734eb82ddf7d3ebd5e0` | Terra | [18748690](https://main-a.rpc.agoric.net/block_results?height=18748690) | [18749136](https://www.mintscan.io/agoric/tx/29FBB9457C561C5E2DD3F263833AA0508636FF497CC674F7BA8781FEB61EC666) | 0.039940 |
| 1643 | `0x9fa33fc6900dedf67cecc63397adb2239e88e12b65aba0ab4f653f67c2068f2b` | Migaloo | [18748520](https://main-a.rpc.agoric.net/block_results?height=18748520) | [18749659](https://www.mintscan.io/agoric/tx/6135250048A8FF54C8505E0C9486C309776985DC86E66A6F1DEE9DC1D78AAAA3) | 0.059910 |
| 1667 | `0x7f3850bb41b13a21faec367160050fe8b8a2e17346ca0ab6182cadf05ba773f0` | Migaloo | [18748688](https://main-a.rpc.agoric.net/block_results?height=18748688) | [18749860](https://www.mintscan.io/agoric/tx/FCBF0D20F163B7ABDA328E7CF97EA3A32534D74058241F0250EFCCAF0BF7DB85) | 0.079880 |
| 1724 | `0x087be46189ffebc11769c1791c5866f179741ac40f31310df5ef623aa36b577b` | Terra | [18775225](https://main-a.rpc.agoric.net/block_results?height=18775225) | [18775636](https://www.mintscan.io/agoric/tx/14AFED27CDE50660674F00502EADD5A539B621E2BFF0CB9795E683C4B419D52B) | 0.099850 |

The [archive bank balance endpoint](https://main-a.api.agoric.net/cosmos/bank/v1beta1/balances/agoric1zcqu6ug37luep6eq6hd8jzl478ku9mg9jyvtmuvaqfv39qe5j58qhz8ydx) reported zero USDC at height 18748913 and the balances above at the acknowledgement heights. Query those heights with the `x-cosmos-block-height` request header and check the response height. The 15 December 2026 snapshot at height 28755058 still showed 0.099850 USDC in denom `ibc/FE98AAD68F02F03565E9FA39A5E627946699B2B07115889ED812D8BA639576A9`.

The [contract recovery path](../../fast-usdc-contract/src/fast-usdc.flows.ts) is designed to return a rejected advance from the pool bank account to the LP pool. These refunds remained in the account. The bank records do not establish why the recovery stopped.
