import { adjustPendingUtxos } from '@lace-lib/core/dapp-connector/pending';
import { describe, expect, it } from 'vitest';

describe('pending output set adjustment', () => {
  const source = { ref: 'source#0', value: 10n };
  const parent = { ref: 'parent#0', value: 9n };
  const child = { ref: 'child#0', value: 8n };
  const key = (utxo: typeof source) => utxo.ref;
  const effects = [
    {
      txId: 'parent',
      spent: [source.ref],
      outputs: [parent],
      offerOutputs: true,
    },
    {
      txId: 'child',
      spent: [parent.ref],
      outputs: [child],
      offerOutputs: true,
    },
  ];

  it('preserves the fresh reference when there are no effects', () => {
    const fresh = [source];
    expect(adjustPendingUtxos(fresh, [], key)).toBe(fresh);
  });

  it.each([effects, [...effects].reverse()])(
    'spend evidence wins over producer and stale snapshots',
    (...ordered) => {
      expect(adjustPendingUtxos([source, parent], ordered, key)).toEqual([
        child,
      ]);
    },
  );

  it('keeps fresh values authoritative and does not mutate inputs', () => {
    const fresh = [{ ...child, value: 7n }];
    expect(adjustPendingUtxos(fresh, effects, key)).toEqual(fresh);
    expect(fresh[0].value).toBe(7n);
    expect(effects[1].outputs[0].value).toBe(8n);
  });

  it('retains settled guards without synthesizing a missing output', () => {
    expect(
      adjustPendingUtxos(
        [source, parent],
        effects.map(effect => ({ ...effect, offerOutputs: false })),
        key,
      ),
    ).toEqual([]);
  });

  it('withholds unknown submission outputs from both fresh and synthetic sets', () => {
    expect(
      adjustPendingUtxos(
        [source, parent],
        [
          { ...effects[0], offerOutputs: false, withheldOutputs: [parent] },
          { txId: 'other', spent: [], outputs: [parent], offerOutputs: true },
        ],
        key,
      ),
    ).toEqual([]);
  });
});
