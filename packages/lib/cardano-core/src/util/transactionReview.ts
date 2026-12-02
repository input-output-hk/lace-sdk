import { blake2b } from '@lace-lib/cardano-crypto';
import { BigIntMath, InvalidArgumentError } from '@lace-lib/cardano-util';

import { subtractTokenMaps } from '../Asset/util';
import {
  Address,
  CertificateType,
  CredentialType,
  PoolId,
  RewardAccount,
  VoterType,
} from '../Cardano';
import { computeImplicitCoin } from '../Cardano/util';
import { PlutusData } from '../Serialization/PlutusData';
import { Transaction } from '../Serialization/Transaction';

import { coalesceValueQuantities } from './coalesceValueQuantities';
import {
  createBatchInputResolver,
  toMergedBatchView,
} from './dijkstraBatchUtil';
import { subtractValueQuantities } from './subtractValueQuantities';
import { getCollateral, isPhase2Failure } from './transactionSummaryInspector';
import { resolveInputs } from './txInspector';

import type { ResolutionResult } from './txInspector';
import type * as Cardano from '../Cardano';
import type * as Crypto from '@lace-lib/cardano-crypto';
import type { HexBlob } from '@lace-lib/cardano-util';

/** What the reviewing wallet owns. Own means the account that signs the request. */
export interface TransactionReviewOwnership {
  /** Payment addresses of the signing account. */
  ownAddresses: Cardano.PaymentAddress[];
  /** Reward accounts of the signing account. */
  ownRewardAccounts: Cardano.RewardAccount[];
  /** Payment and stake key hashes the signing account can witness with. */
  ownKeyHashes: Crypto.Ed25519KeyHashHex[];
}

/** What the transaction review needs besides the transaction. */
export interface TransactionReviewArgs extends TransactionReviewOwnership {
  /**
   * Resolves the inputs produced outside the transaction. Inputs that spend an output of another
   * level of the same batch resolve against the batch itself. The review waits for it without a
   * timeout, so the caller bounds how long it may take.
   */
  inputResolver: Cardano.InputResolver;
  /** Deposit amounts of the certificates that do not carry their own. */
  protocolParameters: Pick<
    Cardano.ProtocolParameters,
    'poolDeposit' | 'stakeKeyDeposit'
  >;
  /**
   * The DRep key of the signing account. It witnesses the certificates of this DRep and its
   * votes only: a guard or a required signer with this hash is not an own key. It also limits the
   * DRep deposits counted to the ones of this DRep. The DRep deposits of every DRep are counted
   * when omitted.
   */
  dRepKeyHash?: Crypto.Ed25519KeyHashHex;
}

/** A net change of value. Positive quantities are gained, negative ones are lost. */
export interface TransactionReviewValue {
  coins: Cardano.Lovelace;
  /** Net asset quantities. Assets whose quantity does not change are left out. */
  assets: Cardano.TokenMap;
}

/** Coin moved into or out of the account behind a reward account. */
export interface TransactionReviewAccountAmount {
  rewardAccount: Cardano.RewardAccount;
  amount: Cardano.Lovelace;
  /** True when the account belongs to the reviewing wallet. */
  isOwn: boolean;
}

/** A credential that must approve a level of the transaction. */
export interface TransactionReviewGuard {
  kind: 'key' | 'script';
  hash: Crypto.Hash28ByteBase16;
  /** True when the reviewing wallet holds the key. Always false for a script. */
  isOwn: boolean;
}

/** A key that must sign a level that carries no guards. */
export interface TransactionReviewRequiredSigner
  extends TransactionReviewGuard {
  kind: 'key';
}

/** A guard a subtransaction demands from the top-level transaction that wraps it. */
export interface TransactionReviewRequiredTopLevelGuard
  extends TransactionReviewGuard {
  /** CBOR of the data the top-level transaction must supply the guard with, when it asks for any. */
  dataCbor?: HexBlob;
}

/** A required balance of the account behind a reward account. */
export interface TransactionReviewAccountBalanceInterval {
  rewardAccount: Cardano.RewardAccount;
  /** True when the account belongs to the reviewing wallet. */
  isOwn: boolean;
  /**
   * The lower bound is inclusive and the upper bound is exclusive. An exact balance is set alone.
   */
  interval: Cardano.AccountBalanceInterval;
}

/** What a review shows for one level of a transaction: the top level or a subtransaction. */
export interface TransactionReviewLevel {
  /**
   * Net value each address pays in this level, as negative quantities. Only resolved inputs
   * count.
   */
  fromAddresses: Map<Cardano.PaymentAddress, Cardano.Value>;
  /** Net value each address receives in this level. */
  toAddresses: Map<Cardano.PaymentAddress, Cardano.Value>;
  directDeposits: TransactionReviewAccountAmount[];
  withdrawals: TransactionReviewAccountAmount[];
  /** Credentials that must approve this level. */
  guards: TransactionReviewGuard[];
  /**
   * Keys that must sign this level. Empty when the level carries guards, which then list those
   * keys.
   */
  requiredSigners: TransactionReviewRequiredSigner[];
  requiredTopLevelGuards: TransactionReviewRequiredTopLevelGuard[];
  /**
   * Required balances, checked before this level's own certificates, withdrawals and direct
   * deposits. A subtransaction's are checked after the earlier subtransactions have run and the
   * top level's after all of them. The top level of a transaction without subtransactions also
   * lists its starting balances here, which are then checked against the same state.
   */
  accountBalanceIntervals: TransactionReviewAccountBalanceInterval[];
  /** First slot this level is valid in. */
  validityIntervalStart?: Cardano.Slot;
  /** Slot from which this level is no longer valid. */
  ttl?: Cardano.Slot;
  /**
   * Net change of the wallet from this level alone: what its addresses receive plus direct
   * deposits into its accounts, minus what its addresses spend and its accounts withdraw. It
   * describes the level as declared: a transaction marked as failing script validation moves
   * none of it.
   */
  ownChange: TransactionReviewValue;
}

/** The top level of a reviewed transaction. */
export interface TransactionReviewTopLevel extends TransactionReviewLevel {
  /**
   * Required balances checked against the accounts as they are before any subtransaction runs.
   * Empty for a transaction without subtransactions, whose starting balances are listed with
   * its other required balances.
   */
  startingAccountBalanceIntervals: TransactionReviewAccountBalanceInterval[];
  /** Fee of the whole batch. */
  fee: Cardano.Lovelace;
  /** Own coin forfeited when the transaction fails script validation. */
  collateral: Cardano.Lovelace;
  /**
   * Deposits the wallet pays across every level: the ones of the certificates that register an
   * own reward account, a pool owned by an own reward account or a DRep, and the ones of every
   * proposal. A DRep counts when it is the wallet's own, or any DRep when the wallet names none.
   */
  deposit: Cardano.Lovelace;
  /**
   * Deposits the wallet gets back across every level: the ones of the certificates that
   * unregister an own reward account, retire a pool keyed by an own reward account or unregister
   * a DRep. A DRep counts when it is the wallet's own, or any DRep when the wallet names none.
   */
  returnedDeposit: Cardano.Lovelace;
}

/** A subtransaction of a reviewed batch. */
export interface TransactionReviewSubTransaction
  extends TransactionReviewLevel {
  /** Hash of the subtransaction body bytes. */
  id: Cardano.TransactionId;
  /**
   * True when the wallet still has to add a witness of its own to this subtransaction, or may
   * have to because one of its inputs did not resolve. False once the subtransaction carries a
   * vkey witness of every own key it needs. Native scripts that require an own key are not
   * looked at.
   */
  needsOwnSignature: boolean;
}

/** Everything a review surface shows the user for a transaction. */
export interface TransactionReview {
  /**
   * Net change of the wallet across the top level and every subtransaction. A direct deposit
   * into an own account and a withdrawal from an own account are neutral. When the transaction
   * is marked as failing script validation, or chain history reports that it spent its
   * collateral, it is what the collateral moves alone: the collateral return paid to the wallet
   * less the wallet's own collateral inputs, in coin and assets, and no longer the sum of the
   * changes each level declares.
   */
  total: TransactionReviewValue;
  topLevel: TransactionReviewTopLevel;
  /** The subtransactions in batch order. */
  subTransactions: TransactionReviewSubTransaction[];
  /** Inputs of any level that could not be resolved. Their value is missing from the amounts. */
  unresolvedInputs: Cardano.TxIn[];
}

/** The body of a level: the top-level transaction or a subtransaction. */
type LevelBody = Cardano.SubTransactionBody | Cardano.TxBody;

/** The byte length of a key hash. */
const KEY_HASH_LENGTH = 28;

/** A subtransaction with the hash of its body bytes. */
type IdentifiedSubTransaction = Cardano.SubTransaction & {
  id: Cardano.TransactionId;
};

/** Value by the address that pays or receives it. */
type AddressValueMap = Map<Cardano.PaymentAddress, Cardano.Value>;

/**
 * Sums the values held at each address.
 *
 * @param entries The values with the address that holds them.
 * @returns The total value by address.
 */
const sumByAddress = (
  entries: { address: Cardano.PaymentAddress; value: Cardano.Value }[],
): AddressValueMap => {
  const valuesByAddress = new Map<Cardano.PaymentAddress, Cardano.Value[]>();
  for (const { address, value } of entries)
    valuesByAddress.set(address, [
      ...(valuesByAddress.get(address) ?? []),
      value,
    ]);
  return new Map(
    [...valuesByAddress].map(([address, values]) => [
      address,
      coalesceValueQuantities(values),
    ]),
  );
};

/**
 * Keeps the quantities of one sign from a net value.
 *
 * @param value The net value.
 * @param isKept Tells whether a quantity is kept.
 * @returns The kept part, or undefined when nothing is kept.
 */
const pickQuantities = (
  value: Cardano.Value,
  isKept: (quantity: bigint) => boolean,
): Cardano.Value | undefined => {
  const assets = new Map(
    [...(value.assets ?? [])].filter(([, quantity]) => isKept(quantity)),
  );
  const coins = isKept(value.coins) ? value.coins : 0n;
  return coins === 0n && assets.size === 0 ? undefined : { assets, coins };
};

/**
 * Splits the value movement of a level into what each address pays and what each address
 * receives, net of what the same address both spends and receives.
 *
 * @param resolvedInputs The resolved inputs of the level.
 * @param outputs The outputs of the level.
 * @returns The paying addresses with negative quantities and the receiving addresses.
 */
const inspectAddresses = (
  resolvedInputs: ResolutionResult['resolvedInputs'],
  outputs: Cardano.TxOut[],
): Pick<TransactionReviewLevel, 'fromAddresses' | 'toAddresses'> => {
  const inputsByAddress = sumByAddress(resolvedInputs);
  const outputsByAddress = sumByAddress(outputs);
  const fromAddresses: AddressValueMap = new Map();
  const toAddresses: AddressValueMap = new Map();

  for (const address of new Set([
    ...inputsByAddress.keys(),
    ...outputsByAddress.keys(),
  ])) {
    const difference = subtractValueQuantities([
      outputsByAddress.get(address) ?? { coins: 0n },
      inputsByAddress.get(address) ?? { coins: 0n },
    ]);
    const paid = pickQuantities(difference, quantity => quantity < 0n);
    const received = pickQuantities(difference, quantity => quantity > 0n);
    if (paid) fromAddresses.set(address, paid);
    if (received) toAddresses.set(address, received);
  }

  return { fromAddresses, toAddresses };
};

/**
 * Maps direct deposits or withdrawals to review entries.
 *
 * @param entries The direct deposits or withdrawals of a level.
 * @param ownership What the wallet owns.
 * @returns One entry per account movement.
 */
const toAccountAmounts = (
  entries: Cardano.Withdrawal[] | undefined,
  { ownRewardAccounts }: TransactionReviewOwnership,
): TransactionReviewAccountAmount[] =>
  (entries ?? []).map(({ quantity, stakeAddress }) => ({
    amount: quantity,
    isOwn: ownRewardAccounts.includes(stakeAddress),
    rewardAccount: stakeAddress,
  }));

/**
 * Sums the coin moved into or out of the wallet's own accounts.
 *
 * @param amounts The account movements.
 * @returns The total of the own ones.
 */
const sumOwnAmounts = (
  amounts: TransactionReviewAccountAmount[],
): Cardano.Lovelace =>
  BigIntMath.sum(
    amounts.filter(({ isOwn }) => isOwn).map(({ amount }) => amount),
  );

/**
 * Tells whether a credential hash is a key the wallet can witness with.
 *
 * @param hash The credential hash.
 * @param ownership What the wallet owns.
 * @returns True when the hash is an own key hash.
 */
const isOwnKeyHash = (
  hash: string,
  { ownKeyHashes }: TransactionReviewOwnership,
): boolean => ownKeyHashes.some(ownKeyHash => ownKeyHash === hash);

/**
 * Maps a guard credential to a review entry.
 *
 * @param credential The guard credential.
 * @param ownership What the wallet owns.
 * @returns The guard entry.
 */
const toGuard = (
  { hash, type }: Cardano.Credential,
  ownership: TransactionReviewOwnership,
): TransactionReviewGuard =>
  type === CredentialType.KeyHash
    ? { hash, isOwn: isOwnKeyHash(hash, ownership), kind: 'key' }
    : { hash, isOwn: false, kind: 'script' };

/**
 * Lists the required signers of a level. A level with guards has none of its own: its required
 * signers are only a view of the key guards.
 *
 * @param body The body of the level.
 * @param ownership What the wallet owns.
 * @returns The required signers, empty when the level carries guards.
 */
const toRequiredSigners = (
  body: LevelBody,
  ownership: TransactionReviewOwnership,
): TransactionReviewRequiredSigner[] =>
  body.guards
    ? []
    : (body.requiredExtraSignatures ?? []).map(keyHash => ({
        hash: keyHash as unknown as Crypto.Hash28ByteBase16,
        isOwn: isOwnKeyHash(keyHash, ownership),
        kind: 'key',
      }));

/**
 * Lists the guards a level demands from the top-level transaction.
 *
 * @param body The body of the level.
 * @param ownership What the wallet owns.
 * @returns The required top-level guards, each with its data when it asks for any.
 */
const toRequiredTopLevelGuards = (
  body: LevelBody,
  ownership: TransactionReviewOwnership,
): TransactionReviewRequiredTopLevelGuard[] =>
  (body.requiredTopLevelGuards ?? []).map(({ credential, datum }) => ({
    ...toGuard(credential, ownership),
    ...(datum === null
      ? {}
      : { dataCbor: PlutusData.fromCore(datum).toCbor() }),
  }));

/**
 * Maps account balance intervals to review entries.
 *
 * @param entries The account balance intervals.
 * @param ownership What the wallet owns.
 * @returns One entry per required balance.
 */
const toAccountBalanceIntervals = (
  entries: Cardano.AccountBalanceIntervalEntry[] | undefined,
  { ownRewardAccounts }: TransactionReviewOwnership,
): TransactionReviewAccountBalanceInterval[] =>
  (entries ?? []).map(({ interval, rewardAccount }) => ({
    interval,
    isOwn: ownRewardAccounts.includes(rewardAccount),
    rewardAccount,
  }));

/**
 * Computes the net change of the wallet from a set of value movements. Own direct deposits are
 * added back and own withdrawals subtracted, so coin moved between the wallet's addresses and
 * its own accounts reads as no change.
 *
 * @param resolvedInputs The resolved inputs spent.
 * @param outputs The outputs paid.
 * @param directDeposits The direct deposits made.
 * @param withdrawals The withdrawals made.
 * @param ownership What the wallet owns.
 * @returns The net change of the wallet.
 */
const computeOwnChange = (
  resolvedInputs: ResolutionResult['resolvedInputs'],
  outputs: Cardano.TxOut[],
  directDeposits: TransactionReviewAccountAmount[],
  withdrawals: TransactionReviewAccountAmount[],
  { ownAddresses }: TransactionReviewOwnership,
): TransactionReviewValue => {
  const isOwn = ({ address }: { address: Cardano.PaymentAddress }) =>
    ownAddresses.includes(address);
  const received = coalesceValueQuantities(
    outputs.filter(isOwn).map(({ value }) => value),
  );
  const spent = coalesceValueQuantities(
    resolvedInputs.filter(isOwn).map(({ value }) => value),
  );
  return {
    assets: subtractTokenMaps([received.assets, spent.assets]) ?? new Map(),
    coins:
      received.coins +
      sumOwnAmounts(directDeposits) -
      (spent.coins + sumOwnAmounts(withdrawals)),
  };
};

/**
 * Gets the hashes of the keys that must witness a certificate. Credentials that are scripts
 * count too: a key hash never equals a script hash, so they match no key.
 *
 * @param certificate The certificate.
 * @returns The hashes of the credentials the certificate is issued for.
 */
const certificateCredentialHashes = (
  certificate: Cardano.Certificate,
): string[] => {
  if (certificate.__typename === CertificateType.PoolRegistration)
    return [
      PoolId.toKeyHash(certificate.poolParameters.id),
      ...certificate.poolParameters.owners.map(RewardAccount.toHash),
    ];
  if (certificate.__typename === CertificateType.PoolRetirement)
    return [PoolId.toKeyHash(certificate.poolId)];
  return [
    'stakeCredential' in certificate ? certificate.stakeCredential : undefined,
    'coldCredential' in certificate ? certificate.coldCredential : undefined,
    'dRepCredential' in certificate ? certificate.dRepCredential : undefined,
  ].flatMap(credential => (credential ? [credential.hash] : []));
};

/**
 * Tells whether spending an input needs a witness of the wallet: the input is at an own address
 * or its payment credential is an own key.
 *
 * @param address The address of the output the input spends.
 * @param ownership What the wallet owns.
 * @returns True when the wallet witnesses the input.
 */
const isOwnInput = (
  address: Cardano.PaymentAddress,
  ownership: TransactionReviewOwnership,
): boolean => {
  if (ownership.ownAddresses.includes(address)) return true;
  const paymentCredential = Address.fromString(address)?.getProps().paymentPart;
  return !!paymentCredential && isOwnKeyHash(paymentCredential.hash, ownership);
};

/**
 * Tells whether a level needs a witness of the wallet's DRep key: it carries a certificate of
 * that DRep or a vote cast by it. The DRep key witnesses nothing else.
 *
 * @param body The body of the level.
 * @param dRepKeyHash The DRep key of the signing account, when it has one.
 * @returns True when the DRep key must witness the level.
 */
const isOwnDRepSignatureNeeded = (
  { certificates, votingProcedures }: LevelBody,
  dRepKeyHash?: Crypto.Ed25519KeyHashHex,
): boolean => {
  if (!dRepKeyHash) return false;
  const isOwnDRep = ({ hash, type }: Cardano.Credential) =>
    type === CredentialType.KeyHash && (hash as string) === dRepKeyHash;
  return (
    (certificates ?? []).some(
      certificate =>
        'dRepCredential' in certificate &&
        isOwnDRep(certificate.dRepCredential),
    ) ||
    (votingProcedures ?? []).some(
      ({ voter }) =>
        voter.__typename === VoterType.dRepKeyHash &&
        isOwnDRep(voter.credential),
    )
  );
};

/**
 * Tells whether the wallet still has to add a witness of its own to a level. Its keys are the
 * payment keys of the own inputs the level spends, and an own key that is a guard, a required
 * signer, the key of a withdrawing account, the key a certificate is issued for or the key of a
 * voter, and the wallet's DRep key when the level carries a certificate or a vote of that DRep.
 * A key the level already carries a vkey witness of is not outstanding, so a subtransaction the
 * wallet signed before it was wrapped needs nothing more. The signatures are not verified.
 *
 * A level with an input that did not resolve, or with an own input no payment key can be read
 * from, needs a witness too, since the wallet cannot tell which key it takes.
 *
 * @param body The body of the level.
 * @param inputs The inputs of the level, resolved or not.
 * @param level The review entries of the level.
 * @param ownership What the wallet owns.
 * @param signatures The vkey witnesses the level carries.
 * @param dRepKeyHash The DRep key of the signing account, when it has one.
 * @returns True when a witness of the wallet is outstanding or cannot be ruled out.
 */
const isOwnSignatureNeeded = (
  body: LevelBody,
  { resolvedInputs, unresolvedInputs }: ResolutionResult,
  level: TransactionReviewLevel,
  ownership: TransactionReviewOwnership,
  signatures: Cardano.Signatures,
  dRepKeyHash?: Crypto.Ed25519KeyHashHex,
): boolean => {
  if (unresolvedInputs.length > 0) return true;
  const ownKeys = new Set<string>();
  for (const { address } of resolvedInputs) {
    if (!isOwnInput(address, ownership)) continue;
    const credential = Address.fromString(address)?.getProps().paymentPart;
    if (credential?.type !== CredentialType.KeyHash) return true;
    ownKeys.add(credential.hash);
  }
  for (const { hash, isOwn } of [...level.guards, ...level.requiredSigners]) {
    if (isOwn) ownKeys.add(hash);
  }
  for (const { isOwn, rewardAccount } of level.withdrawals) {
    const hash = RewardAccount.toHash(rewardAccount);
    if (isOwn || isOwnKeyHash(hash, ownership)) ownKeys.add(hash);
  }
  for (const hash of [
    ...(body.certificates ?? []).flatMap(certificateCredentialHashes),
    ...(body.votingProcedures ?? []).map(({ voter }) => voter.credential.hash),
  ]) {
    if (isOwnKeyHash(hash, ownership)) ownKeys.add(hash);
  }
  if (dRepKeyHash && isOwnDRepSignatureNeeded(body, dRepKeyHash)) {
    ownKeys.add(dRepKeyHash);
  }
  if (ownKeys.size === 0) return false;
  const witnessed = new Set<string>(
    [...signatures.keys()].map(publicKey =>
      blake2b.hash(publicKey, KEY_HASH_LENGTH),
    ),
  );
  return [...ownKeys].some(keyHash => !witnessed.has(keyHash));
};

/**
 * Builds the review of one level from its body alone.
 *
 * @param body The body of the level.
 * @param resolvedInputs The resolved inputs of the level.
 * @param ownership What the wallet owns.
 * @returns The review of the level.
 */
const inspectLevel = (
  body: LevelBody,
  resolvedInputs: ResolutionResult['resolvedInputs'],
  ownership: TransactionReviewOwnership,
): TransactionReviewLevel => {
  const directDeposits = toAccountAmounts(body.directDeposits, ownership);
  const withdrawals = toAccountAmounts(body.withdrawals, ownership);
  return {
    ...inspectAddresses(resolvedInputs, body.outputs),
    accountBalanceIntervals: toAccountBalanceIntervals(
      body.accountBalanceIntervals,
      ownership,
    ),
    directDeposits,
    guards: (body.guards ?? []).map(guard => toGuard(guard, ownership)),
    ownChange: computeOwnChange(
      resolvedInputs,
      body.outputs,
      directDeposits,
      withdrawals,
      ownership,
    ),
    requiredSigners: toRequiredSigners(body, ownership),
    requiredTopLevelGuards: toRequiredTopLevelGuards(body, ownership),
    ttl: body.validityInterval?.invalidHereafter,
    validityIntervalStart: body.validityInterval?.invalidBefore,
    withdrawals,
  };
};

/**
 * Decodes the transaction and gives every subtransaction its id, so that an input of one level
 * that spends an output of a subtransaction resolves within the batch. The ids of a serialized
 * transaction are hashed from the body bytes it carries. The subtransactions of a decoded
 * transaction must carry theirs, since a decoded body may not serialize to the same bytes again.
 *
 * @param tx The transaction, serialized or decoded.
 * @returns The decoded transaction with identified subtransactions, and the subtransactions.
 * @throws InvalidArgumentError When a subtransaction of a decoded transaction carries no id.
 */
const identifySubTransactions = (tx: Cardano.Tx | Transaction) => {
  const core = tx instanceof Transaction ? tx.toCore() : tx;
  const subTransactions: IdentifiedSubTransaction[] =
    tx instanceof Transaction
      ? (tx.body().subTransactions()?.values() ?? []).map(subTransaction => ({
          ...subTransaction.toCore(),
          id: subTransaction.getId(),
        }))
      : (tx.body.subTransactions ?? []).map(subTransaction => {
          const { id } = subTransaction as Partial<IdentifiedSubTransaction>;
          if (!id)
            throw new InvalidArgumentError(
              'tx',
              'A subtransaction of a decoded transaction must carry its id',
            );
          return { ...subTransaction, id };
        });
  const identifiedTx: Cardano.Tx =
    subTransactions.length > 0
      ? { ...core, body: { ...core.body, subTransactions } }
      : core;
  return { identifiedTx, subTransactions };
};

/**
 * Computes the deposits the wallet pays and gets back across the batch. Without own reward
 * accounts only the deposits that are not tied to one count: the ones of DReps and proposals.
 *
 * @param body The merged body of every level.
 * @param args The deposit parameters, the own reward accounts and the own DRep.
 * @returns The deposits paid and returned.
 */
const computeDeposits = (
  { certificates, proposalProcedures }: Cardano.TxBody,
  {
    dRepKeyHash,
    ownRewardAccounts,
    protocolParameters,
  }: Pick<
    TransactionReviewArgs,
    'dRepKeyHash' | 'ownRewardAccounts' | 'protocolParameters'
  >,
): Pick<TransactionReviewTopLevel, 'deposit' | 'returnedDeposit'> => {
  const { deposit, reclaimDeposit } = computeImplicitCoin(
    protocolParameters,
    {
      certificates:
        ownRewardAccounts.length > 0
          ? certificates
          : certificates?.filter(
              ({ __typename }) =>
                __typename === CertificateType.RegisterDelegateRepresentative ||
                __typename === CertificateType.UnregisterDelegateRepresentative,
            ),
      proposalProcedures,
    },
    ownRewardAccounts,
    dRepKeyHash,
  );
  return { deposit: deposit ?? 0n, returnedDeposit: reclaimDeposit ?? 0n };
};

/**
 * Turns a transaction into the amounts and entries a user reviews before signing it. A batch is
 * reviewed level by level, the top level and each subtransaction, with a total across all of
 * them. The fee, the collateral and the deposits belong to the top level, which pays them for
 * the whole batch.
 *
 * Pass the serialized transaction when reviewing bytes received for signing: the subtransaction
 * ids are then hashed from the original body bytes, which a decoded body may not reproduce. A
 * decoded transaction is accepted when every subtransaction carries its id, as the ones read
 * from chain history do, and that id is kept as it is.
 *
 * @param tx The transaction to review, serialized or decoded.
 * @param args The resolver for the inputs, what the wallet owns and the deposit parameters.
 * @returns The review of the transaction.
 * @throws InvalidArgumentError When a subtransaction of a decoded transaction carries no id.
 */
export const inspectTransactionReview = async (
  tx: Cardano.Tx | Transaction,
  {
    dRepKeyHash,
    inputResolver,
    protocolParameters,
    ...ownership
  }: TransactionReviewArgs,
): Promise<TransactionReview> => {
  const { identifiedTx, subTransactions } = identifySubTransactions(tx);
  const { body } = identifiedTx;
  const resolver = createBatchInputResolver(identifiedTx, inputResolver);
  const merged = toMergedBatchView(identifiedTx);

  const topLevelInputs = await resolveInputs(body.inputs, resolver);
  const topLevel = inspectLevel(body, topLevelInputs.resolvedInputs, ownership);

  const resolutions = [topLevelInputs];
  const subTransactionReviews: TransactionReviewSubTransaction[] = [];
  for (const subTransaction of subTransactions) {
    const inputs = await resolveInputs(subTransaction.body.inputs, resolver);
    const level = inspectLevel(
      subTransaction.body,
      inputs.resolvedInputs,
      ownership,
    );
    resolutions.push(inputs);
    subTransactionReviews.push({
      ...level,
      id: subTransaction.id,
      needsOwnSignature: isOwnSignatureNeeded(
        subTransaction.body,
        inputs,
        level,
        ownership,
        subTransaction.witness.signatures,
        dRepKeyHash,
      ),
    });
  }

  const collateral = await getCollateral(
    identifiedTx,
    resolver,
    ownership.ownAddresses,
  );

  const startingAccountBalanceIntervals = toAccountBalanceIntervals(
    body.startingAccountBalanceIntervals,
    ownership,
  );
  const isBatch = subTransactions.length > 0;

  return {
    subTransactions: subTransactionReviews,
    topLevel: {
      ...topLevel,
      accountBalanceIntervals: isBatch
        ? topLevel.accountBalanceIntervals
        : [
            ...topLevel.accountBalanceIntervals,
            ...startingAccountBalanceIntervals,
          ],
      ...computeDeposits(merged.body, {
        dRepKeyHash,
        ownRewardAccounts: ownership.ownRewardAccounts,
        protocolParameters,
      }),
      collateral,
      fee: body.fee,
      startingAccountBalanceIntervals: isBatch
        ? startingAccountBalanceIntervals
        : [],
    },
    total: isPhase2Failure(identifiedTx)
      ? computeOwnChange(
          (await resolveInputs(body.collaterals ?? [], resolver))
            .resolvedInputs,
          body.collateralReturn ? [body.collateralReturn] : [],
          [],
          [],
          ownership,
        )
      : computeOwnChange(
          resolutions.flatMap(({ resolvedInputs }) => resolvedInputs),
          merged.body.outputs,
          toAccountAmounts(merged.body.directDeposits, ownership),
          toAccountAmounts(merged.body.withdrawals, ownership),
          ownership,
        ),
    unresolvedInputs: resolutions.flatMap(
      ({ unresolvedInputs }) => unresolvedInputs,
    ),
  };
};
