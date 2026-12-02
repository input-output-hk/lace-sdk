import { throwError } from 'rxjs';

import type {
  CardanoSignSubTransactionsRequest,
  CardanoSubTransactionWitnesses,
  CardanoTransactionSigner,
} from './types';
import type { Observable } from 'rxjs';

/**
 * Thrown when the account's signer cannot sign subtransactions, as a signer
 * that delegates to a device, the remote signer page or the host ceremony
 * cannot: none of them shows or signs a subtransaction body. A distinct type,
 * so a caller can answer the request with the matching refusal without
 * matching on the message.
 */
export class SubTransactionSigningNotSupportedError extends Error {
  public constructor() {
    super('This wallet cannot sign subtransactions');
    this.name = 'SubTransactionSigningNotSupportedError';
  }
}

/**
 * Witnesses subtransactions with an account's transaction signer: the VKey
 * witnesses the wallet adds to each subtransaction, keyed by subtransaction
 * id. Nothing is balanced, wrapped or submitted, and no subtransaction body
 * changes.
 *
 * Fails with {@link SubTransactionSigningNotSupportedError} when the signer
 * cannot sign subtransactions, which is every signer that delegates to a
 * device, the remote signer page or the host ceremony.
 */
export const signCardanoSubTransactions = (
  signer: CardanoTransactionSigner,
  request: CardanoSignSubTransactionsRequest,
): Observable<CardanoSubTransactionWitnesses> =>
  signer.signSubTransactions
    ? signer.signSubTransactions(request)
    : throwError(() => new SubTransactionSigningNotSupportedError());
