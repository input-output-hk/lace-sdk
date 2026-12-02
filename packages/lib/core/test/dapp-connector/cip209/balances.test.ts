import { Cardano, HexBlob, Serialization } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

import {
  buildBalances,
  Cip209ApiErrorCode,
  findUtxoPaginateRefusal,
} from '../../../src/dapp-connector/cip209';

import { ADA, foreign, other, own, ownStake, txIn, utxo } from './fixtures';

import type { Party } from './fixtures';
import type { AccountBalance } from '../../../src/dapp-connector/cip209';

/** Reads `{* reward_account => value}` back as reward address bytes and values. */
const readAccounts = (cbor: HexBlob): [string, Cardano.Value][] => {
  const reader = new Serialization.CborReader(cbor);
  const size = reader.readStartMap();
  const entries: [string, Cardano.Value][] = [];
  for (let read = 0; read < (size ?? 0); read++) {
    const key = HexBlob.fromBytes(reader.readByteString());
    const value = Serialization.Value.fromCbor(
      HexBlob.fromBytes(reader.readEncodedValue()),
    ).toCore();
    entries.push([key, value]);
  }
  return entries;
};

const rewardBytes = ({ rewardAccount }: Party): string =>
  Cardano.Address.fromBech32(rewardAccount).toBytes();

describe('getBalances', () => {
  it('returns the UTxOs as getUtxos does', () => {
    const utxos: Cardano.Utxo[] = [
      utxo(txIn('a1'), own, { coins: 10n * ADA }),
      utxo(txIn('a2', 3), own, { coins: 5n * ADA }),
    ];
    const { utxos: encoded } = buildBalances(utxos, []);
    expect(
      encoded.map(cbor =>
        Serialization.TransactionUnspentOutput.fromCbor(cbor).toCore(),
      ),
    ).toEqual(
      utxos.map(([{ index, txId }, output]) => [{ index, txId }, output]),
    );
  });

  it('returns an empty map when no account holds a balance', () => {
    expect(buildBalances([], []).accounts).toBe('a0');
  });

  it('lists each registered account with a balance, by reward address', () => {
    const asset = Cardano.AssetId(`${'ab'.repeat(28)}4e4654`);
    const accounts: AccountBalance[] = [
      { ...ownStake, balance: { coins: 3n * ADA }, isRegistered: true },
      { ...own, balance: { coins: 0n }, isRegistered: true },
      { ...foreign, balance: { coins: 9n * ADA }, isRegistered: false },
      {
        ...other,
        balance: { coins: 0n, assets: new Map([[asset, 7n]]) },
        isRegistered: true,
      },
    ];
    const listed = readAccounts(buildBalances([], accounts).accounts);
    const expected: [string, Cardano.Value][] = [
      [rewardBytes(ownStake), { coins: 3n * ADA }],
      [rewardBytes(other), { coins: 0n, assets: new Map([[asset, 7n]]) }],
    ];
    expect(listed).toEqual(expected.sort(([a], [b]) => (a < b ? -1 : 1)));
  });

  it('rejects an account that is not a reward address', () => {
    expect(() =>
      buildBalances(
        [],
        [
          {
            rewardAccount: own.address as unknown as Cardano.RewardAccount,
            balance: { coins: ADA },
            isRegistered: true,
          },
        ],
      ),
    ).toThrow('Not a reward address');
  });

  it('rejects two listed accounts with one reward address', () => {
    const account: AccountBalance = {
      ...ownStake,
      balance: { coins: 3n * ADA },
      isRegistered: true,
    };
    expect(() => buildBalances([], [account, account])).toThrow(
      'Duplicate reward account',
    );
  });

  it('lists an account once when its other mention holds nothing', () => {
    const accounts: AccountBalance[] = [
      { ...ownStake, balance: { coins: 3n * ADA }, isRegistered: true },
      { ...ownStake, balance: { coins: 0n }, isRegistered: true },
    ];
    expect(readAccounts(buildBalances([], accounts).accounts)).toEqual([
      [rewardBytes(ownStake), { coins: 3n * ADA }],
    ]);
  });
});

describe('getBalances utxoPaginate', () => {
  it.each([
    { label: 'an argument left out', utxoPaginate: undefined },
    { label: 'a null argument', utxoPaginate: null },
    { label: 'the first page', utxoPaginate: { page: 0, limit: 1 } },
    { label: 'a later page', utxoPaginate: { page: 3, limit: 50 } },
  ])('accepts $label', ({ utxoPaginate }) => {
    expect(findUtxoPaginateRefusal(utxoPaginate)).toBeUndefined();
  });

  it.each([
    { label: 'a negative page', utxoPaginate: { page: -1, limit: 10 } },
    { label: 'a limit of zero', utxoPaginate: { page: 0, limit: 0 } },
    { label: 'a negative limit', utxoPaginate: { page: 0, limit: -5 } },
    { label: 'a fractional page', utxoPaginate: { page: 0.5, limit: 10 } },
    { label: 'a fractional limit', utxoPaginate: { page: 0, limit: 1.5 } },
    {
      label: 'a page that is no number',
      utxoPaginate: { page: '0', limit: 1 },
    },
    { label: 'a missing limit', utxoPaginate: { page: 0 } },
    { label: 'a value that is no object', utxoPaginate: 3 },
  ])('refuses $label as an invalid request', ({ utxoPaginate }) => {
    expect(findUtxoPaginateRefusal(utxoPaginate)).toEqual({
      type: 'APIError',
      code: Cip209ApiErrorCode.InvalidRequest,
      info: 'utxoPaginate must hold a page from zero and a limit from one',
    });
  });
});
