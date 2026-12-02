import {
  Cardano,
  Crypto,
  HexBlob,
  Serialization,
  batchLeavingOutputs,
  toMergedBatchView,
  unrenderedDijkstraFields,
} from '@lace-lib/vendor';

import type { DijkstraReviewField } from '@lace-lib/vendor';

const { CborReaderState: State } = Serialization;

/** The fields the body of a top-level transaction must carry. */
const TRANSACTION_BODY_KEYS = [0n, 1n, 2n] as const;

/** The fields the body of a subtransaction must carry. */
const SUB_TRANSACTION_BODY_KEYS = [0n, 1n] as const;

const keyIdentity = (reader: Serialization.CborReader, depth = 0): string => {
  if (depth > 64) throw new Error('Transaction nesting is too deep');
  // Scalar CBOR states are consumed by the default branch.
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check
  switch (reader.peekState()) {
    case State.UnsignedInteger:
    case State.NegativeInteger:
      return `int:${reader.readInt()}`;
    case State.ByteString:
    case State.StartIndefiniteLengthByteString:
      return `bytes:${HexBlob.fromBytes(reader.readByteString())}`;
    case State.TextString:
    case State.StartIndefiniteLengthTextString:
      return `text:${reader.readTextString()}`;
    case State.StartArray: {
      reader.readStartArray();
      const values: string[] = [];
      while (reader.peekState() !== State.EndArray)
        values.push(keyIdentity(reader, depth + 1));
      reader.readEndArray();
      return JSON.stringify(values);
    }
    default:
      return `encoded:${HexBlob.fromBytes(reader.readEncodedValue())}`;
  }
};

const readSafeInteger = (reader: Serialization.CborReader): bigint => {
  const value = reader.readInt();
  if (
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < BigInt(Number.MIN_SAFE_INTEGER)
  )
    throw new Error('Transaction value cannot be represented exactly');
  return value;
};

const checkMaps = (
  reader: Serialization.CborReader,
  depth = 0,
  safeNumbers = false,
): void => {
  if (depth > 64) throw new Error('Transaction nesting is too deep');
  // Scalar CBOR states are consumed by the default branch.
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check
  switch (reader.peekState()) {
    case State.StartMap: {
      reader.readStartMap();
      const keys = new Set<string>();
      while (reader.peekState() !== State.EndMap) {
        const key = keyIdentity(reader);
        if (keys.has(key)) throw new Error('Duplicate transaction field');
        keys.add(key);
        checkMaps(reader, depth + 1, safeNumbers);
      }
      reader.readEndMap();
      return;
    }
    case State.StartArray:
      reader.readStartArray();
      while (reader.peekState() !== State.EndArray)
        checkMaps(reader, depth + 1, safeNumbers);
      reader.readEndArray();
      return;
    case State.Tag:
      reader.readTag();
      checkMaps(reader, depth + 1, safeNumbers);
      return;
    case State.UnsignedInteger:
    case State.NegativeInteger:
      if (safeNumbers) readSafeInteger(reader);
      else reader.readInt();
      return;
    default:
      reader.skipValue();
  }
};

const embeddedReader = (
  reader: Serialization.CborReader,
): Serialization.CborReader => {
  if (Number(reader.readTag()) !== 24)
    throw new Error('Unsupported embedded CBOR tag');
  return new Serialization.CborReader(
    HexBlob.fromBytes(reader.readByteString()),
  );
};

const requireFinished = (reader: Serialization.CborReader): void => {
  if (reader.peekState() !== State.Finished)
    throw new Error('Trailing transaction data');
};

const checkDatum = (reader: Serialization.CborReader): void => {
  reader.readStartArray();
  const kind = reader.readInt();
  if (kind === 1n) {
    const datum = embeddedReader(reader);
    // Plutus maps may repeat keys. Preserve their CBOR, without imposing map semantics.
    datum.skipValue();
    requireFinished(datum);
  } else if (kind === 0n) reader.readByteString();
  else throw new Error('Unsupported datum kind');
  reader.readEndArray();
};

const checkReferenceScript = (reader: Serialization.CborReader): void => {
  const script = embeddedReader(reader);
  script.readStartArray();
  readSafeInteger(script);
  checkMaps(script, 0, true);
  script.readEndArray();
  requireFinished(script);
};

const checkOutput = (reader: Serialization.CborReader): void => {
  if (reader.peekState() === State.StartArray) {
    const length = reader.readStartArray();
    if (length !== null && length !== 2 && length !== 3)
      throw new Error('Unsupported output tuple');
    // The SDK handles an indefinite two-field output, but drops a third datum field.
    for (let index = 0; index < (length ?? 2); index++) checkMaps(reader);
    reader.readEndArray();
    return;
  }
  reader.readStartMap();
  const keys = new Set<bigint>();
  while (reader.peekState() !== State.EndMap) {
    const key = reader.readInt();
    if (keys.has(key)) throw new Error('Duplicate output field');
    keys.add(key);
    if (key === 2n) checkDatum(reader);
    else if (key === 3n) checkReferenceScript(reader);
    else checkMaps(reader);
  }
  reader.readEndMap();
};

/** Protocol parameters are converted to JS numbers by the SDK, unlike coin quantities. */
const checkProtocolParameters = (reader: Serialization.CborReader): void => {
  reader.readStartMap();
  const keys = new Set<bigint>();
  while (reader.peekState() !== State.EndMap) {
    const key = reader.readInt();
    if (key < 0n || key === 15n || key > 37n || keys.has(key))
      throw new Error('Unsupported protocol parameter');
    keys.add(key);
    checkMaps(reader, 0, true);
  }
  reader.readEndMap();
};

const readSet = (reader: Serialization.CborReader): void => {
  if (reader.peekState() === State.Tag && Number(reader.readTag()) !== 258)
    throw new Error('Unsupported set tag');
  reader.readStartArray();
};

const checkProposals = (reader: Serialization.CborReader): void => {
  readSet(reader);
  while (reader.peekState() !== State.EndArray) {
    reader.readStartArray();
    reader.readInt();
    reader.readByteString();
    reader.readStartArray();
    const kind = reader.readInt();
    if (kind === 0n) {
      checkMaps(reader);
      checkProtocolParameters(reader);
      checkMaps(reader);
    } else {
      // Committee epochs and quorum fractions become JS numbers in the SDK.
      while (reader.peekState() !== State.EndArray)
        checkMaps(reader, 0, kind === 4n);
    }
    reader.readEndArray();
    checkMaps(reader);
    reader.readEndArray();
  }
  reader.readEndArray();
};

const checkProtocolUpdate = (reader: Serialization.CborReader): void => {
  reader.readStartArray();
  reader.readStartMap();
  while (reader.peekState() !== State.EndMap) {
    reader.readByteString();
    checkProtocolParameters(reader);
  }
  reader.readEndMap();
  readSafeInteger(reader);
  reader.readEndArray();
};

/**
 * Checks the guards a level demands of the top-level transaction. The data a
 * guard is supplied with is Plutus data, whose maps may repeat keys, so only
 * the credentials are checked for duplicates.
 */
const checkRequiredTopLevelGuards = (
  reader: Serialization.CborReader,
): void => {
  reader.readStartMap();
  const credentials = new Set<string>();
  while (reader.peekState() !== State.EndMap) {
    const credential = keyIdentity(reader);
    if (credentials.has(credential))
      throw new Error('Duplicate required top-level guard');
    credentials.add(credential);
    reader.skipValue();
  }
  reader.readEndMap();
};

const checkBodyField = (
  reader: Serialization.CborReader,
  key: bigint,
): void => {
  switch (key) {
    case 1n:
      reader.readStartArray();
      while (reader.peekState() !== State.EndArray) checkOutput(reader);
      reader.readEndArray();
      return;
    case 16n:
      checkOutput(reader);
      return;
    case 3n:
    case 8n:
      readSafeInteger(reader);
      return;
    case 20n:
      checkProposals(reader);
      return;
    case 6n:
      checkProtocolUpdate(reader);
      return;
    case 23n:
      checkSubTransactions(reader);
      return;
    case 24n:
      checkRequiredTopLevelGuards(reader);
      return;
    default:
      checkMaps(reader);
  }
};

/**
 * Checks the body of one level. The top-level transaction must carry inputs,
 * outputs and a fee. A subtransaction pays no fee of its own.
 */
const checkBody = (
  reader: Serialization.CborReader,
  requiredKeys: readonly bigint[],
): void => {
  reader.readStartMap();
  const keys = new Set<bigint>();
  while (reader.peekState() !== State.EndMap) {
    const key = reader.readInt();
    if (keys.has(key)) throw new Error('Duplicate transaction field');
    keys.add(key);
    checkBodyField(reader, key);
  }
  reader.readEndMap();
  if (!requiredKeys.every(key => keys.has(key)))
    throw new Error('Missing transaction body field');
};

const checkRedeemers = (reader: Serialization.CborReader): void => {
  const isMap = reader.peekState() === State.StartMap;
  if (isMap) reader.readStartMap();
  else reader.readStartArray();
  const pointers = new Set<string>();
  while (reader.peekState() !== (isMap ? State.EndMap : State.EndArray)) {
    reader.readStartArray();
    const tag = readSafeInteger(reader);
    const index = readSafeInteger(reader);
    const pointer = `${tag}:${index}`;
    if (pointers.has(pointer)) throw new Error('Duplicate redeemer');
    pointers.add(pointer);
    if (isMap) {
      reader.readEndArray();
      reader.readStartArray();
    }
    // Datum integers and maps retain Plutus semantics, including bigint and repeated keys.
    reader.skipValue();
    checkMaps(reader, 0, true);
    reader.readEndArray();
  }
  if (isMap) reader.readEndMap();
  else reader.readEndArray();
};

/** Plutus data maps may repeat keys; only structural witness keys are checked. */
const checkWitnessKeys = (reader: Serialization.CborReader): void => {
  reader.readStartMap();
  const keys = new Set<string>();
  while (reader.peekState() !== State.EndMap) {
    const key = `int:${reader.readInt()}`;
    if (keys.has(key)) throw new Error('Duplicate witness field');
    keys.add(key);
    if (key === 'int:0') {
      readSet(reader);
      const publicKeys = new Set<string>();
      while (reader.peekState() !== State.EndArray) {
        reader.readStartArray();
        const publicKey = HexBlob.fromBytes(reader.readByteString());
        if (publicKeys.has(publicKey))
          throw new Error('Duplicate witness public key');
        publicKeys.add(publicKey);
        reader.readByteString();
        reader.readEndArray();
      }
      reader.readEndArray();
    } else if (key === 'int:1') checkMaps(reader, 0, true);
    else if (key === 'int:5') checkRedeemers(reader);
    else reader.skipValue();
  }
  reader.readEndMap();
};

const checkAuxiliaryData = (reader: Serialization.CborReader): void => {
  // The SDK's auxiliary decoder is not strict about unknown tagged-map fields.
  if (reader.peekState() === State.Tag) {
    if (Number(reader.readTag()) !== 259)
      throw new Error('Unsupported auxiliary data tag');
    reader.readStartMap();
    const keys = new Set<bigint>();
    while (reader.peekState() !== State.EndMap) {
      const key = reader.readInt();
      if (key < 0n || key > 4n || keys.has(key))
        throw new Error('Unsupported auxiliary data field');
      keys.add(key);
      checkMaps(reader, 0, key === 1n);
    }
    reader.readEndMap();
  } else if (reader.peekState() === State.StartArray) {
    reader.readStartArray();
    checkMaps(reader);
    checkMaps(reader, 0, true);
    reader.readEndArray();
  } else checkMaps(reader);
};

export class TransactionReviewError extends Error {
  public readonly code: 'not-valid' | 'unsupported-content';

  public constructor(
    code: 'not-valid' | 'unsupported-content',
    message: string,
  ) {
    super(message);
    this.name = 'TransactionReviewError';
    this.code = code;
  }
}

/**
 * Checks every subtransaction with the rules of the top-level transaction: its
 * body, its witnesses and its auxiliary data. A subtransaction has no script
 * validity flag of its own.
 */
const checkSubTransactions = (reader: Serialization.CborReader): void => {
  readSet(reader);
  while (reader.peekState() !== State.EndArray) {
    const size = reader.readStartArray();
    if (size !== null && size !== 3)
      throw new Error('Unsupported subtransaction envelope');
    checkBody(reader, SUB_TRANSACTION_BODY_KEYS);
    checkWitnessKeys(reader);
    if (reader.peekState() === State.Null) reader.readNull();
    else checkAuxiliaryData(reader);
    reader.readEndArray();
  }
  reader.readEndArray();
};

/**
 * Requires the auxiliary data of a level to be the data its body commits to.
 * The original CBOR is hashed, since valid non-canonical metadata has a
 * different commitment than its re-encoding.
 */
const assertAuxiliaryDataCommitment = (
  auxiliaryData: Serialization.AuxiliaryData | undefined,
  committedHash: string | undefined,
): void => {
  const auxiliaryHash = auxiliaryData
    ? Crypto.blake2b.hash(auxiliaryData.toCbor(), 32)
    : undefined;
  if (committedHash !== auxiliaryHash)
    throw new Error('Auxiliary data does not match the signed commitment');
};

/** The body of a level: the top-level transaction or a subtransaction. */
type LevelBody = Cardano.SubTransactionBody | Cardano.TxBody;

/**
 * Requires the key of an account entry to be a reward account. The decoder
 * keeps any address it is given as the key, and the review would show it as
 * the account.
 *
 * @throws Error when the key is an address of another kind
 */
const assertRewardAccount = (account: string): void => {
  if (Cardano.Address.fromString(account)?.asReward() === undefined)
    throw new Error('Account is not a reward account');
};

/**
 * Requires a coin amount or balance bound to be zero or more. The ledger
 * has no negative coin, and the review would show one as written.
 *
 * @throws Error when the amount is negative
 */
const assertCoin = (coin: bigint | undefined): void => {
  if (coin !== undefined && coin < 0n) throw new Error('Negative coin amount');
};

/**
 * Refuses the account entries of a level the ledger cannot accept: a
 * withdrawal, direct deposit or required balance whose account is not a
 * reward account, or whose amount or bound is negative. The network of each
 * account is checked with the rest of the network binding, before the review.
 *
 * @param body - The body of the level
 * @throws Error when an entry names no reward account or a negative coin
 */
const assertAccountEntries = (body: LevelBody): void => {
  for (const { quantity, stakeAddress } of [
    ...(body.withdrawals ?? []),
    ...(body.directDeposits ?? []),
  ]) {
    assertRewardAccount(stakeAddress);
    assertCoin(quantity);
  }
  for (const { interval, rewardAccount } of [
    ...(body.accountBalanceIntervals ?? []),
    ...('startingAccountBalanceIntervals' in body
      ? body.startingAccountBalanceIntervals ?? []
      : []),
  ]) {
    assertRewardAccount(rewardAccount);
    assertCoin(interval.exactBalance);
    assertCoin(interval.inclusiveLowerBound);
    assertCoin(interval.exclusiveUpperBound);
  }
};

/**
 * Decodes the transaction a dApp asks to sign and refuses what the review
 * cannot show in full: malformed or ambiguous encodings, auxiliary data a
 * level does not commit to, account entries the ledger cannot accept and
 * transactions marked as failing script validation. Subtransactions are held
 * to the rules of the top-level transaction.
 *
 * @param txHex - The transaction CBOR as the dApp sent it
 * @param policy - What the calling surface shows: the Dijkstra parts it
 *   renders, and whether it reviews pool retirements. A part or a retirement
 *   it does not show is refused
 * @returns The decoded transaction, which keeps the original bytes
 * @throws TransactionReviewError when the transaction is marked as failing
 *   script validation or carries a Dijkstra part the surface does not render
 * @throws Error when the transaction cannot be reviewed in full otherwise
 */
export const decodeReviewTransaction = (
  txHex: string,
  policy: {
    renderedDijkstraFields?: readonly DijkstraReviewField[];
    supportsPoolRetirement?: boolean;
  } = {},
): Serialization.Transaction => {
  if (!/^(?:[\da-f]{2})+$/i.test(txHex) || txHex.length > 2_000_000)
    throw new Error('Invalid transaction bytes');
  const reader = new Serialization.CborReader(HexBlob(txHex));
  const size = reader.readStartArray();
  if (size !== null && size !== 3 && size !== 4)
    throw new Error('Unsupported transaction envelope');
  checkBody(reader, TRANSACTION_BODY_KEYS);
  checkWitnessKeys(reader);
  if (size === 4) reader.readBoolean();
  checkAuxiliaryData(reader);
  reader.readEndArray();
  if (reader.peekState() !== State.Finished)
    throw new Error('Trailing transaction data');
  // Preserve valid non-canonical encodings: re-encoding to compare bytes is not a validator.
  const tx = Serialization.Transaction.fromCbor(Serialization.TxCBOR(txHex), {
    strict: true,
  });
  const core = tx.toCore();
  const { body, isValid } = core;
  assertAuxiliaryDataCommitment(tx.auxiliaryData(), body.auxiliaryDataHash);
  for (const subTransaction of tx.body().subTransactions()?.values() ?? [])
    assertAuxiliaryDataCommitment(
      subTransaction.auxiliaryData(),
      subTransaction.body().toCore().auxiliaryDataHash,
    );
  for (const level of [
    body,
    ...(body.subTransactions ?? []).map(subTransaction => subTransaction.body),
  ])
    assertAccountEntries(level);
  // Retirement only schedules a later refund. Its amount and beneficiary require pool state.
  if (
    !policy.supportsPoolRetirement &&
    toMergedBatchView(core).body.certificates?.some(
      certificate =>
        certificate.__typename === Cardano.CertificateType.PoolRetirement,
    )
  )
    throw new Error('Pool retirement effects cannot be fully inspected');
  if (isValid === false)
    throw new TransactionReviewError(
      'not-valid',
      'This transaction contains operations the review does not support',
    );
  if (unrenderedDijkstraFields(body, policy.renderedDijkstraFields).length > 0)
    throw new TransactionReviewError(
      'unsupported-content',
      'This transaction contains operations the review does not support',
    );
  return tx;
};

/** Byte-derived facts only. Ownership, metadata, and translated copy belong to the caller. */
export const transactionReviewFacts = (tx: Serialization.Transaction) => {
  const core = tx.toCore();
  const { body } = toMergedBatchView(core);
  return {
    certificates: body.certificates ?? [],
    votingProcedures: [
      core.body,
      ...(core.body.subTransactions ?? []).map(part => part.body),
    ].flatMap(part => part.votingProcedures ?? []),
    proposalProcedures: body.proposalProcedures ?? [],
    outputs: batchLeavingOutputs(tx),
    fee: body.fee,
    mint: body.mint,
    validityInterval: body.validityInterval,
  };
};
