import { AuthenticationCancelledError } from '@lace-contract/signer';
import { Serialization } from '@lace-lib/cardano-core';
import { HexBlob } from '@lace-lib/cardano-util';
import { HexBytes } from '@lace-lib/util';
import { defer, from, switchMap, throwError } from 'rxjs';

import { applyVkeyWitnesses } from './apply-vkey-witnesses';
import { SubTransactionSigningNotSupportedError } from './sub-transaction-signer';

import type {
  CardanoKeyAgent,
  CardanoSignRequest,
  CardanoSignResult,
  CardanoSignSubTransactionsRequest,
  CardanoSubTransactionWitnesses,
  CardanoTransactionSigner,
} from './types';
import type { SignerAuth } from '@lace-contract/signer';
import type { Cardano } from '@lace-lib/cardano-core';
import type { GroupedAddress } from '@lace-lib/cardano-key-management';
import type { Observable } from 'rxjs';

/**
 * Runs `use` with the {@link CardanoKeyAgent} for one sign call, returning
 * `use`'s result.
 *
 * The agent is provided to a callback (rather than emitted) so the signing
 * operation runs *inside* the provider's window: implementations that unlock
 * the agent under an auth-secret access can keep the secret alive until `use`
 * completes, instead of having it zeroed the instant the agent is emitted.
 */
export type WithCardanoKeyAgent$ = <T>(
  use: (keyAgent: CardanoKeyAgent) => Observable<T>,
) => Observable<T>;

export interface CardanoInMemoryTransactionSignerProps {
  withKeyAgent$: WithCardanoKeyAgent$;
  knownAddresses: GroupedAddress[];
  utxo: Cardano.Utxo[];
  auth: SignerAuth;
}

/**
 * Signs Cardano transactions and subtransactions with an in-memory key agent
 * provided per call by the caller-supplied {@link WithCardanoKeyAgent$}.
 */
export class CardanoInMemoryTransactionSigner
  implements CardanoTransactionSigner
{
  readonly #props: CardanoInMemoryTransactionSignerProps;

  public constructor(props: CardanoInMemoryTransactionSignerProps) {
    this.#props = props;
  }

  public sign(request: CardanoSignRequest): Observable<CardanoSignResult> {
    return this.#withAuthenticatedKeyAgent$(async keyAgent =>
      this.#signTransaction(keyAgent, request.serializedTx),
    );
  }

  /**
   * Witnesses each subtransaction with the own keys its body and native
   * scripts need. Every entry is decoded before the user is asked to
   * authenticate, so a request with a malformed entry neither prompts nor
   * unlocks the key, and signs nothing. A subtransaction body carries no fee
   * and no collateral, and the decoder refuses one that does, so an ordinary
   * transaction is never signed through this path.
   */
  public signSubTransactions({
    serializedSubTransactions,
  }: CardanoSignSubTransactionsRequest): Observable<CardanoSubTransactionWitnesses> {
    return defer(() => {
      const subTransactions = serializedSubTransactions.map(serialized =>
        Serialization.SubTransaction.fromCbor(HexBlob(serialized)),
      );
      return this.#withAuthenticatedKeyAgent$(async keyAgent =>
        this.#signSubTransactions(keyAgent, subTransactions),
      );
    });
  }

  /** The witnesses of each decoded subtransaction, keyed by its id. */
  async #signSubTransactions(
    keyAgent: CardanoKeyAgent,
    subTransactions: readonly Serialization.SubTransaction[],
  ): Promise<CardanoSubTransactionWitnesses> {
    if (!keyAgent.signSubTransaction)
      throw new SubTransactionSigningNotSupportedError();
    const witnesses = new Map<Cardano.TransactionId, Cardano.Signatures>();
    for (const subTransaction of subTransactions) {
      witnesses.set(
        subTransaction.getId(),
        await keyAgent.signSubTransaction(subTransaction, {
          knownAddresses: this.#props.knownAddresses,
          utxo: this.#props.utxo,
        }),
      );
    }
    return witnesses;
  }

  /**
   * Authenticates the user once, then runs `use` with the key agent inside
   * the provider's window. Fails with {@link AuthenticationCancelledError}
   * when the user does not confirm.
   */
  #withAuthenticatedKeyAgent$<T>(
    use: (keyAgent: CardanoKeyAgent) => Promise<T>,
  ): Observable<T> {
    return this.#props.auth.authenticate().pipe(
      switchMap(confirmed => {
        if (!confirmed) {
          return throwError(() => new AuthenticationCancelledError());
        }
        return this.#props.withKeyAgent$(keyAgent => from(use(keyAgent)));
      }),
    );
  }

  async #signTransaction(
    keyAgent: CardanoKeyAgent,
    serializedTx: HexBytes,
  ): Promise<CardanoSignResult> {
    const tx = Serialization.Transaction.fromCbor(
      Serialization.TxCBOR(serializedTx),
    );

    const signatures = await keyAgent.signTransaction(tx.body(), {
      knownAddresses: this.#props.knownAddresses,
      utxo: this.#props.utxo,
      scripts: tx.toCore().witness.scripts,
    });

    const witnessSet = tx.witnessSet();
    applyVkeyWitnesses(witnessSet, signatures);

    const signedTx = new Serialization.Transaction(
      tx.body(),
      witnessSet,
      tx.auxiliaryData(),
    );

    return {
      serializedTx: HexBytes(signedTx.toCbor()),
      signatureCount: signatures.size,
    };
  }
}
