import { dummyLogger } from 'ts-log';

import { Cardano } from '../../../src';

describe('plutusDataUtils', () => {
  describe('tryConvertPlutusMapToUtf8Record', () => {
    it('converts keys and values when they appear to be bytes of utf8 strings', () => {
      expect(
        Cardano.util.tryConvertPlutusMapToUtf8Record(
          {
            data: new Map<Cardano.PlutusData, Cardano.PlutusData>([
              [Buffer.from('key', 'utf8'), Buffer.from('value', 'utf8')],
            ]),
          },
          dummyLogger,
        ),
      ).toEqual({
        key: 'value',
      });
    });

    it('omits keys that cannot be converted to utf8 string', () => {
      expect(
        Cardano.util.tryConvertPlutusMapToUtf8Record(
          {
            data: new Map<Cardano.PlutusData, Cardano.PlutusData>([
              [Buffer.from([1000]), Buffer.from('value', 'utf8')],
            ]),
          },
          dummyLogger,
        ),
      ).toEqual({});
    });

    it('keeps values that cannot converted to utf8 string unchanged', () => {
      const nonStringValue: Cardano.PlutusData = Buffer.from([1000]);
      expect(
        Cardano.util.tryConvertPlutusMapToUtf8Record(
          {
            data: new Map<Cardano.PlutusData, Cardano.PlutusData>([
              [Buffer.from('key', 'utf8'), nonStringValue],
            ]),
          },
          dummyLogger,
        ),
      ).toEqual({ key: nonStringValue });
    });

    it('keeps the first value of a repeated key', () => {
      expect(
        Cardano.util.tryConvertPlutusMapToUtf8Record(
          {
            data: new Map<Cardano.PlutusData, Cardano.PlutusData>([
              [Buffer.from('key', 'utf8'), Buffer.from('first', 'utf8')],
              [Buffer.from('key', 'utf8'), Buffer.from('second', 'utf8')],
            ]),
          },
          dummyLogger,
        ),
      ).toEqual({ key: 'first' });
    });

    it.each([
      ['first', ['efbbbf6e616d65', '6e616d65']],
      ['last', ['6e616d65', 'efbbbf6e616d65']],
    ])(
      'keeps a key with a leading BOM apart from the key without it, when it goes %s',
      (_, keys) => {
        const record = Cardano.util.tryConvertPlutusMapToUtf8Record(
          {
            data: new Map<Cardano.PlutusData, Cardano.PlutusData>(
              keys.map((key, index) => [
                Buffer.from(key, 'hex'),
                BigInt(index),
              ]),
            ),
          },
          dummyLogger,
        );
        expect(record.name).toBe(BigInt(keys.indexOf('6e616d65')));
        expect(record['\uFEFFname']).toBe(
          BigInt(keys.indexOf('efbbbf6e616d65')),
        );
      },
    );

    it('keeps the first value of a repeated "__proto__" key as an ordinary property', () => {
      const record = Cardano.util.tryConvertPlutusMapToUtf8Record(
        {
          data: new Map<Cardano.PlutusData, Cardano.PlutusData>([
            [Buffer.from('__proto__', 'utf8'), 1n],
            [Buffer.from('__proto__', 'utf8'), new Uint8Array([255])],
            [Buffer.from('length', 'utf8'), 2n],
          ]),
        },
        dummyLogger,
      );
      expect(Object.entries(record)).toEqual([
        ['__proto__', 1n],
        ['length', 2n],
      ]);
    });
  });
});
