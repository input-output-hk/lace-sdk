import { Cardano, Crypto, HexBlob, Serialization } from '@lace-lib/vendor';

/** A key with the addresses it controls. */
export interface Party {
  key: Crypto.Ed25519PrivateKey;
  keyHash: Crypto.Ed25519KeyHashHex;
  credential: Cardano.Credential;
  address: Cardano.PaymentAddress;
  rewardAccount: Cardano.RewardAccount;
}

const party = (seed: string): Party => {
  const key = Crypto.Ed25519PrivateKey.fromNormalHex(
    Crypto.Ed25519PrivateNormalKeyHex(seed.repeat(32)),
  );
  const keyHash = key.toPublic().hash().hex();
  const credential: Cardano.Credential = {
    type: Cardano.CredentialType.KeyHash,
    hash: keyHash as unknown as Crypto.Hash28ByteBase16,
  };
  return {
    key,
    keyHash,
    credential,
    address: Cardano.EnterpriseAddress.fromCredentials(
      Cardano.NetworkId.Testnet,
      credential,
    )
      .toAddress()
      .toBech32() as Cardano.PaymentAddress,
    rewardAccount: Cardano.RewardAddress.fromCredentials(
      Cardano.NetworkId.Testnet,
      credential,
    )
      .toAddress()
      .toBech32() as Cardano.RewardAccount,
  };
};

await Crypto.ready();

/** The parties of every scenario. */
export const own = party('1a');
export const ownStake = party('2b');
export const foreign = party('3c');
export const other = party('4d');

export const ADA = 1_000_000n;

export const txIn = (byte: string, index = 0): Cardano.TxIn => ({
  txId: Cardano.TransactionId(byte.repeat(32)),
  index,
});

/** A UTxO at the address of a party, with the script it carries, if any. */
export const utxo = (
  input: Cardano.TxIn,
  { address }: Pick<Party, 'address'>,
  {
    coins,
    scriptReference,
  }: Pick<Cardano.TxOut, 'scriptReference'> & {
    coins: bigint;
  },
): Cardano.Utxo => [
  { ...input, address },
  { address, value: { coins }, ...(scriptReference && { scriptReference }) },
];

export const txOut = (
  { address }: Pick<Party, 'address'>,
  coins: bigint,
): Cardano.TxOut => ({ address, value: { coins } });

/** Resolves the given UTxOs and nothing else. */
export const resolverOf = (
  utxos: readonly Cardano.Utxo[],
): Cardano.InputResolver => ({
  resolveInput: async ({ txId, index }) =>
    utxos.find(
      ([candidate]) => candidate.txId === txId && candidate.index === index,
    )?.[1] ?? null,
});

const signaturesOver = (
  id: Cardano.TransactionId,
  signers: readonly Party[],
): Cardano.Signatures =>
  new Map(
    signers.map(({ key }) => [
      key.toPublic().hex(),
      key.sign(HexBlob(id)).hex(),
    ]),
  );

/**
 * Writes a subtransaction and signs its id with the given parties.
 *
 * @param body - The fields of its body besides empty inputs and outputs.
 * @param signers - The parties whose witness it carries.
 * @param scripts - The scripts its witness set carries.
 * @returns The subtransaction, as decoded from its CBOR.
 */
export const subTransaction = (
  body: Partial<Cardano.SubTransactionBody>,
  signers: readonly Party[] = [],
  scripts: Cardano.Script[] = [],
): Serialization.SubTransaction => {
  const core = (signatures: Cardano.Signatures): Cardano.SubTransaction => ({
    body: { inputs: [], outputs: [], ...body },
    witness: { signatures, ...(scripts.length > 0 && { scripts }) },
  });
  const id = Serialization.SubTransaction.fromCore(core(new Map())).getId();
  return Serialization.SubTransaction.fromCbor(
    Serialization.SubTransaction.fromCore(
      core(signaturesOver(id, signers)),
    ).toCbor(),
  );
};

/**
 * Writes a top-level transaction and signs its id with the given parties.
 *
 * @param body - The fields of its body besides empty inputs, outputs and a fee.
 * @param options - The subtransactions it carries, the parties whose witness
 *   it carries and the scripts of its witness set.
 * @returns The transaction, as decoded from its CBOR.
 */
export const transaction = (
  body: Partial<Cardano.TxBody>,
  {
    subTransactions = [],
    signers = [],
    scripts = [],
  }: {
    subTransactions?: readonly Serialization.SubTransaction[];
    signers?: readonly Party[];
    scripts?: Cardano.Script[];
  } = {},
): Serialization.Transaction => {
  const core = (signatures: Cardano.Signatures): Cardano.Tx => ({
    id: Cardano.TransactionId('00'.repeat(32)),
    body: {
      inputs: [],
      outputs: [],
      fee: 200_000n,
      ...body,
      ...(subTransactions.length > 0 && {
        subTransactions: subTransactions.map(entry => entry.toCore()),
      }),
    },
    witness: { signatures, ...(scripts.length > 0 && { scripts }) },
  });
  const id = Serialization.Transaction.fromCore(core(new Map())).getId();
  return Serialization.Transaction.fromCbor(
    Serialization.Transaction.fromCore(
      core(signaturesOver(id, signers)),
    ).toCbor(),
  );
};

/** An error as the transaction builder throws it, told apart by its name. */
export const builderError = (
  name: string,
  message: string,
  fields: Record<string, unknown> = {},
): Error => Object.assign(new Error(message), { name, ...fields });
