// @ts-check
import {
  annihilate,
  getBaggage,
  nextLife,
  test,
} from '@agoric/swingset-vat/tools/prepare-strict-test-env-ava.js';
import { makeDurableZone } from '@agoric/zone/durable.js';
import { prepareVowTools, heapVowE as E } from '@agoric/vow/vat.js';
import { prepareLocalChainAccountKit } from '../src/localchain.js';

for (const legacy of [true, false]) {
  test.serial(
    `MsgSend sequences survive upgrades (${legacy ? 'legacy' : 'current'} state)`,
    async t => {
      annihilate();
      const packets = [];
      const prepare = (firstLife = false) => {
        const zone = makeDurableZone(getBaggage());
        const vowTools = prepareVowTools(zone.subZone('vows'));
        const powersForTransfer = zone.weakMapStore('powersForTransfer');
        const transfer = zone.exo('transfer', undefined, {});
        const system = zone.exo('system', undefined, {
          toBridge: _request => harden([{}]),
        });
        const bank = zone.exo('bank', undefined, {});
        const bridge = zone.exo('transfer bridge', undefined, {
          fromBridge: event => {
            packets.push(event.packet);
          },
        });
        if (!powersForTransfer.has(transfer)) {
          powersForTransfer.init(
            transfer,
            harden({ transferBridgeManager: bridge }),
          );
        }
        // Reproduce the predecessor's account state shape without copying its
        // unrelated methods. Existing accounts do not rerun their initializer.
        const accountZone = zone.subZone('accounts');
        const oldStateZone = {
          ...accountZone,
          exoClassKit: (tag, guards, init, methods) =>
            accountZone.exoClassKit(
              tag,
              guards,
              (...args) => {
                const { lastSequence: _ignored, ...state } = init(...args);
                return legacy ? state : { ...state, lastSequence: 40n };
              },
              methods,
            ),
        };
        const makeKit = prepareLocalChainAccountKit(
          firstLife ? oldStateZone : accountZone,
          { ...vowTools, powersForTransfer },
        );
        return { makeKit, bank, system, transfer };
      };
      const { makeKit, ...powers } = prepare(true);
      const { account } = makeKit(
        'agoric1sender',
        // Only executeTx is exercised; the unused bank/transfer facets are stubs.
        /** @type {Parameters<typeof makeKit>[1]} */ (
          /** @type {unknown} */ (powers)
        ),
      );
      getBaggage().init('account', account);
      const send = async () => {
        const result = await E(getBaggage().get('account')).executeTx(
          harden([
            {
              '@type': '/cosmos.bank.v1beta1.MsgSend',
              fromAddress: 'agoric1sender',
              toAddress: 'agoric1receiver',
              amount: [{ denom: 'uusdc', amount: '123' }],
            },
          ]),
        );
        t.deepEqual(result, [{}]);
      };
      await send();
      await send();
      nextLife();
      prepare();
      await send();
      t.deepEqual(
        packets.map(p => p.sequence),
        legacy ? ['1', '2', '3'] : ['41', '42', '43'],
      );
    },
  );
}
