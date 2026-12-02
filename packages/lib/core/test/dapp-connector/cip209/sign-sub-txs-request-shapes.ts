/**
 * The shapes a CIP-209 `signSubTxs` request can have, each with what every
 * Lace connector answers it for its shape alone: the request is taken on, or
 * it is refused as invalid before the wallet is looked at.
 *
 * The rules are the shared engine's. Three connectors ask them, each at its
 * own door: the legacy connector in its API, the extension shell in its
 * params reader and lace-next in its request router. This table is run
 * against all three and against the engine, so the same request cannot come
 * to get a different answer from one of them.
 *
 * The connectors live in closures that cannot import one another, so each
 * keeps a copy of this file next to its tests and checks that copy against
 * this one, text for text. It imports nothing for that reason.
 */

/** One request, and whether its shape is taken on or refused as invalid. */
export interface SignSubTxsRequestShape {
  name: string;
  /** The first argument, as the dApp passed it. */
  subTxs: unknown;
  /** The second argument. Absent when the dApp left it out. */
  format?: unknown;
  expected: 'accepted' | 'invalid';
}

/** A subtransaction with an empty body, an empty witness set and no auxiliary data. */
const SUB_TRANSACTION = '83a0a0f6';

/** The most hex characters the entries of one request may add up to. */
const MAX_REQUEST_HEX_LENGTH = 131_072;

/** The most entries one request may carry. */
const MAX_ENTRIES = 16;

/** One CBOR item of the given number of hex characters: a byte string. */
const byteString = (hexLength: number): string => {
  const bytes = hexLength / 2 - 3;
  return `59${bytes.toString(16).padStart(4, '0')}${'00'.repeat(bytes)}`;
};

/** A list of the same subtransaction, the given number of times. */
const subTransactions = (count: number): string[] =>
  Array.from({ length: count }, () => SUB_TRANSACTION);

export const SIGN_SUB_TXS_REQUEST_SHAPES: readonly SignSubTxsRequestShape[] = [
  { name: 'no format', subTxs: [SUB_TRANSACTION], expected: 'accepted' },
  {
    name: 'an undefined format',
    subTxs: [SUB_TRANSACTION],
    format: undefined,
    expected: 'accepted',
  },
  {
    name: 'a null format',
    subTxs: [SUB_TRANSACTION],
    format: null,
    expected: 'accepted',
  },
  {
    name: 'the witnessSet format',
    subTxs: [SUB_TRANSACTION],
    format: 'witnessSet',
    expected: 'accepted',
  },
  {
    name: 'the full format',
    subTxs: [SUB_TRANSACTION],
    format: 'full',
    expected: 'accepted',
  },
  {
    name: 'an unknown format',
    subTxs: [SUB_TRANSACTION],
    format: 'cbor',
    expected: 'invalid',
  },
  {
    name: 'a known format in another case',
    subTxs: [SUB_TRANSACTION],
    format: 'Full',
    expected: 'invalid',
  },
  {
    name: 'an empty format',
    subTxs: [SUB_TRANSACTION],
    format: '',
    expected: 'invalid',
  },
  {
    name: 'a number as the format',
    subTxs: [SUB_TRANSACTION],
    format: 7,
    expected: 'invalid',
  },
  {
    name: 'an object as the format',
    subTxs: [SUB_TRANSACTION],
    format: {},
    expected: 'invalid',
  },
  {
    name: 'false as the format',
    subTxs: [SUB_TRANSACTION],
    format: false,
    expected: 'invalid',
  },
  { name: 'an empty list', subTxs: [], expected: 'invalid' },
  {
    name: 'an empty list and an unknown format',
    subTxs: [],
    format: 'cbor',
    expected: 'invalid',
  },
  {
    name: 'a string for the list',
    subTxs: SUB_TRANSACTION,
    expected: 'invalid',
  },
  { name: 'nothing for the list', subTxs: undefined, expected: 'invalid' },
  { name: 'an entry that is a number', subTxs: [5], expected: 'invalid' },
  {
    name: 'an entry that is null',
    subTxs: [SUB_TRANSACTION, null],
    expected: 'invalid',
  },
  { name: 'an empty entry', subTxs: [''], expected: 'invalid' },
  {
    name: 'as many entries as a request may hold',
    subTxs: subTransactions(MAX_ENTRIES),
    expected: 'accepted',
  },
  {
    name: 'one entry more than a request may hold',
    subTxs: subTransactions(MAX_ENTRIES + 1),
    expected: 'invalid',
  },
  {
    name: 'too many entries and an unknown format',
    subTxs: subTransactions(MAX_ENTRIES + 1),
    format: 'cbor',
    expected: 'invalid',
  },
  {
    name: 'entries that add up to the most hex a request may hold',
    subTxs: [
      SUB_TRANSACTION,
      byteString(MAX_REQUEST_HEX_LENGTH - SUB_TRANSACTION.length),
    ],
    expected: 'accepted',
  },
  {
    name: 'entries that add up to one byte more than a request may hold',
    subTxs: [
      SUB_TRANSACTION,
      byteString(MAX_REQUEST_HEX_LENGTH - SUB_TRANSACTION.length + 2),
    ],
    expected: 'invalid',
  },
  {
    name: 'an entry followed by another CBOR item',
    subTxs: [`${SUB_TRANSACTION}a0`],
    expected: 'invalid',
  },
  {
    name: 'an entry framed as an indefinite-length array',
    subTxs: [`9f${SUB_TRANSACTION.slice(2)}ff`],
    expected: 'invalid',
  },
  {
    name: 'an entry that lacks its last hex digit',
    subTxs: [SUB_TRANSACTION.slice(0, -1)],
    expected: 'invalid',
  },
  {
    name: 'an entry followed by one hex digit',
    subTxs: [`${SUB_TRANSACTION}0`],
    expected: 'invalid',
  },
  {
    name: 'a second entry followed by one hex digit',
    subTxs: [SUB_TRANSACTION, `${SUB_TRANSACTION}f`],
    expected: 'invalid',
  },
  {
    name: 'an entry that starts with no hex',
    subTxs: [`zz${SUB_TRANSACTION.slice(2)}`],
    expected: 'invalid',
  },
  {
    name: 'an entry that ends with no hex',
    subTxs: [`${SUB_TRANSACTION}zz`],
    expected: 'invalid',
  },
  {
    name: 'an entry with a hex prefix mark',
    subTxs: [`0x${SUB_TRANSACTION}`],
    expected: 'invalid',
  },
  {
    name: 'an entry in upper-case hex',
    subTxs: [SUB_TRANSACTION.toUpperCase()],
    expected: 'accepted',
  },
  {
    name: 'an entry in upper-case hex and the full format',
    subTxs: [SUB_TRANSACTION.toUpperCase()],
    format: 'full',
    expected: 'accepted',
  },
  {
    name: 'an entry in mixed-case hex',
    subTxs: ['83A0a0F6'],
    expected: 'accepted',
  },
];
