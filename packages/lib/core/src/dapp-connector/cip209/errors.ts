/**
 * The errors CIP-209 answers with. `balanceAndSignTx`, `signSubTxs` and the
 * amended `signTx` reject with a CIP-30 `APIError` for access and input
 * problems and with a CIP-30 `TxSignError` for signing problems, extended
 * with codes 3 to 7. On the wire both are `{ code, info }`, and `info` is a
 * human-readable explanation. A refusal carries the same facts as data too, so
 * a review surface can show them without parsing `info`.
 */
import type { Cardano, Crypto } from '@lace-lib/vendor';

/** The CIP-30 `APIError` codes the CIP-209 rules answer with. */
export const Cip209ApiErrorCode = {
  /** The input does not conform to the specification or is otherwise invalid. */
  InvalidRequest: -1,
  /** An error occurred while the wallet handled the call. */
  InternalError: -2,
} as const;

/** The `TxSignError` codes CIP-209 adds to the two of CIP-30. */
export const Cip209TxSignErrorCode = {
  /** The transaction needs balancing but carries foreign vkey witnesses. */
  BodyLocked: 3,
  /** Insufficient funds, minimum UTxO value, size limit or device limitations. */
  CannotBalance: 4,
  /** A script in the batch fails phase-2 evaluation. */
  EvaluationFailed: 5,
  /** A required Plutus-script guard lacks its script or its redeemer. */
  UnsatisfiedGuard: 6,
  /** Subtransactions lack witnesses. */
  SubTxWitnessesMissing: 7,
} as const;

/** The CIP-30 `TxSendError` codes. */
export const Cip209TxSendErrorCode = {
  /** The wallet refuses to send the transaction. */
  Refused: 1,
  /** The network did not accept the transaction. */
  Failure: 2,
} as const;

/** A CIP-30 `TxSendError`, which a failed submission is reported with. */
export interface Cip209TxSendError {
  code: (typeof Cip209TxSendErrorCode)[keyof typeof Cip209TxSendErrorCode];
  info: string;
}

/** The witnesses one subtransaction of a batch still lacks. */
export interface SubTxMissingWitnesses {
  /** The position of the subtransaction in the batch, from zero. */
  index: number;
  /** The id of the subtransaction. */
  id: Cardano.TransactionId;
  /** Keys of the signing account that have not witnessed the subtransaction. */
  ownKeyHashes: Crypto.Ed25519KeyHashHex[];
  /** Keys of other parties that have not witnessed the subtransaction. */
  foreignKeyHashes: Crypto.Ed25519KeyHashHex[];
  /**
   * Scripts the subtransaction needs and does not provide, and native
   * scripts its key witnesses do not satisfy.
   */
  scriptHashes: Crypto.Hash28ByteBase16[];
  /**
   * Inputs whose witness cannot be told: they did not resolve, or they sit at
   * an address without a payment credential.
   */
  unresolvedInputs: Cardano.TxIn[];
}

/** An `APIError` refusal. */
export interface Cip209ApiErrorRefusal {
  type: 'APIError';
  code: (typeof Cip209ApiErrorCode)[keyof typeof Cip209ApiErrorCode];
  info: string;
}

/** A `TxSignError.BodyLocked` refusal. */
export interface BodyLockedRefusal {
  type: 'TxSignError';
  code: typeof Cip209TxSignErrorCode.BodyLocked;
  info: string;
  /** The foreign keys that witnessed the body. */
  foreignKeyHashes: Crypto.Ed25519KeyHashHex[];
}

/** A `TxSignError.CannotBalance` refusal. */
export interface CannotBalanceRefusal {
  type: 'TxSignError';
  code: typeof Cip209TxSignErrorCode.CannotBalance;
  info: string;
  /** Why balancing failed, as the balancer names it, when it does. */
  reason?: string;
}

/** A `TxSignError.EvaluationFailed` refusal. */
export interface EvaluationFailedRefusal {
  type: 'TxSignError';
  code: typeof Cip209TxSignErrorCode.EvaluationFailed;
  info: string;
}

/** A `TxSignError.UnsatisfiedGuard` refusal. */
export interface UnsatisfiedGuardRefusal {
  type: 'TxSignError';
  code: typeof Cip209TxSignErrorCode.UnsatisfiedGuard;
  info: string;
  /** The credential of the guard, which `info` names. */
  credential: Cardano.Credential;
}

/** A `TxSignError.SubTxWitnessesMissing` refusal. */
export interface SubTxWitnessesMissingRefusal {
  type: 'TxSignError';
  code: typeof Cip209TxSignErrorCode.SubTxWitnessesMissing;
  info: string;
  /**
   * Every subtransaction that lacks witnesses, in batch order, each with all
   * it lacks. `info` names the same.
   */
  missingWitnesses: SubTxMissingWitnesses[];
}

/** Why the wallet rejects a CIP-209 call without asking the user. */
export type Cip209Refusal =
  | BodyLockedRefusal
  | CannotBalanceRefusal
  | Cip209ApiErrorRefusal
  | EvaluationFailedRefusal
  | SubTxWitnessesMissingRefusal
  | UnsatisfiedGuardRefusal;

/**
 * Builds an `APIError.InvalidRequest` refusal.
 *
 * @param info - What is wrong with the request.
 * @returns The refusal.
 */
export const invalidRequestRefusal = (info: string): Cip209ApiErrorRefusal => ({
  type: 'APIError',
  code: Cip209ApiErrorCode.InvalidRequest,
  info,
});

/**
 * Builds an `APIError.InternalError` refusal.
 *
 * @param info - What failed.
 * @returns The refusal.
 */
export const internalErrorRefusal = (info: string): Cip209ApiErrorRefusal => ({
  type: 'APIError',
  code: Cip209ApiErrorCode.InternalError,
  info,
});

/** Names what one subtransaction lacks, with its index and id. */
const describeMissingWitnesses = ({
  index,
  id,
  ownKeyHashes,
  foreignKeyHashes,
  scriptHashes,
  unresolvedInputs,
}: SubTxMissingWitnesses): string => {
  const parts = [
    ...[...ownKeyHashes, ...foreignKeyHashes].map(keyHash => `key ${keyHash}`),
    ...scriptHashes.map(scriptHash => `script ${scriptHash}`),
    ...unresolvedInputs.map(
      ({ txId, index: outputIndex }) => `input ${txId}#${outputIndex}`,
    ),
  ];
  return `subtransaction ${index} (${id}): ${parts.join(', ')}`;
};

/**
 * Builds the `TxSignError.SubTxWitnessesMissing` refusal that reports every
 * missing witness, per subtransaction with its index and id, in one error.
 *
 * @param missingWitnesses - The subtransactions that lack witnesses, in batch
 *   order. Must not be empty.
 * @returns The refusal.
 */
export const subTxWitnessesMissingRefusal = (
  missingWitnesses: SubTxMissingWitnesses[],
): SubTxWitnessesMissingRefusal => ({
  type: 'TxSignError',
  code: Cip209TxSignErrorCode.SubTxWitnessesMissing,
  info: `Subtransactions lack witnesses: ${missingWitnesses
    .map(describeMissingWitnesses)
    .join('; ')}`,
  missingWitnesses,
});
