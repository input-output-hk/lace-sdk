import {
  Cardano,
  coalesceValueQuantities,
  Serialization,
  setInConwayEra,
} from '@lace-lib/cardano-core';
import { blake2b } from '@lace-lib/cardano-crypto';

import {
  BalancingExhaustedError,
  balanceTransaction,
  ChangeBelowMinimumError,
  correctFeeAfterEvaluation,
  EvaluatedFeeShortfallError,
  isTransactionBalanced,
} from './balancing';
import {
  buildCollateralFields,
  collateralCoverageTarget,
  collateralExposure,
  collateralFieldsForFee,
  collateralForFee,
  InsufficientCollateralError,
  selectCollateralInputs,
  SUPPLIED_COLLATERAL_EXPOSURE_FLOOR,
} from './collateral';
import {
  createdOutputs,
  outputScripts,
  readsCreatedOutputScripts,
  subTransactionOutputs,
} from './created-output-scripts';
import {
  addedVkeyWitnessesSize,
  estimateSignedTxSize,
} from './estimate-signed-tx-size';
import { minAdaRequired, minScriptFee } from './fees';
import {
  getUniqueSignerKeyHashes,
  getUniqueSubTransactionSignerKeyHashes,
} from './getUniqueSigners';
import {
  InputSelectionError,
  InputSelectionFailure,
} from './input-selection/InputSelectionError';
import { LargeFirstCoinSelector } from './input-selection/LargeFirstCoinSelector';
import {
  applyGuards,
  carriedPlutusScripts,
  carriedScripts,
  guardKey,
  scriptDataLanguages,
  scriptPurposes,
  SEED_EX_UNITS,
} from './redeemers';
import {
  computeConwayScriptDataHash,
  DUMMY_SCRIPT_INTEGRITY_HASH,
} from './script-data-hash';
import {
  auxiliaryDataHash,
  compareTxIns,
  serializeTransaction,
} from './serialization';
import { findUtxo, inputKey, subTransactionInputs } from './sub-transactions';

import type { CollateralBodyFields } from './balancing';
import type { CoinSelector } from './input-selection/types';
import type {
  TransactionBuilderProtocolParameters,
  TxEvaluationResult,
  TxEvaluator,
} from './types';
import type * as Crypto from '@lace-lib/cardano-crypto';

/** CBOR as a hex string. */
type HexCbor = ConstructorParameters<typeof Serialization.CborReader>[0];

/** The key of the fee in a transaction body, which a sub transaction body never carries. */
const FEE_BODY_KEY = 2n;

/** The byte length of a key hash. */
const KEY_HASH_LENGTH = 28;

/** The elements of a transaction that carries its validity flag. */
const FRAME_LENGTH_WITH_VALIDITY_FLAG = 4;

/** The bytes the validity flag of a transaction takes. */
const VALIDITY_FLAG_SIZE = 1;

/**
 * The form of a supplied transaction: a top level transaction, with or
 * without sub transactions, one bare sub transaction, or a list of bare sub
 * transactions. The bare forms are wrapped in a new top level transaction.
 */
export type SuppliedTransactionForm =
  | 'subTransaction'
  | 'subTransactions'
  | 'transaction';

/**
 * Thrown when the supplied CBOR is not one of the accepted forms, or the
 * request it makes can never be met: two of its levels spend the same input,
 * or a spend redeemer points at no input.
 */
export class InvalidSuppliedTransactionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidSuppliedTransactionError';
  }
}

/**
 * Thrown when an input, reference input or collateral input of the supplied
 * transaction, or of one of its sub transactions, is neither one of the
 * wallet's UTxOs nor among the resolved UTxOs given with it. Balancing needs
 * the value and address of every output the batch reads.
 */
export class UnresolvedInputError extends Error {
  public constructor(readonly input: Cardano.TxIn) {
    super(`Input ${inputKey(input)} of the supplied transaction is unresolved`);
    this.name = 'UnresolvedInputError';
  }
}

/**
 * Thrown when the supplied top level transaction needs balancing but
 * carries a witness from a key the wallet does not control. A witness signs
 * the body, so balancing would invalidate it, and it is never dropped
 * silently.
 */
export class BodyLockedError extends Error {
  public constructor(
    /** The hashes of the foreign keys that witnessed the body. */
    readonly foreignKeyHashes: Crypto.Ed25519KeyHashHex[],
  ) {
    super(
      `The supplied transaction needs balancing but is already witnessed by keys the wallet does not control: ${foreignKeyHashes.join(
        ', ',
      )}`,
    );
    this.name = 'BodyLockedError';
  }
}

/**
 * Why a supplied transaction cannot be balanced:
 *
 * - `insufficientFunds`: the wallet's UTxOs do not cover it.
 * - `minimumUtxoValue`: an output it supplies, or the change, falls below
 *   the minimum UTxO value.
 * - `outputValueSize`: the value of an output it supplies takes more bytes
 *   than the protocol allows.
 * - `transactionSize`: the balanced transaction exceeds the maximum
 *   transaction size.
 * - `collateral`: the wallet cannot post the collateral its scripts need,
 *   or the supplied transaction posts the wallet's UTxOs as collateral
 *   with a return to another address, among more collateral inputs than
 *   the protocol allows or, when it is already balanced, stating a total
 *   collateral other than its collateral inputs less the collateral return
 *   or putting more at stake than the ledger could require. Collateral
 *   kept as supplied whose return leaves out a native token the collateral
 *   inputs hold is refused too.
 * - `unsupportedRedeemer`: it carries a voting or proposing redeemer.
 * - `feeShortfall`: its scripts measure above the execution units the fee
 *   was priced for, which the maximum per transaction bounds.
 * - `balancingExhausted`: the fee and the selection of inputs did not
 *   settle.
 */
export type CannotBalanceReason =
  | 'balancingExhausted'
  | 'collateral'
  | 'feeShortfall'
  | 'insufficientFunds'
  | 'minimumUtxoValue'
  | 'outputValueSize'
  | 'transactionSize'
  | 'unsupportedRedeemer';

/** Thrown when the wallet cannot balance the supplied transaction. */
export class CannotBalanceError extends Error {
  public constructor(
    readonly reason: CannotBalanceReason,
    message: string,
    /** The failure of the step that could not complete, when there is one. */
    readonly source?: unknown,
  ) {
    super(message);
    this.name = 'CannotBalanceError';
  }
}

/**
 * Thrown when evaluating the scripts of the batch fails, reports no
 * execution units for a redeemer of the top level transaction, or measures
 * a redeemer of a transaction returned as supplied above the execution
 * units it declares. The transaction must then be neither signed nor
 * submitted, as its collateral backs every script of the batch.
 */
export class EvaluationFailedError extends Error {
  public constructor(
    message: string,
    /** What the evaluator threw, when it did. */
    readonly source?: unknown,
  ) {
    super(message);
    this.name = 'EvaluationFailedError';
  }
}

/**
 * Thrown when a guard required of the top level transaction is a Plutus
 * script and the supplied transaction lacks its script or its guarding
 * redeemer. The wallet can create neither.
 */
export class UnsatisfiedGuardError extends Error {
  public constructor(
    /** The credential of the guard. */
    readonly credential: Cardano.Credential,
    /** What the supplied transaction lacks for the guard. */
    readonly missing: 'redeemer' | 'script',
  ) {
    super(
      `The required top-level guard ${
        credential.hash
      } is a Plutus script and the supplied transaction carries no ${
        missing === 'script' ? 'script' : 'guarding redeemer'
      } for it`,
    );
    this.name = 'UnsatisfiedGuardError';
  }
}

/** What {@link balanceSuppliedTransaction} balances a supplied transaction with. */
export interface BalanceSuppliedTransactionParams {
  /**
   * The supplied CBOR, as a hex string: a top level transaction, one sub
   * transaction or a list of sub transactions.
   */
  cbor: string;
  /** The wallet's UTxOs, which fund the transaction and its collateral. */
  availableUtxos: Cardano.Utxo[];
  /**
   * UTxOs that resolve the inputs, reference inputs and collateral inputs of
   * the supplied transaction and of its sub transactions that are not among
   * `availableUtxos`. They are never selected.
   */
  resolvedUtxos?: Cardano.Utxo[];
  /**
   * The UTxOs collateral may be drawn from when the batch runs scripts and
   * the supplied transaction posts none. Defaults to `availableUtxos`. They
   * are the wallet's: they resolve the inputs of the supplied transaction as
   * `availableUtxos` do, and a collateral input among them is collateral
   * the wallet funds.
   */
  collateralUtxos?: Cardano.Utxo[];
  /** The address that receives the change and the collateral return. */
  changeAddress: Cardano.PaymentAddress;
  /** The protocol parameters. */
  protocolParameters: TransactionBuilderProtocolParameters;
  /**
   * The strategy that picks the inputs. Balancing is retried with a
   * Large-First selector when it fails with another one.
   */
  coinSelector: CoinSelector;
  /** Evaluates the scripts of the batch. */
  txEvaluator: TxEvaluator;
  /** The protocol cost models, which the script data hash covers. */
  costModels: Cardano.CostModels;
  /**
   * Whether the wallet controls the key with the given hash. A witness of
   * any other key locks the body of a transaction that needs balancing, and
   * a collateral input at an address whose payment credential is one of
   * these keys is collateral the wallet funds, wherever its UTxO is given.
   */
  isOwnKeyHash: (keyHash: Crypto.Ed25519KeyHashHex) => boolean;
  /**
   * Pools already registered on chain, whose registration in the batch
   * takes no pool deposit.
   */
  registeredPools?: ReadonlySet<Cardano.PoolId>;
}

/** The outcome of {@link balanceSuppliedTransaction}. */
export interface BalancedSuppliedTransaction {
  /**
   * The balanced top level transaction. When `isBodyChanged` is false it is
   * the supplied transaction, byte for byte.
   */
  transaction: Serialization.Transaction;
  /** The form the supplied CBOR had. */
  form: SuppliedTransactionForm;
  /**
   * Whether balancing wrote a new top level body. False only for a supplied
   * top level transaction that was already balanced, whose witnesses are
   * therefore still valid.
   */
  isBodyChanged: boolean;
}

/** A supplied transaction as decoded. */
type SuppliedTransaction =
  | {
      form: 'subTransaction' | 'subTransactions';
      subTransactions: readonly Serialization.SubTransaction[];
    }
  | { form: 'transaction'; transaction: Serialization.Transaction };

/** The supplied batch, with every output it reads resolved. */
interface SuppliedBatch {
  /** The top level transaction, without its sub transactions. */
  template: Cardano.Tx;
  /** The sub transactions, as encoded. */
  subTransactions: readonly Serialization.SubTransaction[];
  /** The UTxOs the top level transaction spends. */
  spentUtxos: Cardano.Utxo[];
  /** The UTxOs the top level transaction references. */
  referenceUtxos: Cardano.Utxo[];
  /** The UTxOs the top level transaction posts as collateral. */
  collateralUtxos: Cardano.Utxo[];
  /** The UTxOs the sub transactions spend and then the ones they reference. */
  batchUtxos: Cardano.Utxo[];
  /**
   * The reference scripts of the outputs the supplied batch creates, which
   * from Dijkstra every level of it can use. Empty before Dijkstra.
   */
  createdScripts: Cardano.Script[];
}

/** The reference of a UTxO, as an input lists it. */
const toTxIn = ([{ txId, index }]: Cardano.Utxo): Cardano.TxIn => ({
  txId,
  index,
});

/** The redeemers the witness set of a sub transaction carries. */
const subTransactionRedeemers = (
  subTransaction: Serialization.SubTransaction,
): Cardano.Redeemer[] =>
  subTransaction.witnessSet().redeemers()?.toCore() ?? [];

/**
 * Whether an encoded transaction body carries a fee. A top level body
 * always does and a sub transaction body never does, which tells the two
 * apart when they share the same three element frame.
 *
 * @param bodyCbor - The encoded body.
 * @returns Whether the body map has the fee key.
 */
const hasFee = (bodyCbor: HexCbor): boolean => {
  const reader = new Serialization.CborReader(bodyCbor);
  const size = reader.readStartMap();
  for (
    let read = 0;
    size === null
      ? reader.peekState() !== Serialization.CborReaderState.EndMap
      : read < size;
    read++
  ) {
    if (reader.readInt() === FEE_BODY_KEY) return true;
    reader.skipValue();
  }
  return false;
};

/**
 * Decodes the supplied CBOR into the form it has. A list, tagged as a set
 * or not, holds sub transactions; a single frame is a top level transaction
 * when its body carries a fee and a sub transaction otherwise.
 *
 * @param cbor - The supplied CBOR.
 * @returns The decoded transaction or sub transactions.
 * @throws `InvalidSuppliedTransactionError` When the CBOR has none of the
 *   accepted forms.
 */
const decodeSuppliedTransaction = (cbor: HexCbor): SuppliedTransaction => {
  try {
    const reader = new Serialization.CborReader(cbor);
    const isTagged = reader.peekState() === Serialization.CborReaderState.Tag;
    if (!isTagged) reader.readStartArray();
    if (
      isTagged ||
      reader.peekState() !== Serialization.CborReaderState.StartMap
    ) {
      const subTransactions = Serialization.CborSet.fromCbor(
        cbor,
        Serialization.SubTransaction.fromCbor,
      ).values();
      if (subTransactions.length === 0) {
        throw new Error('the list of subtransactions is empty');
      }
      return { form: 'subTransactions', subTransactions };
    }
    const bodyCbor = Buffer.from(reader.readEncodedValue()).toString(
      'hex',
    ) as HexCbor;
    return hasFee(bodyCbor)
      ? {
          form: 'transaction',
          transaction: Serialization.Transaction.fromCbor(
            cbor as Serialization.TxCBOR,
          ),
        }
      : {
          form: 'subTransaction',
          subTransactions: [Serialization.SubTransaction.fromCbor(cbor)],
        };
  } catch (error) {
    throw new InvalidSuppliedTransactionError(
      `The supplied CBOR is neither a transaction nor subtransactions: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
};

/** An empty top level transaction, which bare sub transactions are wrapped in. */
const emptyTransaction = (): Cardano.Tx =>
  new Serialization.Transaction(
    new Serialization.TransactionBody(
      Serialization.CborSet.fromCore(
        [],
        Serialization.TransactionInput.fromCore,
      ),
      [],
      0n,
    ),
    Serialization.TransactionWitnessSet.fromCore({ signatures: new Map() }),
  ).toCore();

/**
 * The top level transaction a supplied transaction is balanced from and the
 * sub transactions it carries. The body of the template omits the sub
 * transactions, which are kept as encoded so they are written back byte for
 * byte.
 *
 * @param supplied - The decoded supplied transaction.
 * @returns The template and the sub transactions.
 */
const templateOf = (
  supplied: SuppliedTransaction,
): Pick<SuppliedBatch, 'subTransactions' | 'template'> => {
  if (supplied.form !== 'transaction') {
    return {
      template: emptyTransaction(),
      subTransactions: supplied.subTransactions,
    };
  }
  const core = supplied.transaction.toCore();
  const { subTransactions: _omitted, ...body } = core.body;
  return {
    template: { ...core, body },
    subTransactions:
      supplied.transaction.body().subTransactions()?.values() ?? [],
  };
};

/**
 * Resolves every output the batch reads, and refuses a batch in which two
 * levels spend the same input or two sub transactions are the same one.
 *
 * @param batch - The template and the sub transactions.
 * @param knownUtxos - The wallet's UTxOs, its collateral UTxOs and the
 *   resolved UTxOs given with the supplied transaction.
 * @param protocolParameters - The protocol parameters, whose version tells
 *   whether the outputs the batch creates provide their scripts.
 * @returns The batch with its UTxOs.
 * @throws `InvalidSuppliedTransactionError` When two levels spend the same
 *   input, or a sub transaction is listed twice.
 * @throws `UnresolvedInputError` For the first input `knownUtxos` does not
 *   resolve.
 */
const resolveBatch = (
  {
    template,
    subTransactions,
  }: Pick<SuppliedBatch, 'subTransactions' | 'template'>,
  knownUtxos: readonly Cardano.Utxo[],
  protocolParameters: Pick<
    BalanceSuppliedTransactionParams['protocolParameters'],
    'protocolVersion'
  >,
): SuppliedBatch => {
  const resolve = (input: Cardano.TxIn): Cardano.Utxo => {
    const utxo = findUtxo(knownUtxos, input);
    if (!utxo) throw new UnresolvedInputError(input);
    return utxo;
  };
  const spender = new Map<string, string>(
    template.body.inputs.map(input => [
      inputKey(input),
      'the top-level transaction',
    ]),
  );
  const ids = new Set<Cardano.TransactionId>();
  const subTransactionUtxos: Cardano.Utxo[] = [];
  const subTransactionReferenceUtxos: Cardano.Utxo[] = [];
  for (const subTransaction of subTransactions) {
    const id = subTransaction.getId();
    if (ids.has(id)) {
      throw new InvalidSuppliedTransactionError(
        `Subtransaction ${id} is supplied more than once`,
      );
    }
    ids.add(id);
    const { inputs, referenceInputs } = subTransactionInputs(subTransaction);
    for (const input of inputs) {
      const key = inputKey(input);
      const other = spender.get(key);
      if (other) {
        throw new InvalidSuppliedTransactionError(
          `Subtransaction ${id} spends ${key}, which ${other} also spends`,
        );
      }
      spender.set(key, `subtransaction ${id}`);
      subTransactionUtxos.push(resolve(input));
    }
    subTransactionReferenceUtxos.push(...referenceInputs.map(resolve));
  }
  return {
    template,
    subTransactions,
    spentUtxos: template.body.inputs.map(resolve),
    referenceUtxos: (template.body.referenceInputs ?? []).map(resolve),
    collateralUtxos: (template.body.collaterals ?? []).map(resolve),
    batchUtxos: [...subTransactionUtxos, ...subTransactionReferenceUtxos],
    createdScripts: readsCreatedOutputScripts(protocolParameters)
      ? outputScripts([
          ...createdOutputs(template.body),
          ...subTransactionOutputs(subTransactions),
        ])
      : [],
  };
};

/**
 * The guards the balanced top level transaction carries: the guards of the
 * template, in their order, followed by every required top-level guard the
 * template and its sub transactions state that is not yet among them.
 *
 * @param batch - The supplied batch.
 * @returns The guards, keyed as `guardKey` keys them, the required
 *   top-level guards and whether any guard was added to those of the template.
 */
const topLevelGuards = ({
  template,
  subTransactions,
}: Pick<SuppliedBatch, 'subTransactions' | 'template'>): {
  guards: Map<string, Cardano.Credential>;
  required: Cardano.RequiredTopLevelGuardEntry[];
  isExtended: boolean;
} => {
  const { body } = template;
  const carried: Cardano.Credential[] =
    body.guards ??
    (body.requiredExtraSignatures ?? []).map(hash => ({
      type: Cardano.CredentialType.KeyHash,
      hash: hash as unknown as Crypto.Hash28ByteBase16,
    }));
  const guards = new Map(
    carried.map(credential => [guardKey(credential), credential]),
  );
  const carriedCount = guards.size;
  const required = [
    ...(body.requiredTopLevelGuards ?? []),
    ...subTransactions.flatMap(
      subTransaction =>
        subTransaction.body().toCore().requiredTopLevelGuards ?? [],
    ),
  ];
  for (const { credential } of required) {
    const key = guardKey(credential);
    if (!guards.has(key)) guards.set(key, credential);
  }
  return { guards, required, isExtended: guards.size > carriedCount };
};

/**
 * A required top-level guard whose credential is a Plutus script needs the
 * script and a guarding redeemer on the top level transaction, which only
 * the party that supplied the transaction can provide. A guard is a Plutus
 * script when the batch provides a Plutus script with its hash, or, without
 * the script, when the guard is required with a datum, which only a Plutus
 * script takes. A guard that is a key hash, a native script, or a script
 * hash nothing tells apart is left for its party to witness.
 *
 * @param batch - The supplied batch.
 * @param guards - The guards of the balanced transaction, in their order.
 * @param required - The required top-level guards.
 * @throws `UnsatisfiedGuardError` For the first Plutus script guard without
 *   its script or its guarding redeemer.
 */
const assertPlutusGuardsSatisfied = (
  {
    template,
    subTransactions,
    spentUtxos,
    referenceUtxos,
    batchUtxos,
    createdScripts,
  }: SuppliedBatch,
  guards: ReadonlyMap<string, Cardano.Credential>,
  required: readonly Cardano.RequiredTopLevelGuardEntry[],
): void => {
  const scriptsByHash = new Map(
    [
      ...(template.witness.scripts ?? []),
      ...carriedScripts([...spentUtxos, ...referenceUtxos, ...batchUtxos]),
      ...subTransactions.flatMap(
        subTransaction => subTransaction.witnessSet().toCore().scripts ?? [],
      ),
      ...createdScripts,
    ].map(script => [Serialization.Script.fromCore(script).hash(), script]),
  );
  const guardKeys = [...guards.keys()];
  for (const { credential, datum } of required) {
    if (credential.type !== Cardano.CredentialType.ScriptHash) continue;
    const script = scriptsByHash.get(credential.hash);
    const isPlutus = script
      ? Cardano.isPlutusScript(script)
      : datum !== null && datum !== undefined;
    if (!isPlutus) continue;
    if (!script) throw new UnsatisfiedGuardError(credential, 'script');
    const index = guardKeys.indexOf(guardKey(credential));
    const hasRedeemer = (template.witness.redeemers ?? []).some(
      redeemer =>
        redeemer.purpose === Cardano.RedeemerPurpose.guarding &&
        redeemer.index === index,
    );
    if (!hasRedeemer) throw new UnsatisfiedGuardError(credential, 'redeemer');
  }
};

/**
 * Whether the batch must post collateral: the top level transaction carries
 * redeemers or attaches a Plutus script, or one of its sub transactions
 * carries redeemers.
 *
 * @param batch - The supplied batch.
 * @returns Whether the ledger requires collateral for the batch.
 */
const shouldPostCollateral = ({
  template,
  subTransactions,
}: Pick<SuppliedBatch, 'subTransactions' | 'template'>): boolean =>
  (template.witness.redeemers ?? []).length > 0 ||
  (template.witness.scripts ?? []).some(Cardano.isPlutusScript) ||
  subTransactions.some(
    subTransaction => subTransactionRedeemers(subTransaction).length > 0,
  );

/** What tells the UTxOs of the wallet from those of another party. */
type OwnershipParams = Pick<
  BalanceSuppliedTransactionParams,
  'availableUtxos' | 'collateralUtxos' | 'isOwnKeyHash'
>;

/**
 * Whether a UTxO is the wallet's: it is among the UTxOs the wallet funds
 * the transaction or its collateral with, or the payment credential of its
 * address is a key the wallet controls. The credential decides for a UTxO
 * given only among the resolved ones, so ownership never depends on how the
 * caller groups the UTxOs.
 *
 * @param utxo - The UTxO.
 * @param params - The wallet's UTxOs and keys.
 * @returns Whether the wallet owns the UTxO.
 */
const isOwnUtxo = (
  [txIn, { address }]: Cardano.Utxo,
  { availableUtxos, collateralUtxos = [], isOwnKeyHash }: OwnershipParams,
): boolean => {
  if (
    findUtxo(availableUtxos, txIn) !== undefined ||
    findUtxo(collateralUtxos, txIn) !== undefined
  ) {
    return true;
  }
  const credential =
    Cardano.Address.fromString(address)?.getProps().paymentPart;
  return (
    credential?.type === Cardano.CredentialType.KeyHash &&
    isOwnKeyHash(credential.hash as unknown as Crypto.Ed25519KeyHashHex)
  );
};

/**
 * Whether the supplied transaction posts a UTxO of the wallet as
 * collateral, which the ledger collects when a script of the batch fails.
 *
 * @param batch - The supplied batch.
 * @param params - The wallet's UTxOs and keys.
 * @returns Whether a collateral input is one of the wallet's UTxOs.
 */
const postsOwnCollateral = (
  { collateralUtxos: posted }: Pick<SuppliedBatch, 'collateralUtxos'>,
  params: OwnershipParams,
): boolean => posted.some(utxo => isOwnUtxo(utxo, params));

/**
 * Balancing rebuilds the collateral return of collateral the wallet funds
 * or reserves from its address and value alone. From Dijkstra the batch can
 * use a reference script the supplied return carries, which the rebuilt
 * return would no longer provide, so such a transaction is refused, never
 * rebuilt without the script.
 *
 * @param batch - The supplied batch.
 * @param protocolParameters - The protocol parameters, whose version tells
 *   whether the collateral return provides its script.
 * @throws `CannotBalanceError` When the supplied collateral return carries
 *   a reference script the batch can use.
 */
const assertCollateralReturnCarriesNoScript = (
  { template }: Pick<SuppliedBatch, 'template'>,
  protocolParameters: Pick<
    BalanceSuppliedTransactionParams['protocolParameters'],
    'protocolVersion'
  >,
): void => {
  if (
    template.body.collateralReturn?.scriptReference &&
    readsCreatedOutputScripts(protocolParameters)
  ) {
    throw new CannotBalanceError(
      'collateral',
      'The supplied transaction carries a reference script on its collateral return, which balancing would rebuild without it',
    );
  }
};

/**
 * Collateral the wallet funds must return to the wallet and be within the
 * number of collateral inputs the protocol allows. A supplied transaction
 * that posts the wallet's UTxOs as collateral and sends the collateral
 * return elsewhere, or posts more collateral inputs than the maximum, is
 * refused, never corrected.
 *
 * @param batch - The supplied batch.
 * @param params - The wallet's UTxOs and keys, its change address and the
 *   protocol parameters.
 * @throws `CannotBalanceError` When the collateral return of the wallet's
 *   collateral does not pay the change address, or the wallet's collateral
 *   is posted among more collateral inputs than the maximum.
 */
const assertOwnCollateralAcceptable = (
  batch: SuppliedBatch,
  params: OwnershipParams &
    Pick<
      BalanceSuppliedTransactionParams,
      'changeAddress' | 'protocolParameters'
    >,
): void => {
  if (!postsOwnCollateral(batch, params)) return;
  const { collateralReturn } = batch.template.body;
  if (collateralReturn && collateralReturn.address !== params.changeAddress) {
    throw new CannotBalanceError(
      'collateral',
      `The supplied transaction posts the wallet's UTxOs as collateral and returns them to ${collateralReturn.address}, not to the wallet`,
    );
  }
  const { maxCollateralInputs } = params.protocolParameters;
  if (batch.collateralUtxos.length > maxCollateralInputs) {
    throw new CannotBalanceError(
      'collateral',
      `The supplied transaction posts the wallet's UTxOs among ${batch.collateralUtxos.length} collateral inputs, above the maximum of ${maxCollateralInputs}`,
    );
  }
};

/**
 * Every output the supplied batch reads: the ones its levels spend, post as
 * collateral or reference. The levels of a batch share the scripts these
 * carry, so the keys a native script among them names are found whichever
 * level supplies it.
 *
 * @param batch - The supplied batch.
 * @returns The resolved UTxOs of every level.
 */
const batchResolvedUtxos = ({
  spentUtxos,
  collateralUtxos,
  referenceUtxos,
  batchUtxos,
}: SuppliedBatch): Cardano.Utxo[] => [
  ...spentUtxos,
  ...collateralUtxos,
  ...referenceUtxos,
  ...batchUtxos,
];

/**
 * How many vkey witnesses of the wallet's keys a level still lacks.
 *
 * @param needed - The hashes of the keys that must sign the level.
 * @param witness - The witness set the level carries.
 * @param isOwnKeyHash - Whether the wallet controls a key.
 * @returns The count of the wallet's keys among `needed` without a witness.
 */
const missingOwnWitnessCount = (
  needed: ReadonlySet<string>,
  witness: Cardano.Witness,
  isOwnKeyHash: BalanceSuppliedTransactionParams['isOwnKeyHash'],
): number => {
  const witnessed = new Set<string>(
    [...witness.signatures.keys()].map(key =>
      blake2b.hash<Crypto.Ed25519KeyHashHex>(key, KEY_HASH_LENGTH),
    ),
  );
  return [...needed].filter(
    keyHash =>
      !witnessed.has(keyHash) &&
      isOwnKeyHash(keyHash as Crypto.Ed25519KeyHashHex),
  ).length;
};

/**
 * The bytes the vkey witnesses of the wallet add inside the sub
 * transactions: one in the witness set of each sub transaction for every key
 * of the wallet its body needs and it does not carry yet, the keys of a
 * native script an output of the batch carries among them. A key that also
 * signs the top level is counted here too, as each level carries its own
 * witness. The top level transaction pays the fee of these bytes and they
 * count toward its size.
 *
 * @param batch - The supplied batch.
 * @param isOwnKeyHash - Whether the wallet controls a key.
 * @returns The bytes added across the sub transactions.
 */
const subTransactionOwnWitnessBytes = (
  batch: SuppliedBatch,
  isOwnKeyHash: BalanceSuppliedTransactionParams['isOwnKeyHash'],
): number => {
  const resolved = batchResolvedUtxos(batch);
  const created = [
    ...createdOutputs(batch.template.body),
    ...subTransactionOutputs(batch.subTransactions),
  ];
  return batch.subTransactions.reduce((total, subTransaction) => {
    const core = subTransaction.toCore();
    return (
      total +
      addedVkeyWitnessesSize(
        core.witness,
        missingOwnWitnessCount(
          getUniqueSubTransactionSignerKeyHashes(core, resolved, created),
          core.witness,
          isOwnKeyHash,
        ),
      )
    );
  }, 0);
};

/**
 * The bytes the supplied transaction takes once the wallet has signed it:
 * the bytes it was supplied in, with the witnesses and auxiliary data it
 * carries, plus the vkey witnesses of the wallet's keys the top level and
 * each sub transaction still lack, those a native script read from a
 * reference input asks for included. Signatures another party still has to add
 * are not known here, so this is a lower bound.
 *
 * @param transaction - The supplied transaction, as encoded.
 * @param batch - The supplied batch.
 * @param isOwnKeyHash - Whether the wallet controls a key.
 * @returns The size in bytes.
 */
const suppliedSizeOnceSigned = (
  transaction: Serialization.Transaction,
  batch: SuppliedBatch,
  isOwnKeyHash: BalanceSuppliedTransactionParams['isOwnKeyHash'],
): number => {
  const { template } = batch;
  return (
    transaction.toCbor().length / 2 +
    addedVkeyWitnessesSize(
      template.witness,
      missingOwnWitnessCount(
        getUniqueSignerKeyHashes(
          template,
          batchResolvedUtxos(batch),
          subTransactionOutputs(batch.subTransactions),
        ),
        template.witness,
        isOwnKeyHash,
      ),
    ) +
    subTransactionOwnWitnessBytes(batch, isOwnKeyHash)
  );
};

/**
 * The least fee the ledger accepts for the supplied transaction once the
 * wallet has signed it. The size is {@link suppliedSizeOnceSigned}, less the
 * validity flag, which the ledger leaves out of the size it charges for. The
 * scripts of the batch are priced at the execution units the redeemers
 * declare. The size is a lower bound, so this never asks for more than the
 * ledger does.
 *
 * @param transaction - The supplied transaction, as encoded.
 * @param batch - The supplied batch.
 * @param params - The protocol parameters and the wallet's keys.
 * @returns The minimum fee in lovelace.
 */
const minimumFeeOnceSigned = (
  transaction: Serialization.Transaction,
  batch: SuppliedBatch,
  {
    protocolParameters,
    isOwnKeyHash,
  }: Pick<
    BalanceSuppliedTransactionParams,
    'isOwnKeyHash' | 'protocolParameters'
  >,
): bigint => {
  const { template, subTransactions, spentUtxos, referenceUtxos, batchUtxos } =
    batch;
  const hasValidityFlag =
    new Serialization.CborReader(transaction.toCbor()).readStartArray() ===
    FRAME_LENGTH_WITH_VALIDITY_FLAG;
  const signedSize =
    suppliedSizeOnceSigned(transaction, batch, isOwnKeyHash) -
    (hasValidityFlag ? VALIDITY_FLAG_SIZE : 0);
  return (
    BigInt(
      Math.ceil(
        signedSize * protocolParameters.minFeeCoefficient +
          protocolParameters.minFeeConstant,
      ),
    ) +
    minScriptFee(
      template,
      [...spentUtxos, ...referenceUtxos, ...batchUtxos],
      protocolParameters,
      subTransactions,
    )
  );
};

/**
 * A total collateral the supplied transaction states must equal its
 * collateral inputs less the collateral return, whoever funds them, and the
 * collateral return must hold every native token the collateral inputs
 * hold, as only ADA can be forfeited. The ledger requires the same, and the
 * amounts read from the collateral fields rest on it.
 *
 * @param batch - The supplied batch.
 * @throws `CannotBalanceError` When the stated total differs, or the
 *   collateral return does not hold the tokens of the collateral inputs.
 */
const assertStatedCollateralMatches = ({
  template,
  collateralUtxos,
}: SuppliedBatch): void => {
  const { collateralReturn, totalCollateral } = template.body;
  const posted = collateralExposure(collateralUtxos, { collateralReturn });
  if (totalCollateral !== undefined && totalCollateral !== posted) {
    throw new CannotBalanceError(
      'collateral',
      `The supplied transaction states a total collateral of ${totalCollateral} lovelace, but its collateral inputs less the collateral return hold ${posted}`,
    );
  }
  const held = coalesceValueQuantities(
    collateralUtxos.map(([, output]) => output.value),
  ).assets;
  const returned = collateralReturn?.value.assets;
  const assetIds = new Set([
    ...(held?.keys() ?? []),
    ...(returned?.keys() ?? []),
  ]);
  for (const assetId of assetIds) {
    const heldQuantity = held?.get(assetId) ?? 0n;
    const returnedQuantity = returned?.get(assetId) ?? 0n;
    if (heldQuantity !== returnedQuantity) {
      throw new CannotBalanceError(
        'collateral',
        `The collateral inputs of the supplied transaction hold ${heldQuantity} of ${assetId}, but its collateral return holds ${returnedQuantity}`,
      );
    }
  }
};

/**
 * Whether the collateral a body posts covers its fee as the ledger
 * requires: the collateral inputs less the collateral return hold at least
 * `ceil(fee * collateralPercentage / 100)`. It holds whoever funds the
 * collateral.
 *
 * @param collateral - The resolved collateral inputs of the body.
 * @param body - The body, with its fee and collateral fields.
 * @param protocolParameters - Supplies `collateralPercentage`.
 * @returns Whether the collateral covers the fee.
 */
const isCollateralSufficient = (
  collateral: readonly Cardano.Utxo[],
  { fee, collateralReturn }: Pick<Cardano.TxBody, 'collateralReturn' | 'fee'>,
  protocolParameters: TransactionBuilderProtocolParameters,
): boolean => {
  const posted = collateralExposure(collateral, { collateralReturn });
  const required =
    (fee * BigInt(protocolParameters.collateralPercentage) + 99n) / 100n;
  return posted >= required;
};

/**
 * A transaction above the maximum size is one the ledger never accepts,
 * whether it was balanced here or supplied balanced.
 *
 * @param signedSize - The bytes the transaction takes once signed.
 * @param protocolParameters - Supplies `maxTxSize`.
 * @throws `CannotBalanceError` With reason `transactionSize` when the size
 *   is above the maximum.
 */
const assertWithinMaxSize = (
  signedSize: number,
  { maxTxSize }: TransactionBuilderProtocolParameters,
): void => {
  if (signedSize > maxTxSize) {
    throw new CannotBalanceError(
      'transactionSize',
      `The transaction takes ${signedSize} bytes once signed, above the maximum of ${maxTxSize}`,
    );
  }
};

/**
 * Whether the supplied top level transaction is already balanced: it
 * conserves value with the fee it states, that fee is at least what the
 * ledger charges for the whole transaction once the wallet has signed it,
 * see {@link minimumFeeOnceSigned}, and when the batch runs scripts it posts
 * collateral that covers that fee, see {@link isCollateralSufficient}.
 *
 * @param transaction - The supplied transaction, as encoded.
 * @param batch - The supplied batch.
 * @param params - The protocol parameters, the wallet's keys and the
 *   registered pools.
 * @returns Whether the transaction needs no balancing.
 */
const isAlreadyBalanced = (
  transaction: Serialization.Transaction,
  batch: SuppliedBatch,
  params: Pick<
    BalanceSuppliedTransactionParams,
    'isOwnKeyHash' | 'protocolParameters' | 'registeredPools'
  >,
): boolean => {
  const { protocolParameters, registeredPools } = params;
  const { template, subTransactions, spentUtxos, batchUtxos } = batch;
  if (template.body.fee < minimumFeeOnceSigned(transaction, batch, params)) {
    return false;
  }
  if (
    shouldPostCollateral(batch) &&
    !isCollateralSufficient(
      batch.collateralUtxos,
      template.body,
      protocolParameters,
    )
  ) {
    return false;
  }
  return isTransactionBalanced({
    transaction: template,
    resolvedInputs: [...spentUtxos, ...batchUtxos],
    protocolParameters,
    subTransactions,
    registeredPools,
  });
};

/**
 * A witness signs the body, so balancing invalidates every witness the top
 * level transaction carries. The wallet signs again for its own keys, but a
 * witness of any other key cannot be replaced.
 *
 * @param witness - The witness set of the supplied top level transaction.
 * @param isOwnKeyHash - Whether the wallet controls a key.
 * @throws `BodyLockedError` When a vkey or bootstrap witness is from a key
 *   the wallet does not control.
 */
const assertBodyUnlocked = (
  witness: Cardano.Witness,
  isOwnKeyHash: BalanceSuppliedTransactionParams['isOwnKeyHash'],
): void => {
  const foreignKeyHashes = [
    ...witness.signatures.keys(),
    ...(witness.bootstrap ?? []).map(({ key }) => key),
  ]
    .map(key => blake2b.hash<Crypto.Ed25519KeyHashHex>(key, KEY_HASH_LENGTH))
    .filter(keyHash => !isOwnKeyHash(keyHash));
  if (foreignKeyHashes.length > 0) throw new BodyLockedError(foreignKeyHashes);
};

/**
 * The outputs of the supplied top level transaction and of its sub
 * transactions are kept as given, so one that holds less than its minimum
 * UTxO value cannot be topped up, and one whose value takes more bytes than
 * `maxValueSize` allows cannot be split. This holds for a transaction
 * returned as supplied too: it can conserve value with too little in one
 * output and the rest in another.
 *
 * @param batch - The supplied batch.
 * @param protocolParameters - The protocol parameters.
 * @throws `CannotBalanceError` For the first output below its minimum, with
 *   reason `minimumUtxoValue`, or whose value is above the maximum size,
 *   with reason `outputValueSize`.
 */
const assertOutputsWithinLimits = (
  { template, subTransactions }: SuppliedBatch,
  protocolParameters: TransactionBuilderProtocolParameters,
): void => {
  const levels = [
    { name: 'the supplied transaction', outputs: template.body.outputs },
    ...subTransactions.map((subTransaction, index) => ({
      name: `sub transaction ${index}`,
      outputs: subTransaction.body().toCore().outputs,
    })),
  ];
  for (const { name, outputs } of levels) {
    for (const [index, output] of outputs.entries()) {
      const minimum = minAdaRequired(
        output,
        BigInt(protocolParameters.coinsPerUtxoByte),
      );
      if (output.value.coins < minimum) {
        throw new CannotBalanceError(
          'minimumUtxoValue',
          `Output ${index} of ${name} holds ${output.value.coins} lovelace, below its minimum UTxO value of ${minimum}`,
        );
      }
      const valueSize =
        Serialization.Value.fromCore(output.value).toCbor().length / 2;
      if (valueSize > protocolParameters.maxValueSize) {
        throw new CannotBalanceError(
          'outputValueSize',
          `The value of output ${index} of ${name} takes ${valueSize} bytes, above the maximum of ${protocolParameters.maxValueSize}`,
        );
      }
    }
  }
};

/**
 * Only spend redeemers move when inputs are added, and every other purpose
 * keeps the index it was supplied with. The script a voting or proposing
 * redeemer runs is not derived here, so the languages the script data hash
 * covers could not be told for it.
 *
 * @param redeemers - The redeemers of the supplied transaction.
 * @throws `CannotBalanceError` When one is a voting or proposing redeemer.
 */
const assertSupportedRedeemers = (
  redeemers: readonly Cardano.Redeemer[],
): void => {
  const unsupported = redeemers.find(
    ({ purpose }) =>
      purpose === Cardano.RedeemerPurpose.vote ||
      purpose === Cardano.RedeemerPurpose.propose,
  );
  if (unsupported) {
    throw new CannotBalanceError(
      'unsupportedRedeemer',
      `Cannot balance a transaction that carries a ${unsupported.purpose} redeemer`,
    );
  }
};

/**
 * The execution units the redeemers of the top level transaction are
 * priced at together while balancing: what the maximum per transaction
 * leaves once the redeemers of the sub transactions, which the ledger
 * counts against the same maximum, take their final units.
 *
 * @param subTransactions - The sub transactions.
 * @returns The execution units to seed the redeemers with, in total.
 */
const seedExecutionUnits = (
  subTransactions: readonly Serialization.SubTransaction[],
): Cardano.ExUnits => {
  const seed = { ...SEED_EX_UNITS };
  for (const subTransaction of subTransactions) {
    for (const { executionUnits } of subTransactionRedeemers(subTransaction)) {
      seed.memory -= executionUnits.memory;
      seed.steps -= executionUnits.steps;
    }
  }
  return { memory: Math.max(seed.memory, 0), steps: Math.max(seed.steps, 0) };
};

/**
 * The collateral the ledger could require of the batch at most, see
 * {@link collateralCoverageTarget}: the redeemers of the top level
 * transaction are priced at everything the maximum per transaction leaves
 * them.
 *
 * @param batch - The supplied batch.
 * @param protocolParameters - The protocol parameters.
 * @returns The lovelace the collateral of the batch must cover at most.
 */
const batchCollateralTarget = (
  {
    template,
    subTransactions,
    spentUtxos,
    referenceUtxos,
    batchUtxos,
  }: SuppliedBatch,
  protocolParameters: TransactionBuilderProtocolParameters,
): bigint =>
  collateralCoverageTarget({
    protocolParameters,
    seedExecutionUnits:
      (template.witness.redeemers ?? []).length > 0
        ? seedExecutionUnits(subTransactions)
        : { memory: 0, steps: 0 },
    spentUtxos,
    referenceUtxos,
    batchUtxos,
    subTransactions,
  });

/**
 * A transaction returned as supplied keeps its collateral fields, so it
 * must itself limit what the wallet's collateral puts at stake. Collateral
 * is not an amount the user reads as a cost, and the redeemers of the sub
 * transactions are never evaluated here, so collection cannot be ruled
 * out: the collateral at stake is accepted up to what the ledger could
 * require of the batch, or up to
 * {@link SUPPLIED_COLLATERAL_EXPOSURE_FLOOR} when that is more.
 *
 * A total the transaction states is checked first, see
 * {@link assertStatedCollateralMatches}: a small total stated over a large
 * UTxO posted without a return would otherwise pass the bound.
 *
 * @param batch - The supplied batch.
 * @param params - The wallet's UTxOs and keys, its change address and the
 *   protocol parameters.
 * @throws `CannotBalanceError` When the wallet's collateral is posted with
 *   a return that does not pay the change address, among more collateral
 *   inputs than the maximum, or with more at stake than the bound.
 */
const assertOwnCollateralLimited = (
  batch: SuppliedBatch,
  params: OwnershipParams &
    Pick<
      BalanceSuppliedTransactionParams,
      'changeAddress' | 'protocolParameters'
    >,
): void => {
  assertOwnCollateralAcceptable(batch, params);
  if (!postsOwnCollateral(batch, params)) return;
  const exposure = collateralExposure(
    batch.collateralUtxos,
    batch.template.body,
  );
  const target = batchCollateralTarget(batch, params.protocolParameters);
  const bound =
    target > SUPPLIED_COLLATERAL_EXPOSURE_FLOOR
      ? target
      : SUPPLIED_COLLATERAL_EXPOSURE_FLOOR;
  if (exposure > bound) {
    throw new CannotBalanceError(
      'collateral',
      `The supplied transaction puts ${exposure} lovelace of collateral the wallet funds at stake, above the ${bound} its scripts could require`,
    );
  }
};

/**
 * Gives every redeemer a share of `seed`, so their total prices the fee at
 * the seed whatever their number.
 *
 * @param redeemers - The redeemers of the supplied transaction.
 * @param seed - The execution units all of them take together.
 * @returns The redeemers, each with its share.
 */
const seedRedeemers = (
  redeemers: readonly Cardano.Redeemer[],
  seed: Cardano.ExUnits,
): Cardano.Redeemer[] => {
  const executionUnits: Cardano.ExUnits = {
    memory: Math.ceil(seed.memory / Math.max(redeemers.length, 1)),
    steps: Math.ceil(seed.steps / Math.max(redeemers.length, 1)),
  };
  return redeemers.map(redeemer => ({ ...redeemer, executionUnits }));
};

/**
 * Moves each spend redeemer to the index its input takes among the inputs of
 * the balanced transaction, in the ledger's set order. Redeemer data and
 * the redeemers of every other purpose are kept as supplied.
 *
 * @param redeemers - The redeemers of the supplied transaction.
 * @param suppliedInputs - The inputs the supplied transaction spends.
 * @param balancedInputs - The inputs the balanced transaction spends.
 * @returns The redeemers, each at the seed execution units for evaluation.
 * @throws `InvalidSuppliedTransactionError` When a spend redeemer points at
 *   no input of the supplied transaction.
 */
const reindexSpendRedeemers = (
  redeemers: readonly Cardano.Redeemer[],
  suppliedInputs: readonly Cardano.TxIn[],
  balancedInputs: readonly Cardano.TxIn[],
): Cardano.Redeemer[] => {
  const supplied = [...suppliedInputs].sort(compareTxIns);
  const balanced = [...balancedInputs].sort(compareTxIns).map(inputKey);
  return redeemers.map(redeemer => {
    if (redeemer.purpose !== Cardano.RedeemerPurpose.spend) {
      return { ...redeemer, executionUnits: SEED_EX_UNITS };
    }
    const input = supplied.at(redeemer.index);
    if (!input) {
      throw new InvalidSuppliedTransactionError(
        `Spend redeemer ${redeemer.index} points at no input of the supplied transaction`,
      );
    }
    return {
      ...redeemer,
      index: balanced.indexOf(inputKey(input)),
      executionUnits: SEED_EX_UNITS,
    };
  });
};

/**
 * Runs the evaluator over the batch.
 *
 * @param txEvaluator - The evaluator.
 * @param batch - The top level transaction without its sub transactions,
 *   the UTxOs every level spends and references, and the transaction as
 *   written, sub transactions included.
 * @returns What the evaluator reports.
 * @throws `EvaluationFailedError` When the evaluator fails.
 */
const evaluateBatch = async (
  txEvaluator: TxEvaluator,
  {
    tx,
    resolvedInputs,
    serializedTx,
  }: {
    tx: Cardano.Tx;
    resolvedInputs: Cardano.Utxo[];
    serializedTx: Serialization.Transaction;
  },
): Promise<TxEvaluationResult> => {
  try {
    return await txEvaluator.evaluate(tx, resolvedInputs, serializedTx);
  } catch (error) {
    throw new EvaluationFailedError(
      `Script evaluation failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }
};

/**
 * The execution units the evaluator measured for a redeemer.
 *
 * @param evaluation - What the evaluator reports.
 * @param redeemer - The redeemer, at its final index.
 * @returns The measured execution units.
 * @throws `EvaluationFailedError` When the evaluator reports none for it.
 */
const evaluatedBudget = (
  evaluation: TxEvaluationResult,
  { purpose, index }: Cardano.Redeemer,
): Cardano.ExUnits => {
  const result = evaluation.find(
    item => item.purpose === purpose && item.index === index,
  );
  if (!result) {
    throw new EvaluationFailedError(
      `No execution units evaluated for redeemer ${purpose}#${index}`,
    );
  }
  return result.budget;
};

/**
 * A transaction returned as supplied keeps the execution units its
 * redeemers declare. A script that needs more than its redeemer declares
 * fails on chain and the collateral is collected, so every redeemer must be
 * measured, at or below what it declares.
 *
 * @param redeemers - The redeemers of the supplied transaction.
 * @param evaluation - What the evaluator reports for it.
 * @throws `EvaluationFailedError` For the first redeemer the evaluator
 *   skipped, or measured above the execution units it declares.
 */
const assertDeclaredUnitsCover = (
  redeemers: readonly Cardano.Redeemer[],
  evaluation: TxEvaluationResult,
): void => {
  for (const redeemer of redeemers) {
    const budget = evaluatedBudget(evaluation, redeemer);
    const declared = redeemer.executionUnits;
    if (declared.memory < budget.memory || declared.steps < budget.steps) {
      throw new EvaluationFailedError(
        `Redeemer ${redeemer.purpose}#${redeemer.index} declares ${declared.memory} memory and ${declared.steps} steps, below the ${budget.memory} memory and ${budget.steps} steps its script needs`,
      );
    }
  }
};

/**
 * The languages the script data hash of the balanced transaction covers, as
 * the ledger counts them: every Plutus script it attaches, and a script the
 * batch provides otherwise only when one of its redeemers runs it.
 *
 * @param tx - The balanced transaction, with its redeemers at their final index.
 * @param guards - The guards of the balanced transaction, in their order.
 * @param provided - The UTxOs the balanced transaction spends, with the
 *   UTxOs and sub transactions of the supplied batch.
 * @returns The languages, each once.
 */
const usedLanguages = (
  tx: Cardano.Tx,
  guards: ReadonlyMap<string, Cardano.Credential>,
  {
    spent,
    referenceUtxos,
    batchUtxos,
    subTransactions,
    createdScripts,
  }: Pick<
    SuppliedBatch,
    'batchUtxos' | 'createdScripts' | 'referenceUtxos' | 'subTransactions'
  > & { spent: Cardano.Utxo[] },
): Cardano.PlutusLanguageVersion[] => {
  const redeemers = tx.witness.redeemers ?? [];
  const purposes = scriptPurposes(
    {
      spendRedeemers: new Map(),
      mintRedeemers: new Map(),
      certificates: tx.body.certificates ?? [],
      certificateRedeemers: new Map(),
      withdrawalRedeemers: new Map(),
      guards,
      guardRedeemers: new Map(),
    },
    tx.body,
    spent,
  );
  const redeemed = new Set(
    purposes
      .filter(({ purpose, index }) =>
        redeemers.some(
          redeemer => redeemer.purpose === purpose && redeemer.index === index,
        ),
      )
      .map(({ scriptHash }) => scriptHash),
  );
  return scriptDataLanguages(
    tx.witness.scripts ?? [],
    [
      ...carriedPlutusScripts([...spent, ...referenceUtxos, ...batchUtxos]),
      ...subTransactions.flatMap(subTransaction =>
        (subTransaction.witnessSet().toCore().scripts ?? []).filter(
          Cardano.isPlutusScript,
        ),
      ),
      ...createdScripts.filter(Cardano.isPlutusScript),
    ],
    redeemed,
  );
};

/**
 * Maps a failure of input selection, of collateral selection, of the
 * balancing loop or of the fee correction to the reason the transaction
 * cannot be balanced. Any other failure is returned as it is.
 *
 * @param error - What a balancing step threw.
 * @returns The error to throw in its place.
 */
const asCannotBalanceError = (error: unknown): unknown => {
  if (error instanceof InputSelectionError) {
    return new CannotBalanceError(
      error.failure === InputSelectionFailure.BalanceInsufficient
        ? 'insufficientFunds'
        : 'minimumUtxoValue',
      error.message,
      error,
    );
  }
  if (error instanceof InsufficientCollateralError) {
    return new CannotBalanceError('collateral', error.message, error);
  }
  if (error instanceof ChangeBelowMinimumError) {
    return new CannotBalanceError('minimumUtxoValue', error.message, error);
  }
  if (error instanceof BalancingExhaustedError) {
    return new CannotBalanceError('balancingExhausted', error.message, error);
  }
  if (error instanceof EvaluatedFeeShortfallError) {
    return new CannotBalanceError('feeShortfall', error.message, error);
  }
  return error;
};

/**
 * Balances the supplied batch around what it carries: it selects inputs,
 * adds change, posts collateral when the batch runs scripts and the
 * template posts none, evaluates the scripts and prices the fee. When the
 * template posts the wallet's UTxOs as collateral, their total and return
 * are derived as for collateral the wallet posts itself, whatever amounts
 * the template states.
 *
 * @param batch - The supplied batch.
 * @param topLevel - The guards the balanced transaction carries, and
 *   whether they hold more than the template's.
 * @param params - The wallet's UTxOs, policy and evaluator.
 * @returns The balanced transaction and the UTxOs that resolve its inputs
 *   and collateral inputs.
 */
const balanceBatch = async (
  batch: SuppliedBatch,
  {
    guards,
    isExtended,
  }: { guards: Map<string, Cardano.Credential>; isExtended: boolean },
  {
    availableUtxos,
    collateralUtxos,
    changeAddress,
    protocolParameters,
    coinSelector,
    txEvaluator,
    costModels,
    isOwnKeyHash,
    registeredPools,
  }: BalanceSuppliedTransactionParams,
): Promise<{ tx: Cardano.Tx; resolvedInputs: Cardano.Utxo[] }> => {
  const { template, subTransactions, spentUtxos, referenceUtxos, batchUtxos } =
    batch;
  const suppliedRedeemers = template.witness.redeemers ?? [];
  const datums = template.witness.datums ?? [];
  const isPostingCollateral = shouldPostCollateral(batch);
  const seed = seedExecutionUnits(subTransactions);
  const subTransactionWitnessBytes = subTransactionOwnWitnessBytes(
    batch,
    isOwnKeyHash,
  );

  const body: Cardano.TxBody = { ...template.body, fee: 0n };
  if (isExtended) {
    if (body.guards) body.guards = [...guards.values()];
    else applyGuards(body, guards);
  }
  if (template.auxiliaryData) {
    body.auxiliaryDataHash = auxiliaryDataHash(template.auxiliaryData);
  }
  if (
    (suppliedRedeemers.length > 0 || datums.length > 0) &&
    !body.scriptIntegrityHash
  ) {
    body.scriptIntegrityHash = DUMMY_SCRIPT_INTEGRITY_HASH;
  }

  const isUsedByBatch = ([txIn]: Cardano.Utxo): boolean =>
    findUtxo(batchUtxos, txIn) !== undefined;
  const returnParams = { returnAddress: changeAddress, protocolParameters };
  const isDerivingSuppliedCollateral = postsOwnCollateral(batch, {
    availableUtxos,
    collateralUtxos,
    isOwnKeyHash,
  });
  const shouldReserveCollateral =
    isPostingCollateral && batch.collateralUtxos.length === 0;
  let reservedCollateral: Cardano.Utxo[] = [];
  if (shouldReserveCollateral || isDerivingSuppliedCollateral) {
    const coverageTarget = batchCollateralTarget(batch, protocolParameters);
    if (shouldReserveCollateral) {
      reservedCollateral = selectCollateralInputs(
        (collateralUtxos ?? availableUtxos).filter(
          utxo => !isUsedByBatch(utxo),
        ),
        coverageTarget,
        { ...returnParams, shouldAbsorbRemainder: true },
      );
      body.collaterals = reservedCollateral.map(toTxIn);
    }
    assertCollateralReturnCarriesNoScript(batch, protocolParameters);
    Object.assign(body, {
      collateralReturn: undefined,
      ...buildCollateralFields(
        shouldReserveCollateral ? reservedCollateral : batch.collateralUtxos,
        coverageTarget,
        returnParams,
      ),
    });
  }
  const postedCollateral =
    reservedCollateral.length > 0 ? reservedCollateral : batch.collateralUtxos;

  const { tx: balancedTx, selection } = balanceTransaction({
    unbalancedTx: {
      ...template,
      body,
      witness: {
        ...template.witness,
        signatures: new Map(),
        bootstrap: undefined,
        ...(suppliedRedeemers.length > 0 && {
          redeemers: seedRedeemers(suppliedRedeemers, seed),
        }),
      },
    },
    availableUtxo: availableUtxos.filter(
      utxo =>
        !isUsedByBatch(utxo) &&
        !findUtxo(spentUtxos, utxo[0]) &&
        !findUtxo(referenceUtxos, utxo[0]),
    ),
    preSelectedUtxo: spentUtxos,
    collateralUtxos: postedCollateral.length > 0 ? postedCollateral : undefined,
    referenceUtxos,
    subTransactions,
    subTransactionUtxos: batchUtxos,
    subTransactionWitnessBytes,
    registeredPools,
    protocolParameters,
    coinSelector,
    fallbackCoinSelector:
      coinSelector instanceof LargeFirstCoinSelector
        ? undefined
        : new LargeFirstCoinSelector(),
    changeAddress,
  });
  const resolvedInputs = [...selection, ...postedCollateral];

  const redeemers = reindexSpendRedeemers(
    suppliedRedeemers,
    template.body.inputs,
    balancedTx.body.inputs,
  );
  const txForEvaluation: Cardano.Tx = {
    ...balancedTx,
    witness: {
      ...balancedTx.witness,
      ...(redeemers.length > 0 && { redeemers }),
    },
  };
  if (!isPostingCollateral) {
    const scriptIntegrityHash = computeConwayScriptDataHash({
      costModels,
      usedLanguages: [],
      redeemers: [],
      datums,
    });
    return {
      tx: scriptIntegrityHash
        ? { ...balancedTx, body: { ...balancedTx.body, scriptIntegrityHash } }
        : balancedTx,
      resolvedInputs,
    };
  }

  const evaluatedInputs: Cardano.Utxo[] = [];
  for (const utxo of [...selection, ...referenceUtxos, ...batchUtxos]) {
    if (!findUtxo(evaluatedInputs, utxo[0])) evaluatedInputs.push(utxo);
  }
  const evaluation = await evaluateBatch(txEvaluator, {
    tx: txForEvaluation,
    resolvedInputs: evaluatedInputs,
    serializedTx: serializeTransaction(txForEvaluation, subTransactions),
  });
  const evaluatedRedeemers = redeemers.map(redeemer => ({
    ...redeemer,
    executionUnits: evaluatedBudget(evaluation, redeemer),
  }));
  const scriptIntegrityHash =
    computeConwayScriptDataHash({
      costModels,
      usedLanguages: usedLanguages(txForEvaluation, guards, {
        ...batch,
        spent: selection,
      }),
      redeemers: evaluatedRedeemers,
      datums,
    }) ?? balancedTx.body.scriptIntegrityHash;

  const { collaterals, collateralReturn, totalCollateral } = balancedTx.body;
  const deriveCollateralFields = (
    fee: Cardano.Lovelace,
  ): CollateralBodyFields => {
    if (reservedCollateral.length > 0) {
      return collateralFieldsForFee(fee, reservedCollateral, returnParams);
    }
    if (isDerivingSuppliedCollateral) {
      return {
        collaterals,
        ...buildCollateralFields(
          batch.collateralUtxos,
          collateralForFee(fee, protocolParameters),
          returnParams,
        ),
      };
    }
    return { collaterals, collateralReturn, totalCollateral };
  };
  const { outputs, fee, collateralFields } = correctFeeAfterEvaluation({
    balancedTx,
    evaluatedRedeemers,
    resolvedInputs: [...resolvedInputs, ...referenceUtxos, ...batchUtxos],
    protocolParameters,
    changeAddress,
    scriptIntegrityHash,
    deriveCollateralFields,
    subTransactions,
    subTransactionWitnessBytes,
    firstChangeIndex: template.body.outputs.length,
    shouldKeepEarlierOutputs: true,
  });

  return {
    tx: {
      ...balancedTx,
      body: {
        ...balancedTx.body,
        fee,
        outputs,
        scriptIntegrityHash,
        collateralReturn: undefined,
        ...collateralFields,
      },
      witness: {
        ...balancedTx.witness,
        ...(evaluatedRedeemers.length > 0 && {
          redeemers: evaluatedRedeemers,
        }),
      },
    },
    resolvedInputs,
  };
};

/**
 * Completes a transaction another party supplied: a top level transaction
 * that may lack funding, fee and collateral, or bare sub transactions to
 * wrap in a new top level transaction.
 *
 * Everything supplied is preserved: inputs, outputs and their order,
 * collateral, mint, certificates, withdrawals, votes, proposals, reference
 * inputs, guards, validity interval, metadata, datums, scripts and redeemer
 * data. Around it the wallet adds inputs, change after the supplied outputs,
 * the fee and, when the batch runs scripts and none is posted, collateral
 * inputs with their return and total. A sub transaction is never modified
 * and is written back byte for byte.
 *
 * Collateral the supplied transaction posts is kept as supplied unless it
 * holds a UTxO of the wallet: one among `availableUtxos` or
 * `collateralUtxos`, or at an address whose payment credential is a key of
 * the wallet. The wallet's collateral must return to the wallet: a
 * collateral return that pays another address is refused, as are more
 * collateral inputs than the protocol allows, and the total and the return
 * are derived for the final fee, every supplied collateral input kept and
 * the amounts the supplied transaction states ignored.
 *
 * - The required top-level guards of every sub transaction, and of the
 *   supplied top level transaction, are added to the top-level guards.
 * - Spend redeemers are moved to the index of their input in the balanced
 *   input set; the execution units of every top-level redeemer are
 *   evaluated and the script data hash computed again.
 * - A wallet UTxO a sub transaction spends or references is never selected.
 * - A supplied top level transaction that is already balanced, and needs no
 *   guard added, is returned as supplied, with `isBodyChanged` false. Its
 *   scripts are still evaluated, and every redeemer must declare at least
 *   the execution units measured for it. As nothing in it can be corrected,
 *   it is refused when it posts the wallet's UTxOs as collateral with a
 *   return to another address, with a total collateral that differs from
 *   its collateral inputs less the collateral return, or with more at stake
 *   than the larger of the collateral the ledger could require of the batch
 *   and 5 ADA: its total collateral or, when it states none, its collateral
 *   inputs less the collateral return.
 * - Witnesses of the wallet's own keys on a top level transaction that needs
 *   balancing are dropped, as balancing invalidates them.
 *
 * The balanced transaction is written in the canonical form the builder
 * writes, so the auxiliary data hash is computed again over the metadata as
 * written.
 *
 * The fee is priced at the maximum execution units per transaction before
 * the scripts are evaluated, and the saving is returned to the change the
 * wallet adds. When the supplied outputs leave no change, there is nowhere
 * to return it and the fee stays at the priced one, above the minimum by at
 * most the cost of those maximum execution units.
 *
 * @param params - See {@link BalanceSuppliedTransactionParams}.
 * @returns The balanced top level transaction, unsigned unless it was
 *   returned as supplied, and whether its body changed.
 * @throws `InvalidSuppliedTransactionError` When the CBOR has none of the
 *   accepted forms, two levels of the batch spend the same input, or a spend
 *   redeemer points at no input.
 * @throws `UnresolvedInputError` When an input of the batch is not resolved.
 * @throws `UnsatisfiedGuardError` When a required top-level guard is a
 *   Plutus script without its script or guarding redeemer.
 * @throws `BodyLockedError` When the transaction needs balancing and
 *   carries a witness of a key the wallet does not control.
 * @throws `CannotBalanceError` With the reason, see
 *   {@link CannotBalanceReason}: `insufficientFunds` when the wallet's UTxOs
 *   cannot fund the transaction; `minimumUtxoValue` when a supplied output
 *   or the change falls below its minimum UTxO value; `outputValueSize`
 *   when the value of a supplied output is above the maximum value size;
 *   `transactionSize` when the transaction, balanced here or supplied
 *   balanced, exceeds the maximum size once signed; `collateral`
 *   when the wallet cannot post the collateral, or its collateral is
 *   supplied with a return to another address, among more collateral inputs
 *   than the maximum or, on a transaction that is already balanced, with
 *   a total collateral that differs from its collateral inputs less the
 *   collateral return or with more at stake than the ledger could require,
 *   or when collateral kept as supplied returns other native tokens than
 *   its collateral inputs hold;
 *   `unsupportedRedeemer` for a voting or proposing redeemer;
 *   `feeShortfall` when the scripts measure above the execution units the
 *   fee was priced for; `balancingExhausted` when the fee and the selection
 *   do not settle.
 * @throws `EvaluationFailedError` When evaluating the scripts fails or
 *   skips a redeemer of the top level transaction, or a redeemer of a
 *   transaction returned as supplied declares less than was measured.
 * @throws `MissingCostModelError` When the transaction needs balancing and
 *   runs a Plutus script of a language `costModels` has no cost model for.
 */
export const balanceSuppliedTransaction = async (
  params: BalanceSuppliedTransactionParams,
): Promise<BalancedSuppliedTransaction> => {
  const {
    cbor,
    availableUtxos,
    collateralUtxos = [],
    resolvedUtxos = [],
    protocolParameters,
  } = params;
  setInConwayEra(true);
  const supplied = decodeSuppliedTransaction(cbor as HexCbor);
  const { form } = supplied;
  const batch = resolveBatch(
    templateOf(supplied),
    [...availableUtxos, ...collateralUtxos, ...resolvedUtxos],
    protocolParameters,
  );
  const { template, subTransactions } = batch;
  const { guards, required, isExtended } = topLevelGuards(batch);
  assertPlutusGuardsSatisfied(batch, guards, required);
  assertOutputsWithinLimits(batch, protocolParameters);

  if (
    supplied.form === 'transaction' &&
    !isExtended &&
    isAlreadyBalanced(supplied.transaction, batch, params)
  ) {
    assertStatedCollateralMatches(batch);
    assertOwnCollateralLimited(batch, params);
    assertWithinMaxSize(
      suppliedSizeOnceSigned(supplied.transaction, batch, params.isOwnKeyHash),
      protocolParameters,
    );
    if (shouldPostCollateral(batch)) {
      const evaluation = await evaluateBatch(params.txEvaluator, {
        tx: template,
        resolvedInputs: [
          ...batch.spentUtxos,
          ...batch.referenceUtxos,
          ...batch.batchUtxos,
        ],
        serializedTx: supplied.transaction,
      });
      assertDeclaredUnitsCover(template.witness.redeemers ?? [], evaluation);
    }
    return { transaction: supplied.transaction, form, isBodyChanged: false };
  }

  assertBodyUnlocked(template.witness, params.isOwnKeyHash);
  assertOwnCollateralAcceptable(batch, params);
  if (!postsOwnCollateral(batch, params)) assertStatedCollateralMatches(batch);
  assertSupportedRedeemers(template.witness.redeemers ?? []);

  let balanced: Awaited<ReturnType<typeof balanceBatch>>;
  try {
    balanced = await balanceBatch(batch, { guards, isExtended }, params);
  } catch (error) {
    throw asCannotBalanceError(error);
  }
  if (
    shouldPostCollateral(batch) &&
    !isCollateralSufficient(
      (balanced.tx.body.collaterals ?? []).map(txIn => {
        const utxo = findUtxo(balanced.resolvedInputs, txIn);
        if (!utxo) throw new UnresolvedInputError(txIn);
        return utxo;
      }),
      balanced.tx.body,
      protocolParameters,
    )
  ) {
    throw new CannotBalanceError(
      'collateral',
      `The collateral of the supplied transaction does not cover the ${balanced.tx.body.fee} lovelace fee of the balanced transaction`,
    );
  }
  const transaction = serializeTransaction(balanced.tx, subTransactions);
  assertWithinMaxSize(
    estimateSignedTxSize(transaction, [
      ...balanced.resolvedInputs,
      ...batch.referenceUtxos,
      ...batch.batchUtxos,
    ]) + subTransactionOwnWitnessBytes(batch, params.isOwnKeyHash),
    protocolParameters,
  );
  return { transaction, form, isBodyChanged: true };
};
