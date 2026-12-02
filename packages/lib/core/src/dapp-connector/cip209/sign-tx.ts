/**
 * The rule CIP-209 adds to CIP-30 `signTx` once a dApp has enabled the
 * extension. `signTx` signs the top-level transaction only, and the
 * top-level body covers the witness sets of its subtransactions, so a
 * witness added to a subtransaction afterwards would invalidate what
 * `signTx` returned.
 */
import { subTxWitnessesMissingRefusal } from './errors';
import {
  inspectLevelWitnesses,
  isFullyWitnessed,
  toBatchLevels,
  toBatchWitnessContext,
} from './witnesses';

import type {
  SubTxMissingWitnesses,
  SubTxWitnessesMissingRefusal,
} from './errors';
import type {
  BatchLevel,
  BatchWitnessContext,
  WitnessContext,
} from './witnesses';
import type { Serialization } from '@lace-lib/vendor';

/**
 * Tells whether `signTx` must reject a transaction because a subtransaction
 * is not fully witnessed.
 *
 * It rejects when a subtransaction still needs a witness of the signing
 * account, which the dApp obtains with `signSubTxs` first. It also rejects
 * when a subtransaction lacks anything else: the witness of another party, a
 * script the batch does not provide, or an input whose witness cannot be
 * told. A script counts as provided wherever in the batch it is attached,
 * the top level included. The top-level signature would not survive that
 * witness being added either, so the wallet refuses instead of returning a
 * signature that cannot be used.
 *
 * @param transaction - The transaction `signTx` was called with.
 * @param context - The keys of the signing account and the input resolver.
 * @returns The `TxSignError.SubTxWitnessesMissing` refusal, which reports
 *   every subtransaction that lacks a witness with all it lacks, or
 *   `undefined` when every subtransaction is fully witnessed.
 */
export const findSignTxRefusal = async (
  transaction: Serialization.Transaction,
  context: WitnessContext,
): Promise<SubTxWitnessesMissingRefusal | undefined> => {
  const { topLevel, subTransactions } = toBatchLevels(transaction);
  return findSubTransactionsRefusal(
    subTransactions,
    await toBatchWitnessContext([topLevel, ...subTransactions], context),
  );
};

/**
 * The rule of {@link findSignTxRefusal}, for a transaction whose levels and
 * shared scripts are already gathered.
 *
 * @param subTransactions - The subtransactions of the transaction.
 * @param batch - What the levels of the transaction share.
 * @returns The refusal, or `undefined` when every subtransaction is fully
 *   witnessed.
 */
export const findSubTransactionsRefusal = async (
  subTransactions: readonly BatchLevel[],
  batch: BatchWitnessContext,
): Promise<SubTxWitnessesMissingRefusal | undefined> => {
  const missingWitnesses: SubTxMissingWitnesses[] = [];
  for (const [index, subTransaction] of subTransactions.entries()) {
    const witnesses = await inspectLevelWitnesses(subTransaction, batch);
    if (!isFullyWitnessed(witnesses)) {
      missingWitnesses.push({ index, id: subTransaction.id, ...witnesses });
    }
  }
  return missingWitnesses.length > 0
    ? subTxWitnessesMissingRefusal(missingWitnesses)
    : undefined;
};
