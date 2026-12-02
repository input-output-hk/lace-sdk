/**
 * Which witnesses a level of a batch, the top-level transaction or one
 * subtransaction, still lacks, and who can provide them. Every CIP-209 rule
 * about signing reads this one account: whether a subtransaction is fully
 * witnessed, what the wallet signs, and whether a transaction is complete.
 *
 * A vkey witness counts as present only when its signature verifies against
 * the id of its level, so a witness copied from another body is missing.
 *
 * Scripts are shared across a batch: a script attached to any level, or
 * carried by an output any level spends or references, serves every level.
 * Each level still answers only for the scripts its own body requires.
 *
 * The scripts a body requires, each looked up by hash among the scripts of
 * the batch: its script guards, the script addresses its inputs spend from,
 * its script withdrawals, its mint policies, the script credentials of its
 * certificates and voters, and the guardrails script of its proposals.
 *
 * Limits on the side of reporting a witness as missing:
 * - Bootstrap witnesses are not read. An input at an address without a
 *   payment credential is reported as unresolved.
 * - The scripts carried by the outputs a batch creates are not counted
 *   among its scripts.
 * - A native script fails on a guard it requires unless the level lists that
 *   credential among its guards. The guards of a level are read in both of
 *   their encodings: a list of credentials, and a set of key hashes, which
 *   decodes as the required signers of the level.
 * - A native script with a slot or a threshold that cannot be read exactly
 *   is reported as unsatisfied.
 *
 * Limits that can report a level as fully witnessed when it is not:
 * - A Plutus script that is found is left to script evaluation. Its
 *   redeemer and its datum are not looked for.
 * - Whether the guards of the top level include every required top-level
 *   guard of the subtransactions is not checked. The balancer sees to it.
 */
import { Cardano, Crypto, HexBlob, Serialization } from '@lace-lib/vendor';

import { hashEd25519PublicKey } from '../../key-hash';
import {
  isNativeScriptExact,
  isNativeScriptSatisfied,
  timelockMetWithin,
} from '../signing/native-script-evaluation';
import { bodyKeyHashObligations } from '../signing/witness-obligations';

/** What telling the witnesses of a level apart needs. */
export interface WitnessContext {
  /** Payment and stake key hashes the signing account can witness with. */
  ownKeyHashes: readonly Crypto.Ed25519KeyHashHex[];
  /**
   * The DRep key of the signing account. It witnesses the certificates of
   * this DRep and its votes only: the wallet does not sign with it for a
   * guard or a required signer alone.
   */
  dRepKeyHash?: Crypto.Ed25519KeyHashHex;
  /**
   * Resolves the outputs the inputs spend and reference. `null` means the
   * input does not resolve. A rejection is not an answer and is passed on.
   * It is called once per input, so the caller bounds what that may cost.
   */
  inputResolver: Cardano.InputResolver;
}

/**
 * What the levels of one batch share when their witnesses are told apart:
 * the scripts of the batch, and an input resolver that asks for each input
 * once however many levels read it.
 */
export interface BatchWitnessContext extends WitnessContext {
  /** The scripts the batch provides, by hash. */
  scripts: ReadonlyMap<string, Cardano.Script>;
}

/** One level of a batch: the top-level transaction or a subtransaction. */
export interface BatchLevel {
  /** The hash of the body bytes, which the witnesses of the level sign. */
  id: Cardano.TransactionId;
  body: Cardano.SubTransactionBody | Cardano.TxBody;
  witness: Cardano.Witness;
}

/** The witnesses a level still lacks. */
export interface LevelWitnesses {
  /** Required keys of the signing account without a valid witness. */
  ownKeyHashes: Crypto.Ed25519KeyHashHex[];
  /** Required keys of other parties without a valid witness. */
  foreignKeyHashes: Crypto.Ed25519KeyHashHex[];
  /**
   * Scripts the level requires that the batch does not provide, and native
   * scripts it requires that stay unsatisfied once the signing account has
   * signed.
   */
  scriptHashes: Crypto.Hash28ByteBase16[];
  /**
   * Inputs whose witness cannot be told: they did not resolve, or they sit at
   * an address without a payment credential.
   */
  unresolvedInputs: Cardano.TxIn[];
}

/**
 * Splits a transaction into its levels, each with the id hashed from the
 * body bytes the transaction carries.
 *
 * @param transaction - The transaction, as decoded from its CBOR.
 * @returns The top level and the subtransactions in batch order.
 */
export const toBatchLevels = (
  transaction: Serialization.Transaction,
): { topLevel: BatchLevel; subTransactions: BatchLevel[] } => {
  const { body, witness } = transaction.toCore();
  return {
    topLevel: { id: transaction.getId(), body, witness },
    subTransactions: (transaction.body().subTransactions()?.values() ?? []).map(
      subTransaction => ({
        id: subTransaction.getId(),
        ...subTransaction.toCore(),
      }),
    ),
  };
};

/** Whether a vkey witness is a signature of its key over the id of a level. */
const isValidWitness = (
  id: Cardano.TransactionId,
  publicKey: Crypto.Ed25519PublicKeyHex,
  signature: Crypto.Ed25519SignatureHex,
): boolean => {
  try {
    return Crypto.Ed25519PublicKey.fromHex(publicKey).verify(
      Crypto.Ed25519Signature.fromHex(signature),
      HexBlob(id),
    );
  } catch {
    return false;
  }
};

/**
 * The keys whose vkey witness on a level verifies against its id.
 *
 * @param level - The level.
 * @returns The hashes of those keys.
 */
const validWitnessKeyHashes = ({ id, witness }: BatchLevel): Set<string> =>
  new Set(
    [...witness.signatures]
      .filter(([publicKey, signature]) =>
        isValidWitness(id, publicKey, signature),
      )
      .map(([publicKey]) => hashEd25519PublicKey(publicKey)),
  );

/**
 * The keys of other parties that witnessed a level, whether or not their
 * signatures verify. Changing the body of the level invalidates every one,
 * and the wallet cannot sign again for them.
 *
 * @param level - The level.
 * @param keys - The key hashes of the signing account. Its DRep key is its
 *   own on a level that carries a certificate or a vote of that DRep.
 * @returns The hashes of the foreign keys with a vkey witness.
 */
export const foreignWitnessKeyHashes = (
  { body, witness }: BatchLevel,
  keys: Pick<WitnessContext, 'dRepKeyHash' | 'ownKeyHashes'>,
): Crypto.Ed25519KeyHashHex[] => {
  const isOwn = ownKeyTestOf(body, keys);
  return [...witness.signatures.keys()]
    .map(hashEd25519PublicKey)
    .filter(keyHash => !isOwn(keyHash));
};

/**
 * The key hashes only the DRep key of the account answers for: the DRep
 * credentials of the certificates and the DRep voters of the level.
 */
const dRepScopedKeyHashes = ({
  certificates,
  votingProcedures,
}: BatchLevel['body']): Set<string> =>
  new Set([
    ...(certificates ?? []).flatMap(certificate =>
      'dRepCredential' in certificate ? [certificate.dRepCredential.hash] : [],
    ),
    ...(votingProcedures ?? []).flatMap(({ voter }) =>
      voter.__typename === Cardano.VoterType.dRepKeyHash
        ? [voter.credential.hash]
        : [],
    ),
  ]);

/**
 * Tells the keys the signing account witnesses a level with: its payment and
 * stake keys, and its DRep key when the level carries a certificate or a vote
 * of that DRep.
 *
 * @param body - The body of the level.
 * @param keys - The key hashes of the signing account.
 * @returns Whether a key hash is one the account signs the level with.
 */
const ownKeyTestOf = (
  body: BatchLevel['body'],
  {
    ownKeyHashes,
    dRepKeyHash,
  }: Pick<WitnessContext, 'dRepKeyHash' | 'ownKeyHashes'>,
): ((keyHash: string) => boolean) => {
  const dRepScoped = dRepScopedKeyHashes(body);
  return keyHash =>
    ownKeyHashes.includes(keyHash as Crypto.Ed25519KeyHashHex) ||
    (keyHash === dRepKeyHash && dRepScoped.has(keyHash));
};

/**
 * The guards of a level. The body lists them as credentials or, when all are
 * keys, as a set of key hashes, which decodes as its required signers.
 *
 * @param body - The body of the level.
 * @returns The guards as credentials.
 */
const listedGuards = ({
  guards,
  requiredExtraSignatures,
}: BatchLevel['body']): Cardano.Credential[] => [
  ...(guards ?? []),
  ...(requiredExtraSignatures ?? []).map(
    (keyHash): Cardano.Credential => ({
      type: Cardano.CredentialType.KeyHash,
      hash: keyHash as unknown as Crypto.Hash28ByteBase16,
    }),
  ),
];

/** The key hashes a native script names, at any depth. */
const nativeScriptKeyHashes = (script: Cardano.NativeScript): string[] => {
  switch (script.kind) {
    case Cardano.NativeScriptKind.RequireSignature: {
      return [script.keyHash];
    }
    case Cardano.NativeScriptKind.RequireGuard: {
      return script.credential.type === Cardano.CredentialType.KeyHash
        ? [script.credential.hash]
        : [];
    }
    case Cardano.NativeScriptKind.RequireAllOf:
    case Cardano.NativeScriptKind.RequireAnyOf:
    case Cardano.NativeScriptKind.RequireNOf: {
      return script.scripts.flatMap(nativeScriptKeyHashes);
    }
    case Cardano.NativeScriptKind.RequireTimeAfter:
    case Cardano.NativeScriptKind.RequireTimeBefore: {
      return [];
    }
  }
};

/**
 * A native script as a level reads it. Requiring a guard holds only when the
 * level lists that credential among its guards, in either encoding, so a
 * guard the level does not list becomes a branch that never holds. A key
 * signing the level does not make up for it.
 *
 * @param script - The native script.
 * @param guards - The guards of the level.
 * @returns The script, with every guard the level does not list failing.
 */
const withListedGuardsOnly = (
  script: Cardano.NativeScript,
  guards: readonly Cardano.Credential[],
): Cardano.NativeScript => {
  switch (script.kind) {
    case Cardano.NativeScriptKind.RequireGuard: {
      const { type, hash } = script.credential;
      const isListed = guards.some(
        guard => guard.type === type && guard.hash === hash,
      );
      return isListed
        ? script
        : {
            __type: Cardano.ScriptType.Native,
            kind: Cardano.NativeScriptKind.RequireAnyOf,
            scripts: [],
          };
    }
    case Cardano.NativeScriptKind.RequireAllOf:
    case Cardano.NativeScriptKind.RequireAnyOf:
    case Cardano.NativeScriptKind.RequireNOf: {
      return {
        ...script,
        scripts: script.scripts.map(child =>
          withListedGuardsOnly(child, guards),
        ),
      };
    }
    case Cardano.NativeScriptKind.RequireSignature:
    case Cardano.NativeScriptKind.RequireTimeAfter:
    case Cardano.NativeScriptKind.RequireTimeBefore: {
      return script;
    }
  }
};

/** The hash a credential names a script by. */
const scriptHashOf = (script: Cardano.Script): string =>
  Serialization.Script.fromCore(script).hash();

/** The credentials of the accounts the withdrawals draw from. */
const withdrawalCredentials = (
  withdrawals: Cardano.Withdrawal[] | undefined,
): Cardano.Credential[] =>
  (withdrawals ?? []).flatMap(({ stakeAddress }) => {
    const credential = Cardano.Address.fromBech32(stakeAddress)
      ?.asReward()
      ?.getPaymentCredential();
    return credential ? [credential] : [];
  });

/**
 * The credential that must witness a certificate. A pool certificate is
 * witnessed by keys alone, and a stake registration without a deposit, a
 * move of instantaneous rewards and a genesis key delegation ask for no
 * credential of their own.
 */
const certificateCredentials = (
  certificate: Cardano.Certificate,
): Cardano.Credential[] => {
  switch (certificate.__typename) {
    case Cardano.CertificateType.StakeDeregistration:
    case Cardano.CertificateType.StakeDelegation:
    case Cardano.CertificateType.Registration:
    case Cardano.CertificateType.Unregistration:
    case Cardano.CertificateType.VoteDelegation:
    case Cardano.CertificateType.StakeVoteDelegation:
    case Cardano.CertificateType.StakeRegistrationDelegation:
    case Cardano.CertificateType.VoteRegistrationDelegation:
    case Cardano.CertificateType.StakeVoteRegistrationDelegation: {
      return [certificate.stakeCredential];
    }
    case Cardano.CertificateType.RegisterDelegateRepresentative:
    case Cardano.CertificateType.UpdateDelegateRepresentative:
    case Cardano.CertificateType.UnregisterDelegateRepresentative: {
      return [certificate.dRepCredential];
    }
    case Cardano.CertificateType.AuthorizeCommitteeHot:
    case Cardano.CertificateType.ResignCommitteeCold: {
      return [certificate.coldCredential];
    }
    case Cardano.CertificateType.PoolRegistration:
    case Cardano.CertificateType.PoolRetirement:
    case Cardano.CertificateType.StakeRegistration:
    case Cardano.CertificateType.MIR:
    case Cardano.CertificateType.GenesisKeyDelegation: {
      return [];
    }
  }
};

/**
 * The scripts the body of a level requires, by hash: its script guards, the
 * script addresses its inputs spend from, its script withdrawals, its mint
 * policies, the script credentials of its certificates and voters, and the
 * guardrails script of its proposals.
 *
 * @param body - The body of the level.
 * @param inputCredentials - The payment credentials of the outputs it spends.
 * @returns The script hashes, each listed once.
 */
const requiredScriptHashes = (
  body: BatchLevel['body'],
  inputCredentials: readonly Cardano.Credential[],
): string[] => [
  ...new Set<string>([
    ...[
      ...(body.guards ?? []),
      ...inputCredentials,
      ...withdrawalCredentials(body.withdrawals),
      ...(body.certificates ?? []).flatMap(certificateCredentials),
      ...(body.votingProcedures ?? []).map(({ voter }) => voter.credential),
    ]
      .filter(({ type }) => type === Cardano.CredentialType.ScriptHash)
      .map(({ hash }) => hash as string),
    ...[...(body.mint?.keys() ?? [])].map(assetId =>
      Cardano.AssetId.getPolicyId(assetId),
    ),
    ...(body.proposalProcedures ?? []).flatMap(({ governanceAction }) =>
      'policyHash' in governanceAction && governanceAction.policyHash
        ? [governanceAction.policyHash]
        : [],
    ),
  ]),
];

/** Each input with the output it spends, or `null` when it has none. */
const resolveOutputs = async (
  inputs: readonly Cardano.TxIn[],
  { resolveInput }: Cardano.InputResolver,
): Promise<{ input: Cardano.TxIn; output: Cardano.TxOut | null }[]> =>
  Promise.all(
    inputs.map(async input => ({ input, output: await resolveInput(input) })),
  );

/** An input resolver that asks the given one for each input once. */
const resolvingOnce = ({
  resolveInput,
}: Cardano.InputResolver): Cardano.InputResolver => {
  const resolved = new Map<string, Promise<Cardano.TxOut | null>>();
  return {
    resolveInput: async input => {
      const key = `${input.txId}#${input.index}`;
      const output = resolved.get(key) ?? resolveInput(input);
      resolved.set(key, output);
      return output;
    },
  };
};

/**
 * Gathers what the levels of a batch share: every script in the witness set
 * of a level and every script carried by an output a level spends or
 * references. One level may run a script another level attaches.
 *
 * A subtransaction signed on its own, before anyone wraps it, is a batch of
 * one level: only the scripts it provides itself are known.
 *
 * @param levels - Every level of the batch.
 * @param context - The keys of the signing account and the input resolver.
 * @returns The context to inspect each of those levels with.
 */
export const toBatchWitnessContext = async (
  levels: readonly BatchLevel[],
  context: WitnessContext,
): Promise<BatchWitnessContext> => {
  const inputResolver = resolvingOnce(context.inputResolver);
  const scripts = new Map<string, Cardano.Script>();
  const add = (script: Cardano.Script | undefined) => {
    if (script) scripts.set(scriptHashOf(script), script);
  };
  for (const { body, witness } of levels) {
    for (const script of witness.scripts ?? []) add(script);
    const read = await resolveOutputs(
      [...body.inputs, ...(body.referenceInputs ?? [])],
      inputResolver,
    );
    for (const { output } of read) add(output?.scriptReference);
  }
  return { ...context, inputResolver, scripts };
};

/**
 * Tells which witnesses a level still lacks. Key-hash guards and required
 * signers count as signing requirements, with the keys of the inputs the
 * level spends, of the collateral a top level posts, of its withdrawals,
 * certificates and voters, and of the native scripts it must satisfy.
 *
 * Only the native scripts the body of the level requires are evaluated,
 * against the witnesses of that level. A script the level merely carries
 * for another level asks nothing of it.
 *
 * A native script the present witnesses already satisfy asks nothing more of
 * the signing account. Otherwise the account signs with every key of its own
 * the script names, and the script is reported when that still does not
 * satisfy it.
 *
 * @param level - The level.
 * @param batch - What the batch of the level shares, with the keys of the
 *   signing account.
 * @param options - `shouldKeepWitnesses` is false when the body of the level
 *   is about to change, which invalidates every witness it carries. Defaults
 *   to true.
 * @returns The witnesses the level lacks, each listed once.
 */
export const inspectLevelWitnesses = async (
  level: BatchLevel,
  { ownKeyHashes, dRepKeyHash, inputResolver, scripts }: BatchWitnessContext,
  { shouldKeepWitnesses = true }: { shouldKeepWitnesses?: boolean } = {},
): Promise<LevelWitnesses> => {
  await Crypto.ready();
  const { body } = level;
  const present = shouldKeepWitnesses
    ? validWitnessKeyHashes(level)
    : new Set<string>();
  const isOwn = ownKeyTestOf(body, { ownKeyHashes, dRepKeyHash });

  const spent = await resolveOutputs(
    [...body.inputs, ...('collaterals' in body ? body.collaterals ?? [] : [])],
    inputResolver,
  );
  const unresolvedInputs: Cardano.TxIn[] = [];
  const inputCredentials: Cardano.Credential[] = [];
  for (const { input, output } of spent) {
    const credential =
      output &&
      Cardano.Address.fromString(output.address)?.getProps().paymentPart;
    if (credential) {
      inputCredentials.push(credential);
    } else {
      unresolvedInputs.push(input);
    }
  }

  const required = requiredScriptHashes(body, inputCredentials);
  const requiredKeyHashes = new Set<string>([
    ...bodyKeyHashObligations(body),
    ...[
      ...(body.guards ?? []),
      ...inputCredentials,
      ...withdrawalCredentials(body.withdrawals),
    ]
      .filter(({ type }) => type === Cardano.CredentialType.KeyHash)
      .map(({ hash }) => hash as string),
  ]);
  const missingScriptHashes = new Set<string>();

  const isTimelockMet = timelockMetWithin(body.validityInterval);
  for (const scriptHash of required) {
    const script = scripts.get(scriptHash);
    if (!script) {
      missingScriptHashes.add(scriptHash);
      continue;
    }
    if (!Cardano.isNativeScript(script)) continue;
    if (!isNativeScriptExact(script)) {
      missingScriptHashes.add(scriptHash);
      continue;
    }
    const asRead = withListedGuardsOnly(script, listedGuards(body));
    const isSatisfiedBy = (hasKeyWitness: (keyHash: string) => boolean) =>
      isNativeScriptSatisfied(asRead, { hasKeyWitness, isTimelockMet });
    if (isSatisfiedBy(keyHash => present.has(keyHash))) continue;
    for (const keyHash of nativeScriptKeyHashes(asRead)) {
      if (isOwn(keyHash)) requiredKeyHashes.add(keyHash);
    }
    if (!isSatisfiedBy(keyHash => present.has(keyHash) || isOwn(keyHash))) {
      missingScriptHashes.add(scriptHash);
    }
  }

  const missingKeyHashes = [...requiredKeyHashes].filter(
    keyHash => !present.has(keyHash),
  ) as Crypto.Ed25519KeyHashHex[];
  return {
    ownKeyHashes: missingKeyHashes.filter(isOwn),
    foreignKeyHashes: missingKeyHashes.filter(keyHash => !isOwn(keyHash)),
    scriptHashes: [...missingScriptHashes] as Crypto.Hash28ByteBase16[],
    unresolvedInputs,
  };
};

/**
 * Whether a level lacks nothing but witnesses of the signing account.
 *
 * @param witnesses - The witnesses the level lacks.
 * @returns True when the signing account can complete the level alone.
 */
export const isCompletableByWallet = ({
  foreignKeyHashes,
  scriptHashes,
  unresolvedInputs,
}: LevelWitnesses): boolean =>
  foreignKeyHashes.length === 0 &&
  scriptHashes.length === 0 &&
  unresolvedInputs.length === 0;

/**
 * Whether a level carries every witness it needs.
 *
 * @param witnesses - The witnesses the level lacks.
 * @returns True when it lacks none.
 */
export const isFullyWitnessed = (witnesses: LevelWitnesses): boolean =>
  witnesses.ownKeyHashes.length === 0 && isCompletableByWallet(witnesses);
