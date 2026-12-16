import { describe, expect, it } from 'vitest';

import { Asset } from '../../../src';

describe('NftMetadata.decodeProperty', () => {
  const decode = Asset.NftMetadata.decodeProperty;

  it('reads the type, ordered traits and hash of mainnet SpaceBud #0', () => {
    expect(decode('4446726f67')).toBe('Frog');
    expect(
      decode(
        '9f495374617220537569744a4368657374706c6174654442656c744e436f76657265642048656c6d6574ff',
      ),
    ).toEqual(['Star Suit', 'Chestplate', 'Belt', 'Covered Helmet']);
    expect(
      decode(
        '5820416fe94d5b057e5269922ba320ad3ee895adf3cb232d1f6c69781ce50dbe342c',
      ),
    ).toBe('416fe94d5b057e5269922ba320ad3ee895adf3cb232d1f6c69781ce50dbe342c');
  });

  it('keeps binary values and map keys visible even when the bytes are valid UTF-8', () => {
    expect(decode('43102030')).toBe('102030');
    expect(decode('43ff0000')).toBe('ff0000');
    expect(decode('4100')).toBe('00');
    expect(decode('40')).toBe('0x');
    expect(decode('a2417f014002')).toEqual({ '7f': 1, '0x': 2 });
    expect(decode('42c3a9')).toBe('é');
  });

  it('preserves tabs and line breaks in text values and renders them as hex in map keys', () => {
    const encoded = '464109420d0a43';
    expect(decode('a1' + encoded + encoded)).toEqual({
      '4109420d0a43': 'A\tB\r\nC',
    });
    expect(decode('4409200d0a')).toBe('09200d0a');
    expect(decode('43410a00')).toBe('410a00');
    expect(decode('43410aff')).toBe('410aff');
  });

  it('preserves nested numbers and exact large integers', () => {
    expect(decode('a1456c6576656c182a')).toEqual({ level: 42 });
    expect(decode('1b0020000000000001')).toBe('9007199254740993');
    expect(decode('c349010000000000000000')).toBe('-18446744073709551617');
  });

  it.each([
    'a241ff0142666602',
    'a20101413102',
    '4446726f',
    '4446726f6700',
    'fff',
    'gg',
    'd87980',
    'a1810001',
  ])('retains the original ambiguous or invalid property %s', input => {
    expect(decode(input)).toBe(input);
  });

  it('accepts 65,536 encoded bytes and rejects 65,537', () => {
    const atLimit = '59fffd' + '61'.repeat(65_533);
    const oversized = '59fffe' + '61'.repeat(65_534);
    expect(decode(atLimit)).toBe('a'.repeat(65_533));
    expect(decode(oversized)).toBe(oversized);
  });

  it('limits property nesting', () => {
    const deep = '81'.repeat(65) + '00';
    expect(decode(deep)).toBe(deep);
  });
});
