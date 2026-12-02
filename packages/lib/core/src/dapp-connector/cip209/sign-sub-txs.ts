/**
 * The rules of CIP-209 `signSubTxs`: the wallet signs subtransactions as a
 * participant, for another party to wrap and submit. It never balances,
 * wraps or submits, and never modifies a subtransaction body.
 *
 * This module describes what to sign and what to show. The signing itself,
 * and writing each returned entry in the requested format, is the caller's.
 */
import {
  HexBlob,
  inspectTransactionReview,
  Serialization,
} from '@lace-lib/vendor';

import { hasBodyKey } from './body-keys';
import {
  hasBytesAfterFirstItem,
  hasIndefiniteLengthFrame,
  isHexBytes,
} from './cbor-item';
import { invalidRequestRefusal } from './errors';
import {
  MAX_CIP209_REQUEST_HEX_LENGTH,
  MAX_SIGN_SUB_TXS_ENTRIES,
} from './limits';
import { findSubTransactionsRefusal } from './sign-tx';
import {
  inspectLevelWitnesses,
  toBatchLevels,
  toBatchWitnessContext,
} from './witnesses';

import type { Cip209ApiErrorRefusal, Cip209Refusal } from './errors';
import type {
  Cardano,
  Crypto,
  TransactionReview,
  TransactionReviewArgs,
  TransactionReviewSubTransaction,
} from '@lace-lib/vendor';

/** The key of the fee in a transaction body, which a subtransaction body never carries. */
const FEE_BODY_KEY = 2n;

/**
 * What the wallet returns per entry: its witness set, or with `full` the
 * signed entry. An entry the wallet adds no witness to comes back as an
 * empty witness set, or with `full` unchanged.
 */
export type SignSubTxsFormat = 'full' | 'witnessSet';

/** A subtransaction entry of a `signSubTxs` request. */
export interface SignSubTxsSubTransactionEntry {
  kind: 'subTransaction';
  /** The position of the entry in the request, which the result keeps. */
  index: number;
  id: Cardano.TransactionId;
  /** The entry as the dApp passed it. */
  cbor: HexBlob;
  /**
   * The keys of the signing account that witness the entry. Empty when the
   * wallet has nothing to sign for it, which is accepted.
   */
  keyHashes: Crypto.Ed25519KeyHashHex[];
  /**
   * The review of this subtransaction on its own. Its balance change counts
   * nothing another entry pays the user, since whoever wraps the entries
   * decides which of them go into a batch.
   */
  review: TransactionReviewSubTransaction;
  /** Inputs that did not resolve. Their value is missing from the review. */
  unresolvedInputs: Cardano.TxIn[];
}

/** An ordinary transaction entry of a `signSubTxs` request, signed as `signTx` would. */
export interface SignSubTxsTransactionEntry {
  kind: 'transaction';
  /** The position of the entry in the request, which the result keeps. */
  index: number;
  id: Cardano.TransactionId;
  /** The entry as the dApp passed it. */
  cbor: HexBlob;
  /** The keys of the signing account that witness the top level of the entry. */
  keyHashes: Crypto.Ed25519KeyHashHex[];
  /** The review of this transaction on its own. */
  review: TransactionReview;
}

/** One entry of a `signSubTxs` request. */
export type SignSubTxsEntry =
  | SignSubTxsSubTransactionEntry
  | SignSubTxsTransactionEntry;

/** What the wallet does with a `signSubTxs` request it accepts. */
export interface AcceptedSignSubTxsPlan {
  isRefused: false;
  format: SignSubTxsFormat;
  /** One entry per entry of the request, in the same order. */
  entries: SignSubTxsEntry[];
  /**
   * True when the request holds more than one subtransaction. The user must
   * then be told that each can be included on its own, and that signing them
   * together does not guarantee they are executed together.
   */
  shouldExplainIndependentInclusion: boolean;
  /**
   * True when the request holds a subtransaction, as an entry or carried by
   * an ordinary transaction entry, and the Dijkstra era is not active. The wallet signs it all the same: whether a signed
   * subtransaction is usable yet is for the dApp and the user to judge.
   */
  hasSubTransactionsBeforeDijkstra: boolean;
}

/** The outcome of planning a `signSubTxs` request. */
export type SignSubTxsPlan =
  | AcceptedSignSubTxsPlan
  | { isRefused: true; refusal: Cip209Refusal };

/** What planning a `signSubTxs` request needs. */
export interface PlanSignSubTxsParams extends TransactionReviewArgs {
  /** The entries the dApp passed, each as a CBOR hex string. */
  entries: readonly string[];
  /**
   * The format the dApp asked for. Defaults to `witnessSet` when it is left
   * out or `null`, which is how a transport that writes JSON carries an
   * argument the dApp left out.
   */
  format?: string | null;
  /**
   * Whether the Dijkstra era is active on the network of the request. It
   * never refuses a request, since the method works in any era.
   */
  isDijkstraEra: boolean;
}

type DecodedEntry =
  | { kind: 'subTransaction'; subTransaction: Serialization.SubTransaction }
  | { kind: 'transaction'; transaction: Serialization.Transaction };

/**
 * Decodes an entry as the transaction or the subtransaction it is.
 *
 * @param cbor - The entry.
 * @returns The decoded entry, or `undefined` when it is neither.
 */
const decodeEntry = (cbor: string): DecodedEntry | undefined => {
  try {
    const reader = new Serialization.CborReader(HexBlob(cbor));
    reader.readStartArray();
    return hasBodyKey(
      HexBlob.fromBytes(reader.readEncodedValue()),
      FEE_BODY_KEY,
    )
      ? {
          kind: 'transaction',
          transaction: Serialization.Transaction.fromCbor(
            cbor as Serialization.TxCBOR,
          ),
        }
      : {
          kind: 'subTransaction',
          subTransaction: Serialization.SubTransaction.fromCbor(HexBlob(cbor)),
        };
  } catch {
    return undefined;
  }
};

/**
 * Reviews a subtransaction as the only one of a batch with an empty top
 * level, so nothing of another entry reaches its amounts.
 */
const reviewSubTransaction = async (
  subTransaction: Serialization.SubTransaction,
  reviewArgs: TransactionReviewArgs,
): Promise<
  Pick<SignSubTxsSubTransactionEntry, 'review' | 'unresolvedInputs'>
> => {
  const id = subTransaction.getId();
  const alone: Cardano.SubTransaction & { id: Cardano.TransactionId } = {
    ...subTransaction.toCore(),
    id,
  };
  const { subTransactions, unresolvedInputs } = await inspectTransactionReview(
    {
      id,
      body: { inputs: [], outputs: [], fee: 0n, subTransactions: [alone] },
      witness: { signatures: new Map() },
    },
    reviewArgs,
  );
  const [review] = subTransactions;
  if (!review) {
    throw new Error(`Subtransaction ${id} was left out of its own review`);
  }
  return { review, unresolvedInputs };
};

/**
 * Tells why a `signSubTxs` request is refused for its shape alone, before
 * any entry is decoded. It reads nothing but the request, so a connector can
 * ask before it stores or resolves anything, and `planSignSubTxs` asks
 * again.
 *
 * A request is refused when:
 * - `format` is given and is neither `witnessSet` nor `full`. A `null`
 *   format is a format left out.
 * - The list is empty, since there is nothing to approve.
 * - The list holds more than `MAX_SIGN_SUB_TXS_ENTRIES` entries, or its
 *   entries add up to more than `MAX_CIP209_REQUEST_HEX_LENGTH` hex
 *   characters.
 * - An entry is not a non-empty, even-length hex string. Hex digits of
 *   either case are accepted.
 * - Bytes follow an entry, since they would be no part of what is signed.
 * - The outer array of an entry has no stated length. The answer of the
 *   `full` format is written over a frame of a known length, so the entry
 *   would come back framed differently from how it was sent.
 *
 * @param entries - The entries the dApp passed, each as a CBOR hex string.
 * @param format - The format the dApp asked for, as it passed it.
 * @returns The `APIError.InvalidRequest` refusal, or `undefined` when the
 *   shape of the request is accepted.
 */
export const findSignSubTxsRequestRefusal = (
  entries: readonly string[],
  format?: string | null,
): Cip209ApiErrorRefusal | undefined => {
  if (
    format !== undefined &&
    format !== null &&
    format !== 'witnessSet' &&
    format !== 'full'
  ) {
    return invalidRequestRefusal(
      `The format must be "witnessSet" or "full", got "${format}"`,
    );
  }
  if (entries.length === 0) {
    return invalidRequestRefusal('No subtransaction was given to sign');
  }
  if (entries.length > MAX_SIGN_SUB_TXS_ENTRIES) {
    return invalidRequestRefusal(
      `The request must hold at most ${MAX_SIGN_SUB_TXS_ENTRIES} entries`,
    );
  }
  const totalHexLength = entries.reduce(
    (total, { length }) => total + length,
    0,
  );
  if (totalHexLength > MAX_CIP209_REQUEST_HEX_LENGTH) {
    return invalidRequestRefusal(
      `The entries must hold at most ${
        MAX_CIP209_REQUEST_HEX_LENGTH / 2
      } bytes in all`,
    );
  }
  for (const [index, cbor] of entries.entries()) {
    if (!isHexBytes(cbor)) {
      return invalidRequestRefusal(
        `Entry ${index} must be a non-empty even-length hex string`,
      );
    }
    if (hasBytesAfterFirstItem(cbor)) {
      return invalidRequestRefusal(
        `Entry ${index} must be exactly one CBOR item`,
      );
    }
    if (hasIndefiniteLengthFrame(cbor)) {
      return invalidRequestRefusal(
        `Entry ${index} must be framed as a definite-length array`,
      );
    }
  }
  return undefined;
};

/**
 * Decides what the wallet signs and shows for a `signSubTxs` request, before
 * the user is asked. One approval covers the whole list.
 *
 * A subtransaction is never refused for what it lacks: one the wallet has
 * nothing to sign for is accepted, the witnesses of other parties are theirs
 * to add, and whether it is usable yet is for the dApp and the user to judge.
 * The same holds for the era: a subtransaction is planned whether or not the
 * Dijkstra era is active, and the plan tells when it is not.
 *
 * A subtransaction entry is inspected on its own, with the scripts it
 * provides itself, since whoever wraps it decides what else the batch holds.
 * The wallet therefore signs for a native script the entry requires only
 * when the entry also provides that script.
 *
 * Refusals:
 * - `APIError.InvalidRequest` for a request `findSignSubTxsRequestRefusal`
 *   refuses, or when an entry is neither a subtransaction nor a transaction.
 * - `TxSignError.SubTxWitnessesMissing` when an ordinary transaction entry
 *   carries a subtransaction that is not fully witnessed, as `signTx` would
 *   reject it. The whole call is rejected, as it returns one entry per input.
 *
 * @param params - The entries, the format, whether the Dijkstra era is
 *   active, the input resolver, what the signing account owns and the
 *   deposit parameters.
 * @returns The plan, or the refusal the call rejects with.
 */
export const planSignSubTxs = async ({
  entries,
  format,
  isDijkstraEra,
  ...reviewArgs
}: PlanSignSubTxsParams): Promise<SignSubTxsPlan> => {
  const refuse = (refusal: Cip209Refusal): SignSubTxsPlan => ({
    isRefused: true,
    refusal,
  });
  const requestRefusal = findSignSubTxsRequestRefusal(entries, format);
  if (requestRefusal) return refuse(requestRefusal);

  const planned: SignSubTxsEntry[] = [];
  let hasBatchEntry = false;
  for (const [index, cbor] of entries.entries()) {
    const decoded = decodeEntry(cbor);
    if (!decoded) {
      return refuse(
        invalidRequestRefusal(
          `Entry ${index} is neither a subtransaction nor a transaction`,
        ),
      );
    }
    if (decoded.kind === 'transaction') {
      const { transaction } = decoded;
      const { topLevel, subTransactions } = toBatchLevels(transaction);
      const batch = await toBatchWitnessContext(
        [topLevel, ...subTransactions],
        reviewArgs,
      );
      const refusal = await findSubTransactionsRefusal(subTransactions, batch);
      if (refusal) return refuse(refusal);
      hasBatchEntry ||= subTransactions.length > 0;
      const { ownKeyHashes } = await inspectLevelWitnesses(topLevel, batch);
      planned.push({
        kind: 'transaction',
        index,
        id: topLevel.id,
        cbor: HexBlob(cbor),
        keyHashes: ownKeyHashes,
        review: await inspectTransactionReview(transaction, reviewArgs),
      });
      continue;
    }
    const { subTransaction } = decoded;
    const id = subTransaction.getId();
    const level = { id, ...subTransaction.toCore() };
    const { ownKeyHashes } = await inspectLevelWitnesses(
      level,
      await toBatchWitnessContext([level], reviewArgs),
    );
    planned.push({
      kind: 'subTransaction',
      index,
      id,
      cbor: HexBlob(cbor),
      keyHashes: ownKeyHashes,
      ...(await reviewSubTransaction(subTransaction, reviewArgs)),
    });
  }
  const subTransactionCount = planned.filter(
    ({ kind }) => kind === 'subTransaction',
  ).length;
  return {
    isRefused: false,
    format: format === 'full' ? 'full' : 'witnessSet',
    entries: planned,
    shouldExplainIndependentInclusion: subTransactionCount > 1,
    hasSubTransactionsBeforeDijkstra:
      !isDijkstraEra && (subTransactionCount > 0 || hasBatchEntry),
  };
};
