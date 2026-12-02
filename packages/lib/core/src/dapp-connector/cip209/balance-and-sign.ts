/**
 * The rules of CIP-209 `balanceAndSignTx`: which of the accepted input forms
 * a request has, what the wallet does with it, what approving it means, and
 * the result the call resolves with.
 *
 * Balancing itself is injected. The balancer preserves what the dApp
 * supplied, never modifies a subtransaction, copies the required top-level
 * guards into the guards of the top level, refuses a body locked by foreign
 * witnesses, and evaluates the scripts of the whole batch before anything is
 * signed. This module maps its failures to the CIP errors and decides the
 * rest from the balanced transaction.
 */
import { HexBlob, Serialization } from '@lace-lib/vendor';

import { hasBodyKey } from './body-keys';
import { hasBytesAfterFirstItem, isHexBytes } from './cbor-item';
import {
  Cip209TxSignErrorCode,
  internalErrorRefusal,
  invalidRequestRefusal,
  subTxWitnessesMissingRefusal,
} from './errors';
import { MAX_CIP209_REQUEST_HEX_LENGTH } from './limits';
import {
  foreignWitnessKeyHashes,
  inspectLevelWitnesses,
  isCompletableByWallet,
  isFullyWitnessed,
  toBatchLevels,
  toBatchWitnessContext,
} from './witnesses';

import type {
  Cip209ApiErrorRefusal,
  Cip209Refusal,
  Cip209TxSendError,
  SubTxMissingWitnesses,
} from './errors';
import type { WitnessContext } from './witnesses';
import type { Cardano, Crypto } from '@lace-lib/vendor';

/** The key of the fee in a transaction body, which a subtransaction body never carries. */
const FEE_BODY_KEY = 2n;

/** The key of the subtransactions in a top-level transaction body. */
const SUB_TRANSACTIONS_BODY_KEY = 23n;

/** What a balancer returns for a supplied transaction. */
export interface BalancedTransaction {
  /**
   * The balanced top-level transaction. When `isBodyChanged` is false it is
   * the supplied transaction, byte for byte.
   */
  transaction: Serialization.Transaction;
  /** The form the supplied CBOR had. */
  form: 'subTransaction' | 'subTransactions' | 'transaction';
  /**
   * Whether balancing wrote a new top-level body. False only for a supplied
   * top-level transaction that was already balanced.
   */
  isBodyChanged: boolean;
}

/**
 * Balances a supplied transaction, as `balanceSuppliedTransaction` of the
 * transaction builder does once bound to the wallet's UTxOs, change address,
 * protocol parameters, coin selector, cost models and script evaluator. Its
 * typed errors are told apart by name, so the rules hold wherever the
 * builder is loaded from.
 */
export type BalanceTransaction = (cbor: string) => Promise<BalancedTransaction>;

/** A row of the accepted input forms table of CIP-209. */
export type BalanceAndSignInputForm =
  | 'balancedTransaction'
  | 'completeTransaction'
  | 'incompleteTransaction'
  | 'subTransaction'
  | 'subTransactions';

/**
 * What approving a `balanceAndSignTx` request means:
 * - `signs-and-submits`: the wallet signs and the transaction is then
 *   complete, so the wallet submits it.
 * - `awaits-signatures`: the wallet signs what it can and returns the
 *   transaction unsubmitted, for the other parties to sign.
 * - `submits-only`: the transaction is already complete, signing is skipped
 *   and the user confirms the submission.
 */
export type BalanceAndSignOutcome =
  | 'awaits-signatures'
  | 'signs-and-submits'
  | 'submits-only';

/** The witnesses the wallet adds to one subtransaction. */
export interface SubTransactionSigning {
  /** The position of the subtransaction in the batch, from zero. */
  index: number;
  id: Cardano.TransactionId;
  /** The keys of the signing account that witness it. */
  keyHashes: Crypto.Ed25519KeyHashHex[];
}

/** What the wallet does with a `balanceAndSignTx` request it accepts. */
export interface AcceptedBalanceAndSignPlan {
  isRefused: false;
  /** The accepted input form the request has. */
  form: BalanceAndSignInputForm;
  outcome: BalanceAndSignOutcome;
  /** Whether the wallet wrote a new top-level body around what was supplied. */
  hasWalletBalanced: boolean;
  /** The transaction the user reviews and the wallet signs. */
  cbor: Serialization.TxCBOR;
  /**
   * The subtransactions the wallet adds its witnesses to. They are signed
   * first: the top-level body covers the witness sets of its
   * subtransactions, so its id is final only once they are.
   *
   * When this list is not empty the top-level body changes, so every vkey
   * witness the top level already carries is stale. Each must be removed
   * before the top level is signed, not only signed again: a key that is no
   * longer required would otherwise leave an invalid witness behind.
   */
  subTransactionSignings: SubTransactionSigning[];
  /**
   * The keys of the signing account that witness the top level. When the
   * wallet signs a subtransaction, a key whose witness the top level already
   * carried is listed again only when the top level still requires it.
   */
  topLevelKeyHashes: Crypto.Ed25519KeyHashHex[];
  /** The keys of other parties the top level still waits for. */
  awaitedKeyHashes: Crypto.Ed25519KeyHashHex[];
  /**
   * The scripts the top level requires that the batch does not provide or
   * that are not yet satisfied.
   */
  awaitedScriptHashes: Crypto.Hash28ByteBase16[];
}

/** The outcome of planning a `balanceAndSignTx` request. */
export type BalanceAndSignPlan =
  | AcceptedBalanceAndSignPlan
  | { isRefused: true; refusal: Cip209Refusal };

/** What planning a `balanceAndSignTx` request needs. */
export interface PlanBalanceAndSignParams extends WitnessContext {
  /** The CBOR the dApp passed, as a hex string. */
  cbor: string;
  balance: BalanceTransaction;
  /**
   * Whether the Dijkstra era is active on the network of the request.
   * Subtransactions are valid only from that era on.
   */
  isDijkstraEra: boolean;
}

/** The plan of a request the wallet rejects. */
const refuse = (refusal: Cip209Refusal): BalanceAndSignPlan => ({
  isRefused: true,
  refusal,
});

/** Whether a thrown value is an error of the given name. */
const isNamed = (
  error: unknown,
  name: string,
): error is Error & Record<string, unknown> =>
  error instanceof Error && error.name === name;

/**
 * Maps what a balancer threw to the error the call rejects with:
 *
 * - `BodyLockedError` to `TxSignError.BodyLocked`.
 * - `CannotBalanceError` to `TxSignError.CannotBalance`.
 * - `EvaluationFailedError` to `TxSignError.EvaluationFailed`.
 * - `UnsatisfiedGuardError` to `TxSignError.UnsatisfiedGuard`, naming the
 *   credential.
 * - `InvalidSuppliedTransactionError` to `APIError.InvalidRequest`: the CBOR
 *   has none of the accepted forms, or two levels spend the same UTxO.
 * - `UnresolvedInputError` to `APIError.InvalidRequest`: every input of a
 *   batch must exist before the batch is applied, so an input that resolves
 *   to no UTxO, such as one that spends an output of another level, makes
 *   the request invalid.
 * - `MissingCostModelError` and anything else to `APIError.InternalError`:
 *   the fault is the wallet's, not the request's.
 *
 * @param error - What the balancer threw.
 * @returns The refusal.
 */
export const toBalancingRefusal = (error: unknown): Cip209Refusal => {
  if (isNamed(error, 'BodyLockedError')) {
    return {
      type: 'TxSignError',
      code: Cip209TxSignErrorCode.BodyLocked,
      info: error.message,
      foreignKeyHashes: Array.isArray(error.foreignKeyHashes)
        ? (error.foreignKeyHashes as Crypto.Ed25519KeyHashHex[])
        : [],
    };
  }
  if (isNamed(error, 'CannotBalanceError')) {
    return {
      type: 'TxSignError',
      code: Cip209TxSignErrorCode.CannotBalance,
      info: error.message,
      ...(typeof error.reason === 'string' && { reason: error.reason }),
    };
  }
  if (isNamed(error, 'EvaluationFailedError')) {
    return {
      type: 'TxSignError',
      code: Cip209TxSignErrorCode.EvaluationFailed,
      info: error.message,
    };
  }
  if (isNamed(error, 'UnsatisfiedGuardError')) {
    return {
      type: 'TxSignError',
      code: Cip209TxSignErrorCode.UnsatisfiedGuard,
      info: error.message,
      credential: error.credential as Cardano.Credential,
    };
  }
  if (
    isNamed(error, 'InvalidSuppliedTransactionError') ||
    isNamed(error, 'UnresolvedInputError')
  ) {
    return invalidRequestRefusal(error.message);
  }
  return internalErrorRefusal(
    error instanceof Error ? error.message : String(error),
  );
};

/**
 * Names the row of the accepted input forms table a request falls in.
 *
 * A supplied top-level transaction counts as balanced when the balancer
 * returned it as supplied. One that only lacks a required top-level guard
 * among its guards is therefore incomplete: the wallet writes its body again.
 *
 * @param balanced - What the balancer returned for the request.
 * @param isFullyWitnessed - Whether every level already carries every
 *   witness it needs.
 * @returns The accepted input form.
 */
export const classifyBalanceAndSignInput = (
  { form, isBodyChanged }: Pick<BalancedTransaction, 'form' | 'isBodyChanged'>,
  isFullyWitnessed: boolean,
): BalanceAndSignInputForm => {
  if (form !== 'transaction') return form;
  if (isBodyChanged) return 'incompleteTransaction';
  return isFullyWitnessed ? 'completeTransaction' : 'balancedTransaction';
};

/**
 * Whether supplied CBOR is one of the subtransaction forms, or a top-level
 * transaction that carries subtransactions. CBOR that cannot be read is left
 * for the balancer to refuse.
 *
 * @param cbor - The CBOR the dApp passed.
 * @returns True when the request holds a subtransaction.
 */
const carriesSubTransactions = (cbor: string): boolean => {
  try {
    const reader = new Serialization.CborReader(HexBlob(cbor));
    if (reader.peekState() === Serialization.CborReaderState.Tag) return true;
    reader.readStartArray();
    const first = reader.peekState();
    if (first === Serialization.CborReaderState.StartArray) return true;
    if (first !== Serialization.CborReaderState.StartMap) return false;
    const body = HexBlob.fromBytes(reader.readEncodedValue());
    return (
      !hasBodyKey(body, FEE_BODY_KEY) ||
      hasBodyKey(body, SUB_TRANSACTIONS_BODY_KEY)
    );
  } catch {
    return false;
  }
};

/** The refusal of a request that holds a subtransaction before the Dijkstra era. */
const subTransactionsBeforeDijkstraRefusal = (): BalanceAndSignPlan =>
  refuse(
    invalidRequestRefusal(
      'Subtransactions are valid only once the Dijkstra era is active',
    ),
  );

/**
 * Tells why a `balanceAndSignTx` request is refused for its shape alone,
 * before it is decoded. It reads nothing but the request, so a connector can
 * ask before it stores, resolves or balances anything, and
 * `planBalanceAndSign` asks again.
 *
 * A request is refused when:
 * - It holds more than `MAX_CIP209_REQUEST_HEX_LENGTH` hex characters.
 * - It is not a non-empty, even-length hex string. Hex digits of either case
 *   are accepted.
 * - Bytes follow its CBOR item, since they would be no part of what is
 *   balanced and signed.
 *
 * @param cbor - The CBOR the dApp passed, as a hex string.
 * @returns The `APIError.InvalidRequest` refusal, or `undefined` when the
 *   shape of the request is accepted.
 */
export const findBalanceAndSignRequestRefusal = (
  cbor: string,
): Cip209ApiErrorRefusal | undefined => {
  if (cbor.length > MAX_CIP209_REQUEST_HEX_LENGTH) {
    return invalidRequestRefusal(
      `The request must hold at most ${
        MAX_CIP209_REQUEST_HEX_LENGTH / 2
      } bytes`,
    );
  }
  if (!isHexBytes(cbor)) {
    return invalidRequestRefusal(
      'The request must be a non-empty even-length hex string',
    );
  }
  if (hasBytesAfterFirstItem(cbor)) {
    return invalidRequestRefusal('The request must be exactly one CBOR item');
  }
  return undefined;
};

/**
 * Decides what the wallet does with a `balanceAndSignTx` request, before the
 * user is asked. The request is balanced first, so the plan describes the
 * transaction the user reviews.
 *
 * Refusals, besides the ones of {@link toBalancingRefusal}:
 * - `APIError.InvalidRequest` for a request
 *   `findBalanceAndSignRequestRefusal` refuses: one that is too large, is
 *   not hex, or holds bytes after its CBOR item. It is decided before
 *   anything else reads the request.
 * - `APIError.InvalidRequest` when the Dijkstra era is not active and the
 *   request is a subtransaction, several subtransactions, or a top-level
 *   transaction that carries subtransactions. Before that era the same rules
 *   apply to transactions without subtransactions. It is decided before
 *   anything is balanced.
 * - `TxSignError.SubTxWitnessesMissing` when a subtransaction lacks a
 *   witness the wallet cannot provide: the key of another party, a script it
 *   requires that no level of the batch provides, a native script it
 *   requires that the wallet's keys do not complete, or an input whose
 *   witness cannot be told. Every subtransaction is checked and all of them
 *   are reported in one error.
 * - `TxSignError.SubTxWitnessesMissing` when a subtransaction needs a
 *   witness of the wallet and the top level, returned as supplied, is
 *   already witnessed by another party: adding the witness would change the
 *   top-level body and invalidate that party's witness, as balancing would.
 *   The DRep key of the signing account is no other party where the top
 *   level carries a certificate or a vote of that DRep: the wallet signs
 *   with it again.
 * - `APIError.InvalidRequest` when an input of the top level does not
 *   resolve or sits at an address without a payment credential, since the
 *   wallet cannot tell whether the transaction is complete.
 *
 * The transaction is complete when, once the wallet has signed, the top
 * level lacks no key witness and no script. A script the top level requires
 * that no level of the batch provides leaves it incomplete.
 *
 * @param params - The request, the balancer, whether the Dijkstra era is
 *   active, the keys of the signing account and the input resolver.
 * @returns The plan, or the refusal the call rejects with.
 */
export const planBalanceAndSign = async ({
  cbor,
  balance,
  isDijkstraEra,
  ...context
}: PlanBalanceAndSignParams): Promise<BalanceAndSignPlan> => {
  const requestRefusal = findBalanceAndSignRequestRefusal(cbor);
  if (requestRefusal) return refuse(requestRefusal);
  if (!isDijkstraEra && carriesSubTransactions(cbor)) {
    return subTransactionsBeforeDijkstraRefusal();
  }
  let balanced: BalancedTransaction;
  try {
    balanced = await balance(cbor);
  } catch (error) {
    return refuse(toBalancingRefusal(error));
  }
  const { topLevel, subTransactions } = toBatchLevels(balanced.transaction);
  if (
    !isDijkstraEra &&
    (balanced.form !== 'transaction' || subTransactions.length > 0)
  ) {
    return subTransactionsBeforeDijkstraRefusal();
  }
  const batch = await toBatchWitnessContext(
    [topLevel, ...subTransactions],
    context,
  );

  const subTransactionWitnesses: SubTxMissingWitnesses[] = [];
  for (const [index, subTransaction] of subTransactions.entries()) {
    subTransactionWitnesses.push({
      index,
      id: subTransaction.id,
      ...(await inspectLevelWitnesses(subTransaction, batch)),
    });
  }
  const blocked = subTransactionWitnesses.filter(
    witnesses => !isCompletableByWallet(witnesses),
  );
  if (blocked.length > 0) {
    return refuse(
      subTxWitnessesMissingRefusal(
        blocked.map(witnesses => ({ ...witnesses, ownKeyHashes: [] })),
      ),
    );
  }

  const signedByWallet = subTransactionWitnesses.filter(
    ({ ownKeyHashes }) => ownKeyHashes.length > 0,
  );
  const isTopLevelBodyChanging = signedByWallet.length > 0;
  if (
    isTopLevelBodyChanging &&
    foreignWitnessKeyHashes(topLevel, context).length > 0
  ) {
    return refuse(subTxWitnessesMissingRefusal(signedByWallet));
  }

  const topLevelWitnesses = await inspectLevelWitnesses(topLevel, batch, {
    shouldKeepWitnesses: !isTopLevelBodyChanging,
  });
  if (topLevelWitnesses.unresolvedInputs.length > 0) {
    return refuse(
      invalidRequestRefusal(
        `The wallet cannot tell who must witness these inputs of the top-level transaction: ${topLevelWitnesses.unresolvedInputs
          .map(({ txId, index }) => `${txId}#${index}`)
          .join(', ')}`,
      ),
    );
  }

  const isComplete = isCompletableByWallet(topLevelWitnesses);
  const isSigning =
    isTopLevelBodyChanging || topLevelWitnesses.ownKeyHashes.length > 0;
  const outcome = ((): BalanceAndSignOutcome => {
    if (!isComplete) return 'awaits-signatures';
    return isSigning ? 'signs-and-submits' : 'submits-only';
  })();
  return {
    isRefused: false,
    form: classifyBalanceAndSignInput(balanced, isComplete && !isSigning),
    outcome,
    hasWalletBalanced: balanced.isBodyChanged,
    cbor: balanced.transaction.toCbor(),
    subTransactionSignings: signedByWallet.map(
      ({ index, id, ownKeyHashes }) => ({ index, id, keyHashes: ownKeyHashes }),
    ),
    topLevelKeyHashes: topLevelWitnesses.ownKeyHashes,
    awaitedKeyHashes: topLevelWitnesses.foreignKeyHashes,
    awaitedScriptHashes: topLevelWitnesses.scriptHashes,
  };
};

/**
 * Whether a transaction carries every witness it needs, at every level. The
 * wallet submits only a transaction that is complete, so this is asked of
 * the transaction as signed, not of the plan made before signing.
 *
 * @param cbor - The signed transaction.
 * @param context - The input resolver.
 * @returns True when no level lacks a key witness or a script it requires.
 */
export const isTransactionComplete = async (
  cbor: Serialization.TxCBOR,
  context: Pick<WitnessContext, 'inputResolver'>,
): Promise<boolean> => {
  const { topLevel, subTransactions } = toBatchLevels(
    Serialization.Transaction.fromCbor(cbor),
  );
  const levels = [...subTransactions, topLevel];
  const batch = await toBatchWitnessContext(levels, {
    ...context,
    ownKeyHashes: [],
  });
  for (const level of levels) {
    const witnesses = await inspectLevelWitnesses(level, batch);
    if (!isFullyWitnessed(witnesses)) return false;
  }
  return true;
};

/**
 * What became of the transaction after the user approved:
 * - `submitted`: it was complete and the network accepted it.
 * - `submit-failed`: it was complete and submitting it failed. The signed
 *   transaction is still usable.
 * - `awaiting-signatures`: other parties still need to sign, so it was not
 *   submitted.
 *
 * The wallet submits whenever the transaction is complete, so a complete
 * transaction is never returned without a submission attempt.
 */
export type BalanceSignSubmission =
  | { status: 'awaiting-signatures' }
  | { status: 'submit-failed'; error: Cip209TxSendError }
  | { status: 'submitted' };

/** The `BalanceSignResult` of CIP-209, which `balanceAndSignTx` resolves with. */
export interface BalanceSignResult {
  /** The full transaction as returned by the wallet. */
  cbor: Serialization.TxCBOR;
  /** The id of the top-level transaction. */
  txHash: Cardano.TransactionId;
  /** Whether all required witnesses and guards are present. */
  complete: boolean;
  submitted: boolean;
  /** Set only when the transaction is complete and submitting it failed. */
  submitError?: Cip209TxSendError;
}

/**
 * Builds the result `balanceAndSignTx` resolves with.
 *
 * @param cbor - The transaction with every witness the wallet added.
 * @param submission - What became of it.
 * @returns The result, with the id of the top-level transaction as its hash.
 */
export const buildBalanceSignResult = (
  cbor: Serialization.TxCBOR,
  submission: BalanceSignSubmission,
): BalanceSignResult => ({
  cbor,
  txHash: Serialization.Transaction.fromCbor(cbor).getId(),
  complete: submission.status !== 'awaiting-signatures',
  submitted: submission.status === 'submitted',
  ...(submission.status === 'submit-failed' && {
    submitError: submission.error,
  }),
});
