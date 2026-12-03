import {
  createBatchInputResolver,
  toMergedBatchView,
} from './dijkstraBatchUtil';

import type { InputResolver } from '../Cardano/Address';
import type { Tx } from '../Cardano/types';

/**
 * Gets the transaction to inspect and the resolver to resolve its inputs with. A Dijkstra batch is
 * inspected as one flat transaction, whose inputs resolve against the batch's own outputs before
 * the given resolver. Any other transaction is inspected as it is, with the given resolver.
 *
 * The ledger rejects a batch whose level spends an output of the same batch, so the batch lookup
 * only ever answers for an invalid batch under review, never for confirmed activity.
 *
 * @param tx The transaction to inspect.
 * @param inputResolver Resolves the inputs produced outside the batch.
 * @returns The view to inspect and the resolver for its inputs.
 */
export const getBatchContext = <T extends Tx>(
  tx: T,
  inputResolver: InputResolver,
): { resolver: InputResolver; view: T } => ({
  resolver: tx.body.subTransactions?.length
    ? createBatchInputResolver(tx, inputResolver)
    : inputResolver,
  view: toMergedBatchView(tx),
});
