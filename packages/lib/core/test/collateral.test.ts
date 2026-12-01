import { Cardano, Serialization } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

import { selectCollateral } from '../src/dapp-connector/collateral';

import {
  collateralCases,
  expectedCollateralError,
} from './support/collateral-cases';

const amount = (coins: string) =>
  Serialization.Value.fromCore({ coins: BigInt(coins) }).toCbor();
const valueOf = (utxo: { coins: string; hasTokens?: true }): Cardano.Value => ({
  coins: BigInt(utxo.coins),
  ...(utxo.hasTokens
    ? { assets: new Map([[Cardano.AssetId('a'.repeat(56)), 1n]]) }
    : {}),
});

describe('shared collateral selection', () => {
  it.each(collateralCases)(
    '$name',
    ({ reserved, available, requested, expected }) => {
      reserved.forEach(Object.freeze);
      available.forEach(Object.freeze);
      Object.freeze(reserved);
      Object.freeze(available);
      const selected = selectCollateral(
        {
          reservedUtxos: reserved,
          availableUtxos: available,
          amount: requested === undefined ? undefined : amount(requested),
        },
        valueOf,
      );
      expect(selected).toEqual(
        expected
          ? expected.indices.map(
              index =>
                (expected.pool === 'reserved' ? reserved : available)[index],
            )
          : expectedCollateralError(requested),
      );
    },
  );

  it('defaults an omitted amount to 5 ADA', () => {
    const output = { coins: '8000000' };
    expect(
      selectCollateral(
        { reservedUtxos: [], availableUtxos: [output], amount: undefined },
        valueOf,
      ),
    ).toEqual([output]);
  });

  it.each([{}, 5, null, '', 'not-cbor', '8101', '0102'])(
    'rejects malformed amount %s instead of guessing',
    invalid => {
      expect(
        selectCollateral(
          {
            reservedUtxos: [],
            availableUtxos: [{ coins: '8000000' }],
            amount: invalid,
          },
          valueOf,
        ),
      ).toEqual({ code: -1, info: 'Collateral amount must be a CBOR coin' });
    },
  );
});
