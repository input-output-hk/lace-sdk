/**
 * The `Balance` CIP-209 `getBalances` resolves with: the wallet's UTxOs and
 * the balance of each of its accounts. What a dApp can draw on is the sum of
 * the two. Account funds are spent through a withdrawal that names the
 * reward address, which is why they are given per account.
 */
import { Buffer, Cardano, Serialization } from '@lace-lib/vendor';

import { invalidRequestRefusal } from './errors';

import type { Cip209ApiErrorRefusal } from './errors';
import type { HexBlob } from '@lace-lib/vendor';

/** The balance of one account of the wallet. */
export interface AccountBalance {
  rewardAccount: Cardano.RewardAccount;
  /** What the account holds, direct deposits included. */
  balance: Cardano.Value;
  /** Whether the account is registered. An unregistered account holds no balance. */
  isRegistered: boolean;
}

/** The `Balance` of CIP-209. */
export interface Cip209Balance {
  /** The UTxOs, each as `transaction_unspent_output` CBOR, as `getUtxos` returns them. */
  utxos: HexBlob[];
  /** One CBOR map from reward address to `value`, as `{* reward_account => value}`. */
  accounts: HexBlob;
}

/**
 * Tells why the `utxoPaginate` argument of `getBalances` is refused. Whether
 * the page is in range depends on the UTxOs, which the caller holds.
 *
 * @param utxoPaginate - The argument as the dApp passed it. `undefined` and
 *   `null` both mean it was left out, and nothing is paged.
 * @returns The `APIError.InvalidRequest` refusal when the argument is not an
 *   object with a whole `page` from zero and a whole `limit` from one, or
 *   `undefined` when it is accepted.
 */
export const findUtxoPaginateRefusal = (
  utxoPaginate: unknown,
): Cip209ApiErrorRefusal | undefined => {
  if (utxoPaginate === undefined || utxoPaginate === null) return undefined;
  const { page, limit } = utxoPaginate as { page?: unknown; limit?: unknown };
  return typeof utxoPaginate === 'object' &&
    Number.isSafeInteger(page) &&
    Number.isSafeInteger(limit) &&
    (page as number) >= 0 &&
    (limit as number) >= 1
    ? undefined
    : invalidRequestRefusal(
        'utxoPaginate must hold a page from zero and a limit from one',
      );
};

/** Whether a value holds no coin and no asset. */
const isZero = ({ coins, assets }: Cardano.Value): boolean =>
  coins === 0n &&
  [...(assets?.values() ?? [])].every(quantity => quantity === 0n);

/**
 * Builds the `Balance` `getBalances` resolves with.
 *
 * @param utxos - The wallet's UTxOs, already narrowed to the page the dApp
 *   asked for. Paging applies to them alone, with the semantics of
 *   `getUtxos`, and stays with the caller.
 * @param accounts - Every account of the wallet. Accounts are always
 *   returned in full: the unregistered ones and the ones with a zero balance
 *   are left out, and the rest are written in the byte order of their reward
 *   addresses.
 * @returns The balance.
 * @throws Error When a reward account is not a valid reward address, or
 *   when two listed accounts share one reward address: a CBOR map never
 *   holds a key twice, and adding the two up could count one balance twice.
 */
export const buildBalances = (
  utxos: readonly Cardano.Utxo[],
  accounts: readonly AccountBalance[],
): Cip209Balance => {
  const listed = accounts
    .filter(({ balance, isRegistered }) => isRegistered && !isZero(balance))
    .map(({ rewardAccount, balance }) => {
      const address = Cardano.Address.fromBech32(rewardAccount).asReward();
      if (!address) {
        throw new Error(`Not a reward address: ${rewardAccount}`);
      }
      return { key: address.toAddress().toBytes(), balance };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  for (const [index, { key }] of listed.entries()) {
    if (index > 0 && listed[index - 1]?.key === key) {
      throw new Error(`Duplicate reward account: ${key}`);
    }
  }

  const writer = new Serialization.CborWriter();
  writer.writeStartMap(listed.length);
  for (const { key, balance } of listed) {
    writer.writeByteString(Buffer.from(key, 'hex'));
    writer.writeEncodedValue(
      Buffer.from(Serialization.Value.fromCore(balance).toCbor(), 'hex'),
    );
  }
  return {
    utxos: utxos.map(utxo =>
      Serialization.TransactionUnspentOutput.fromCore([...utxo]).toCbor(),
    ),
    accounts: writer.encodeAsHex(),
  };
};
