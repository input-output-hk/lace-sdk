import { Cardano, Serialization } from '@lace-lib/cardano-core';
import { blake2b } from '@lace-lib/cardano-crypto';
import { Base64Blob, HexBlob } from '@lace-lib/cardano-util';
import { describe, expect, it, vi } from 'vitest';

import {
  balanceSuppliedTransaction,
  BodyLockedError,
  CannotBalanceError,
  EvaluationFailedError,
  InvalidSuppliedTransactionError,
  UnresolvedInputError,
  UnsatisfiedGuardError,
} from '../src/balance-supplied-transaction';
import {
  BalancingExhaustedError,
  ChangeBelowMinimumError,
  EvaluatedFeeShortfallError,
  isTransactionBalanced,
} from '../src/balancing';
import { minFee } from '../src/fees';
import { getUniqueSignerKeyHashes } from '../src/getUniqueSigners';
import { LargeFirstCoinSelector } from '../src/input-selection/LargeFirstCoinSelector';
import {
  computeConwayScriptDataHash,
  MissingCostModelError,
} from '../src/script-data-hash';
import { compareTxIns, serializeTransaction } from '../src/serialization';
import { SubTransactionBuilder } from '../src/SubTransactionBuilder';
import { TransactionBuilder } from '../src/TransactionBuilder';

import { signedSubTransaction } from './sub-transaction-test-data';

import type { BalanceSuppliedTransactionParams } from '../src/balance-supplied-transaction';
import type {
  CoinSelectorParams,
  CoinSelectorResult,
} from '../src/input-selection/types';
import type {
  TransactionBuilderProtocolParameters,
  TxEvaluator,
} from '../src/types';
import type * as Crypto from '@lace-lib/cardano-crypto';

const changeAddr =
  'addr_test1qpfhhfy2qgls50r9u4yh0l7z67xpg0a5rrhkmvzcuqrd0znuzcjqw982pcftgx53fu5527z2cj2tkx2h8ux2vxsg475q9gw0lz' as Cardano.PaymentAddress;
const recipientAddr =
  'addr_test1xrphkx6acpnf78fuvxn0mkew3l0fd058hzquvz7w36x4gt7r0vd4msrxnuwnccdxlhdjar77j6lg0wypcc9uar5d2shs4p04xh' as Cardano.PaymentAddress;
const otherKeyAddr =
  'addr_test1qpuzeec0zqcm6lrdygkkvvd8e6qactnsl5zzeujsdpkpc939l2f2vykk0ctwq4ys6w3jg8pm0kknmy8m5pml8f9cauzq2zuc95' as Cardano.PaymentAddress;

const protocolParameters = {
  minFeeCoefficient: 44,
  minFeeConstant: 155381,
  prices: { memory: 0.0577, steps: 0.0000721 },
  coinsPerUtxoByte: 4310,
  poolDeposit: 2_000_000,
  stakeKeyDeposit: 2_000_000,
  maxTxSize: 16384,
  maxValueSize: 4096,
  collateralPercentage: 150,
  maxCollateralInputs: 3,
  minFeeRefScriptCostPerByte: '15',
} as unknown as TransactionBuilderProtocolParameters;

/** A UTxO whose transaction id repeats `idByte`, so ids order as their bytes do. */
const mkUtxo = (
  idByte: number,
  lovelace: bigint,
  address: Cardano.PaymentAddress,
): Cardano.Utxo => [
  {
    txId: idByte
      .toString(16)
      .padStart(2, '0')
      .repeat(32) as Cardano.TransactionId,
    index: 0,
    address,
  },
  { address, value: { coins: lovelace } },
];

const toTxIn = ([{ txId, index }]: Cardano.Utxo): Cardano.TxIn => ({
  txId,
  index,
});

const keyHashOf = (publicKey: string): Crypto.Ed25519KeyHashHex =>
  blake2b.hash<Crypto.Ed25519KeyHashHex>(HexBlob(publicKey), 28);

const keyHashCredential = (hash: string): Cardano.Credential => ({
  type: Cardano.CredentialType.KeyHash,
  hash: hash as Crypto.Hash28ByteBase16,
});

const changeKeyHash = Cardano.Address.fromBech32(changeAddr)
  .asBase()!
  .getPaymentCredential().hash as unknown as Crypto.Ed25519KeyHashHex;

const dummyScript = {
  __type: Cardano.ScriptType.Plutus,
  version: Cardano.PlutusLanguageVersion.V3,
  bytes: 'deadbeef',
} as unknown as Cardano.PlutusScript;

const dummyScriptHash = Serialization.Script.fromCore(dummyScript).hash();

const dummyScriptAddr = Cardano.EnterpriseAddress.fromCredentials(
  Cardano.NetworkId.Testnet,
  { type: Cardano.CredentialType.ScriptHash, hash: dummyScriptHash },
)
  .toAddress()
  .toBech32() as Cardano.PaymentAddress;

const unitDatum: Cardano.PlutusData = Serialization.PlutusData.fromCbor(
  HexBlob('d87980'),
).toCore();

const costModels: Cardano.CostModels = new Map([
  [Cardano.PlutusLanguageVersion.V3, Array.from({ length: 251 }, () => 0)],
]);

const evaluatedBudget: Cardano.ExUnits = { memory: 100, steps: 100_000 };

const makeEvaluator = (budget = evaluatedBudget): TxEvaluator => ({
  evaluate: vi.fn<TxEvaluator['evaluate']>(async tx =>
    (tx.witness.redeemers ?? []).map(redeemer => ({
      purpose: redeemer.purpose,
      index: redeemer.index,
      budget,
    })),
  ),
});

const failingEvaluator: TxEvaluator = {
  evaluate: async () => {
    throw new Error('script returned False');
  },
};

/** Writes a top level transaction as another party would supply it. */
const suppliedTransaction = (
  body: Partial<Cardano.TxBody>,
  witness: Partial<Cardano.Witness> = {},
  subTransactions: Serialization.SubTransaction[] = [],
): string =>
  serializeTransaction(
    {
      body: { inputs: [], outputs: [], fee: 0n, ...body },
      witness: { signatures: new Map(), ...witness },
    } as Cardano.Tx,
    subTransactions,
  ).toCbor();

/** Writes sub transactions as the list the body of a transaction carries. */
const suppliedSubTransactions = (
  subTransactions: Serialization.SubTransaction[],
): string => {
  const writer = new Serialization.CborWriter();
  writer.writeStartArray(subTransactions.length);
  for (const subTransaction of subTransactions) {
    writer.writeEncodedValue(Buffer.from(subTransaction.toCbor(), 'hex'));
  }
  return writer.encodeAsHex();
};

const walletUtxos = [
  mkUtxo(1, 6_000_000n, changeAddr),
  mkUtxo(2, 9_000_000n, changeAddr),
  mkUtxo(3, 30_000_000n, changeAddr),
];

const balance = async (
  overrides: Partial<BalanceSuppliedTransactionParams> &
    Pick<BalanceSuppliedTransactionParams, 'cbor'>,
) =>
  balanceSuppliedTransaction({
    availableUtxos: walletUtxos,
    changeAddress: changeAddr,
    protocolParameters,
    coinSelector: new LargeFirstCoinSelector(),
    txEvaluator: makeEvaluator(),
    costModels,
    isOwnKeyHash: () => false,
    ...overrides,
  });

/** The fee the ledger charges `tx` once every signer has witnessed it. */
const signedMinFee = (
  tx: Serialization.Transaction,
  resolvedInputs: Cardano.Utxo[],
): bigint => {
  const core = tx.toCore();
  const { subTransactions: _omitted, ...body } = core.body;
  const signatures: Cardano.Signatures = new Map();
  const signerCount = getUniqueSignerKeyHashes(core, resolvedInputs).size;
  for (let index = 0; index < signerCount; index++) {
    signatures.set(
      index.toString(16).padStart(64, '0') as Crypto.Ed25519PublicKeyHex,
      'f'.repeat(128) as Crypto.Ed25519SignatureHex,
    );
  }
  return minFee(
    { ...core, body, witness: { ...core.witness, signatures } },
    resolvedInputs,
    protocolParameters,
    tx.body().subTransactions()?.values() ?? [],
  );
};

const expectBalanced = (
  tx: Serialization.Transaction,
  resolvedInputs: Cardano.Utxo[],
) => {
  const core = tx.toCore();
  const { subTransactions: _omitted, ...body } = core.body;
  expect(
    isTransactionBalanced({
      transaction: { ...core, body },
      resolvedInputs,
      protocolParameters,
      subTransactions: tx.body().subTransactions()?.values() ?? [],
    }),
  ).toBe(true);
  expect(core.body.fee).toBeGreaterThanOrEqual(
    signedMinFee(tx, resolvedInputs) -
      BigInt(protocolParameters.minFeeCoefficient),
  );
};

/** A sub transaction of another party that leaves one ADA to the batch. */
const intentOf = async (utxo: Cardano.Utxo) => {
  const signed = await signedSubTransaction(toTxIn(utxo), {
    address: recipientAddr,
    value: { coins: utxo[1].value.coins - 1_000_000n },
  });
  return Serialization.SubTransaction.fromCbor(signed.cbor);
};

describe('balanceSuppliedTransaction', () => {
  describe('accepted input forms', () => {
    const buildBalanced = async () =>
      new TransactionBuilder(Cardano.NetworkMagics.Preprod, protocolParameters)
        .setChangeAddress(changeAddr)
        .setUnspentOutputs(walletUtxos)
        .useCoinSelector(new LargeFirstCoinSelector())
        .transferValue(recipientAddr, { coins: 5_000_000n })
        .build();

    it('returns a complete top level transaction as supplied', async () => {
      const built = await buildBalanced();
      const signed = Serialization.Transaction.fromCbor(built.toCbor());
      signed.setWitnessSet(
        Serialization.TransactionWitnessSet.fromCore({
          signatures: new Map([
            [
              'aa'.repeat(32) as Crypto.Ed25519PublicKeyHex,
              'f'.repeat(128) as Crypto.Ed25519SignatureHex,
            ],
          ]),
        }),
      );
      const cbor = signed.toCbor();

      const result = await balance({ cbor });

      expect(result.isBodyChanged).toBe(false);
      expect(result.form).toBe('transaction');
      expect(result.transaction.toCbor()).toBe(cbor);
    });

    const payingFee = (transaction: Serialization.Transaction, fee: bigint) => {
      const core = transaction.toCore();
      const refund = core.body.fee - fee;
      return serializeTransaction({
        ...core,
        body: {
          ...core.body,
          fee,
          outputs: core.body.outputs.map(output =>
            output.address === changeAddr
              ? {
                  ...output,
                  value: {
                    ...output.value,
                    coins: output.value.coins + refund,
                  },
                }
              : output,
          ),
        },
      }).toCbor();
    };
    const sizeFee = (bytes: number): bigint =>
      BigInt(protocolParameters.minFeeConstant) +
      BigInt(protocolParameters.minFeeCoefficient) * BigInt(bytes);

    it('balances again a transaction whose fee covers its body but not the whole transaction', async () => {
      const built = await buildBalanced();
      const fee = sizeFee(built.body().toCbor().length / 2);
      const cbor = payingFee(built, fee);

      const result = await balance({ cbor });

      expect(result.isBodyChanged).toBe(true);
      expect(result.transaction.toCore().body.fee).toBeGreaterThan(fee);
      expectBalanced(result.transaction, walletUtxos);
    });

    it('balances again a transaction whose fee leaves out the signature the wallet adds', async () => {
      const built = await buildBalanced();
      const unsignedSize = built.toCbor().length / 2 - 1;
      const cbor = payingFee(built, sizeFee(unsignedSize));
      const signers = getUniqueSignerKeyHashes(built.toCore(), walletUtxos);

      const forAnotherSigner = await balance({ cbor });
      const forTheWallet = await balance({
        cbor,
        isOwnKeyHash: keyHash => signers.has(keyHash),
      });

      expect(cbor.length / 2 - 1).toBe(unsignedSize);
      expect(forAnotherSigner.isBodyChanged).toBe(false);
      expect(forTheWallet.isBodyChanged).toBe(true);
    });

    it('refuses a balanced transaction with an output below its minimum', async () => {
      const built = await buildBalanced();
      const core = built.toCore();
      const moved = 4_500_000n;
      const cbor = serializeTransaction({
        ...core,
        body: {
          ...core.body,
          outputs: core.body.outputs.map(output => ({
            ...output,
            value: {
              ...output.value,
              coins:
                output.address === changeAddr
                  ? output.value.coins + moved
                  : output.value.coins - moved,
            },
          })),
        },
      }).toCbor();

      const failure = await balance({ cbor }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('minimumUtxoValue');
      expect((failure as CannotBalanceError).message).toContain(
        'of the supplied transaction',
      );
    });

    it('refuses a sub transaction output below its minimum', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const signed = await signedSubTransaction(toTxIn(spent), {
        address: recipientAddr,
        value: { coins: 1000n },
      });

      const failure = await balance({
        cbor: suppliedTransaction({}, {}, [
          Serialization.SubTransaction.fromCbor(signed.cbor),
        ]),
        resolvedUtxos: [spent],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('minimumUtxoValue');
      expect((failure as CannotBalanceError).message).toContain(
        'of sub transaction 0',
      );
    });

    it('returns a balanced top level transaction that lacks witnesses as supplied', async () => {
      const cbor = (await buildBalanced()).toCbor();

      const result = await balance({ cbor });

      expect(result.isBodyChanged).toBe(false);
      expect(result.transaction.toCbor()).toBe(cbor);
    });

    it('balances an incomplete top level transaction around what it supplies', async () => {
      const suppliedOutput: Cardano.TxOut = {
        address: recipientAddr,
        value: { coins: 5_000_000n },
      };
      const validityInterval = { invalidHereafter: Cardano.Slot(1000) };

      const { transaction, form, isBodyChanged } = await balance({
        cbor: suppliedTransaction({
          outputs: [suppliedOutput],
          validityInterval,
        }),
      });

      const { body, witness } = transaction.toCore();
      expect(form).toBe('transaction');
      expect(isBodyChanged).toBe(true);
      expect(body.outputs[0]).toEqual(suppliedOutput);
      expect(body.outputs.slice(1).map(({ address }) => address)).toEqual([
        changeAddr,
      ]);
      expect(body.validityInterval).toEqual(validityInterval);
      expect(body.inputs.length).toBeGreaterThan(0);
      expect(body.collaterals).toBeUndefined();
      expect(witness.signatures.size).toBe(0);
      expect(body.fee).toBe(
        signedMinFee(transaction, walletUtxos) -
          BigInt(protocolParameters.minFeeCoefficient),
      );
      expectBalanced(transaction, walletUtxos);
    });

    it('keeps the inputs an incomplete top level transaction spends and adds its own', async () => {
      const supplied = mkUtxo(0xee, 2_000_000n, otherKeyAddr);

      const { transaction } = await balance({
        cbor: suppliedTransaction({
          inputs: [toTxIn(supplied)],
          outputs: [{ address: recipientAddr, value: { coins: 10_000_000n } }],
        }),
        resolvedUtxos: [supplied],
      });

      const { inputs } = transaction.toCore().body;
      expect(inputs).toContainEqual(toTxIn(supplied));
      expect(inputs.length).toBeGreaterThan(1);
      expectBalanced(transaction, [...walletUtxos, supplied]);
    });

    it('balances an incomplete top level transaction around its sub transactions', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const intent = await intentOf(spent);

      const { transaction, form } = await balance({
        cbor: suppliedTransaction(
          {
            outputs: [{ address: recipientAddr, value: { coins: 3_000_000n } }],
          },
          {},
          [intent],
        ),
        resolvedUtxos: [spent],
      });

      const carried = transaction.body().subTransactions()?.values() ?? [];
      expect(form).toBe('transaction');
      expect(carried.map(subTransaction => subTransaction.toCbor())).toEqual([
        intent.toCbor(),
      ]);
      expect(transaction.toCore().body.inputs).not.toContainEqual(
        toTxIn(spent),
      );
      expectBalanced(transaction, [...walletUtxos, spent]);
    });

    it('wraps one sub transaction in a top level transaction, byte for byte', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const intent = await intentOf(spent);

      const { transaction, form, isBodyChanged } = await balance({
        cbor: intent.toCbor(),
        resolvedUtxos: [spent],
      });

      const carried = transaction.body().subTransactions()?.values() ?? [];
      expect(form).toBe('subTransaction');
      expect(isBodyChanged).toBe(true);
      expect(carried).toHaveLength(1);
      expect(carried[0].toCbor()).toBe(intent.toCbor());
      expect(carried[0].body().toCbor()).toBe(intent.body().toCbor());
      expect(carried[0].getId()).toBe(intent.getId());
      expect(transaction.toCore().body.inputs.length).toBeGreaterThan(0);
      expectBalanced(transaction, [...walletUtxos, spent]);
    });

    it('wraps several sub transactions in the order supplied, byte for byte', async () => {
      const first = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const second = mkUtxo(0xa1, 7_000_000n, otherKeyAddr);
      const intents = [await intentOf(second), await intentOf(first)];

      const { transaction, form } = await balance({
        cbor: suppliedSubTransactions(intents),
        resolvedUtxos: [first, second],
      });

      const carried = transaction.body().subTransactions()?.values() ?? [];
      expect(form).toBe('subTransactions');
      expect(carried.map(subTransaction => subTransaction.toCbor())).toEqual(
        intents.map(intent => intent.toCbor()),
      );
      expectBalanced(transaction, [...walletUtxos, first, second]);
    });

    it('never selects a wallet UTxO that a sub transaction spends', async () => {
      const [smallest, ...others] = walletUtxos;
      const largest = others[1];
      const intent = await intentOf(largest);

      const { transaction } = await balance({ cbor: intent.toCbor() });

      const { inputs, collaterals } = transaction.toCore().body;
      expect(inputs).not.toContainEqual(toTxIn(largest));
      expect(collaterals).toBeUndefined();
      expect(inputs.length).toBeGreaterThan(0);
      expectBalanced(transaction, [smallest, ...others]);
    });

    it('refuses CBOR that is neither a transaction nor sub transactions', async () => {
      await expect(balance({ cbor: '80' })).rejects.toBeInstanceOf(
        InvalidSuppliedTransactionError,
      );
      await expect(balance({ cbor: 'a100' })).rejects.toBeInstanceOf(
        InvalidSuppliedTransactionError,
      );
    });

    it('refuses sub transactions that spend the same input', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const first = await intentOf(spent);
      const signed = await signedSubTransaction(toTxIn(spent), {
        address: recipientAddr,
        value: { coins: 3_000_000n },
      });

      await expect(
        balance({
          cbor: suppliedSubTransactions([
            first,
            Serialization.SubTransaction.fromCbor(signed.cbor),
          ]),
          resolvedUtxos: [spent],
        }),
      ).rejects.toBeInstanceOf(InvalidSuppliedTransactionError);
    });

    it('refuses a batch with an input nothing resolves', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const intent = await intentOf(spent);

      const failure = await balance({ cbor: intent.toCbor() }).catch(
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(UnresolvedInputError);
      expect((failure as UnresolvedInputError).input).toEqual(toTxIn(spent));
    });

    it('refuses a sub transaction that spends an output of an earlier one, as the ledger does', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const first = await intentOf(spent);
      const chained: Cardano.TxIn = { txId: first.getId(), index: 0 };
      const second = await signedSubTransaction(chained, {
        address: recipientAddr,
        value: { coins: 3_000_000n },
      });

      const failure = await balance({
        cbor: suppliedSubTransactions([
          first,
          Serialization.SubTransaction.fromCbor(second.cbor),
        ]),
        resolvedUtxos: [spent],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(UnresolvedInputError);
      expect((failure as UnresolvedInputError).input).toEqual(chained);
    });
  });

  describe('witnesses the wallet adds inside sub transactions', () => {
    const otherKeyHash = Cardano.Address.fromBech32(otherKeyAddr)
      .asBase()!
      .getPaymentCredential().hash as unknown as Crypto.Ed25519KeyHashHex;
    const isOtherKey = (keyHash: Crypto.Ed25519KeyHashHex) =>
      keyHash === otherKeyHash;
    const withoutWitnesses = (subTransaction: Serialization.SubTransaction) => {
      const unsigned = subTransaction.clone();
      unsigned.setWitnessSet(
        Serialization.TransactionWitnessSet.fromCore({ signatures: new Map() }),
      );
      return unsigned;
    };
    /** The balanced transaction once its sub transaction carries its witness. */
    const withSigned = (
      transaction: Serialization.Transaction,
      signed: Serialization.SubTransaction,
    ) => {
      const core = transaction.toCore();
      const { subTransactions: _omitted, ...body } = core.body;
      return serializeTransaction({ ...core, body }, [signed]);
    };
    const feeOf = (transaction: Serialization.Transaction) =>
      transaction.toCore().body.fee;

    it('prices the witness the wallet adds to a sub transaction', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const signed = await intentOf(spent);
      const cbor = withoutWitnesses(signed).toCbor();

      const forAnotherSigner = await balance({ cbor, resolvedUtxos: [spent] });
      const forTheWallet = await balance({
        cbor,
        resolvedUtxos: [spent],
        isOwnKeyHash: isOtherKey,
      });

      expect(feeOf(forAnotherSigner.transaction)).toBeLessThan(
        signedMinFee(withSigned(forAnotherSigner.transaction, signed), [
          ...walletUtxos,
          spent,
        ]),
      );
      expect(feeOf(forTheWallet.transaction)).toBeGreaterThanOrEqual(
        signedMinFee(withSigned(forTheWallet.transaction, signed), [
          ...walletUtxos,
          spent,
        ]),
      );
    });

    it('prices a witness at each level when the same key signs both', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const spentByTopLevel = mkUtxo(0xa2, 4_000_000n, otherKeyAddr);
      const signed = await intentOf(spent);
      const resolved = [...walletUtxos, spent, spentByTopLevel];

      const { transaction } = await balance({
        cbor: suppliedTransaction({ inputs: [toTxIn(spentByTopLevel)] }, {}, [
          withoutWitnesses(signed),
        ]),
        resolvedUtxos: [spent, spentByTopLevel],
        isOwnKeyHash: isOtherKey,
      });

      expect(
        getUniqueSignerKeyHashes(transaction.toCore(), resolved),
      ).toContain(otherKeyHash);
      expect(feeOf(transaction)).toBeGreaterThanOrEqual(
        signedMinFee(withSigned(transaction, signed), resolved),
      );
    });

    it('balances again a transaction whose fee leaves out the witness the wallet adds to a sub transaction', async () => {
      const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);
      const signed = await intentOf(spent);
      const cbor = withoutWitnesses(signed).toCbor();
      const balanced = await balance({ cbor, resolvedUtxos: [spent] });
      const supplied = balanced.transaction.toCbor();

      const forAnotherSigner = await balance({
        cbor: supplied,
        resolvedUtxos: [spent],
        isOwnKeyHash: keyHash => keyHash === changeKeyHash,
      });
      const forTheWallet = await balance({
        cbor: supplied,
        resolvedUtxos: [spent],
        isOwnKeyHash: keyHash =>
          keyHash === changeKeyHash || keyHash === otherKeyHash,
      });

      expect(forAnotherSigner.isBodyChanged).toBe(false);
      expect(forTheWallet.isBodyChanged).toBe(true);
    });
  });

  describe('a native script read from a reference input', () => {
    const policyKeyHash = Cardano.Address.fromBech32(otherKeyAddr)
      .asBase()!
      .getPaymentCredential().hash as unknown as Crypto.Ed25519KeyHashHex;
    const policy: Cardano.NativeScript = {
      __type: Cardano.ScriptType.Native,
      kind: Cardano.NativeScriptKind.RequireSignature,
      keyHash: policyKeyHash,
    };
    const assetId = Cardano.AssetId.fromParts(
      Serialization.Script.fromCore(
        policy,
      ).hash() as unknown as Cardano.PolicyId,
      Cardano.AssetName('aa'),
    );
    const [policyTxIn, policyOutput] = mkUtxo(0xd0, 2_000_000n, recipientAddr);
    const policyUtxo: Cardano.Utxo = [
      policyTxIn,
      { ...policyOutput, scriptReference: policy },
    ];
    const resolved = [...walletUtxos, policyUtxo];
    const mintingByReference = suppliedTransaction({
      referenceInputs: [toTxIn(policyUtxo)],
      mint: new Map([[assetId, 1n]]),
      outputs: [
        {
          address: recipientAddr,
          value: { coins: 2_000_000n, assets: new Map([[assetId, 1n]]) },
        },
      ],
    });
    /**
     * The fee the ledger charges `transaction` carrying `count` vkey
     * witnesses. The validity flag takes one byte the ledger does not charge.
     */
    const feeWithWitnesses = (
      transaction: Serialization.Transaction,
      count: number,
    ): bigint => {
      const core = transaction.toCore();
      const signatures: Cardano.Signatures = new Map();
      for (let index = 0; index < count; index++) {
        signatures.set(
          index.toString(16).padStart(64, '0') as Crypto.Ed25519PublicKeyHex,
          'f'.repeat(128) as Crypto.Ed25519SignatureHex,
        );
      }
      return (
        minFee(
          { ...core, witness: { ...core.witness, signatures } },
          resolved,
          protocolParameters,
          [],
        ) - BigInt(protocolParameters.minFeeCoefficient)
      );
    };
    const loweringFee = (
      transaction: Serialization.Transaction,
      saving: bigint,
    ) => {
      const core = transaction.toCore();
      return serializeTransaction({
        ...core,
        body: {
          ...core.body,
          fee: core.body.fee - saving,
          outputs: core.body.outputs.map(output =>
            output.address === changeAddr
              ? {
                  ...output,
                  value: {
                    ...output.value,
                    coins: output.value.coins + saving,
                  },
                }
              : output,
          ),
        },
      }).toCbor();
    };

    it('prices the witness of the policy key next to the one that funds the transaction', async () => {
      const { transaction } = await balance({
        cbor: mintingByReference,
        resolvedUtxos: [policyUtxo],
        isOwnKeyHash: keyHash =>
          keyHash === changeKeyHash || keyHash === policyKeyHash,
      });

      expect(transaction.toCore().witness.scripts ?? []).toEqual([]);
      expect([
        ...getUniqueSignerKeyHashes(transaction.toCore(), resolved),
      ]).toEqual(expect.arrayContaining([changeKeyHash, policyKeyHash]));
      expect(transaction.toCore().body.fee).toBeGreaterThanOrEqual(
        feeWithWitnesses(transaction, 2),
      );
    });

    it('prices the witness of the policy key when an output the transaction creates carries the policy', async () => {
      const { transaction } = await balance({
        cbor: suppliedTransaction({
          mint: new Map([[assetId, 1n]]),
          outputs: [
            {
              address: recipientAddr,
              value: { coins: 2_000_000n, assets: new Map([[assetId, 1n]]) },
              scriptReference: policy,
            },
          ],
        }),
        isOwnKeyHash: keyHash =>
          keyHash === changeKeyHash || keyHash === policyKeyHash,
      });

      expect(transaction.toCore().witness.scripts ?? []).toEqual([]);
      expect([
        ...getUniqueSignerKeyHashes(transaction.toCore(), walletUtxos),
      ]).toEqual(expect.arrayContaining([changeKeyHash, policyKeyHash]));
      expect(transaction.toCore().body.fee).toBeGreaterThanOrEqual(
        feeWithWitnesses(transaction, 2),
      );
    });

    it('balances again a transaction whose fee leaves out the witness of the policy key', async () => {
      const { transaction } = await balance({
        cbor: mintingByReference,
        resolvedUtxos: [policyUtxo],
      });
      const saving =
        transaction.toCore().body.fee - feeWithWitnesses(transaction, 1);
      const cbor = loweringFee(transaction, saving);

      const fundingOnly = await balance({
        cbor,
        resolvedUtxos: [policyUtxo],
        isOwnKeyHash: keyHash => keyHash === changeKeyHash,
      });
      const fundingAndPolicy = await balance({
        cbor,
        resolvedUtxos: [policyUtxo],
        isOwnKeyHash: keyHash =>
          keyHash === changeKeyHash || keyHash === policyKeyHash,
      });

      expect(saving).toBeGreaterThan(0n);
      expect(fundingOnly.isBodyChanged).toBe(false);
      expect(fundingAndPolicy.isBodyChanged).toBe(true);
      expect(
        fundingAndPolicy.transaction.toCore().body.fee,
      ).toBeGreaterThanOrEqual(
        feeWithWitnesses(fundingAndPolicy.transaction, 2),
      );
    });
  });

  describe('guards', () => {
    const batcherKey = 'b1'.repeat(28);
    const templateKey = 'c2'.repeat(28);
    const nativeScriptGuard: Cardano.Credential = {
      type: Cardano.CredentialType.ScriptHash,
      hash: 'd3'.repeat(28) as Crypto.Hash28ByteBase16,
    };
    const plutusGuard: Cardano.Credential = {
      type: Cardano.CredentialType.ScriptHash,
      hash: dummyScriptHash as unknown as Crypto.Hash28ByteBase16,
    };
    const spent = mkUtxo(0xa0, 5_000_000n, otherKeyAddr);

    const intentRequiring = async (
      guard: Cardano.Credential,
      datum?: Cardano.PlutusData,
    ) =>
      new SubTransactionBuilder()
        .addInput(spent)
        .addOutput({ address: recipientAddr, value: { coins: 4_000_000n } })
        .requireTopLevelGuard(guard, datum)
        .build();

    it('copies the required top-level guards of a wrapped sub transaction to the top-level guards', async () => {
      const intent = await intentRequiring(keyHashCredential(batcherKey));

      const { transaction } = await balance({
        cbor: intent.toCbor(),
        resolvedUtxos: [spent],
      });

      const { body } = transaction.toCore();
      expect(body.requiredExtraSignatures).toEqual([batcherKey]);
      expect(body.guards).toBeUndefined();
      expect(transaction.body().subTransactions()?.values()[0].toCbor()).toBe(
        intent.toCbor(),
      );
      expectBalanced(transaction, [...walletUtxos, spent]);
    });

    it('adds the required guards of the template and its sub transactions after the guards it carries', async () => {
      const intent = await intentRequiring(keyHashCredential(batcherKey));
      const ownGuard = 'e4'.repeat(28);

      const { transaction, isBodyChanged } = await balance({
        cbor: suppliedTransaction(
          {
            requiredExtraSignatures: [templateKey as Crypto.Ed25519KeyHashHex],
            requiredTopLevelGuards: [
              { credential: keyHashCredential(ownGuard), datum: null },
              { credential: keyHashCredential(templateKey), datum: null },
            ],
          },
          {},
          [intent],
        ),
        resolvedUtxos: [spent],
      });

      expect(isBodyChanged).toBe(true);
      expect(transaction.toCore().body.requiredExtraSignatures).toEqual([
        templateKey,
        ownGuard,
        batcherKey,
      ]);
    });

    it('adds a script guard no datum marks as Plutus, in the credential form', async () => {
      const intent = await intentRequiring(nativeScriptGuard);

      const { transaction } = await balance({
        cbor: suppliedTransaction(
          {
            requiredExtraSignatures: [templateKey as Crypto.Ed25519KeyHashHex],
          },
          {},
          [intent],
        ),
        resolvedUtxos: [spent],
      });

      expect(transaction.toCore().body.guards).toEqual([
        keyHashCredential(templateKey),
        nativeScriptGuard,
      ]);
    });

    it('refuses a Plutus script guard whose script the supplied transaction lacks', async () => {
      const intent = await intentRequiring(nativeScriptGuard, unitDatum);

      const failure = await balance({
        cbor: intent.toCbor(),
        resolvedUtxos: [spent],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(UnsatisfiedGuardError);
      expect((failure as UnsatisfiedGuardError).credential).toEqual(
        nativeScriptGuard,
      );
      expect((failure as UnsatisfiedGuardError).missing).toBe('script');
    });

    it('refuses a Plutus script guard whose redeemer the supplied transaction lacks', async () => {
      const intent = await intentRequiring(plutusGuard, unitDatum);

      const failure = await balance({
        cbor: suppliedTransaction({}, { scripts: [dummyScript] }, [intent]),
        resolvedUtxos: [spent],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(UnsatisfiedGuardError);
      expect((failure as UnsatisfiedGuardError).credential).toEqual(
        plutusGuard,
      );
      expect((failure as UnsatisfiedGuardError).missing).toBe('redeemer');
    });

    it('balances around a Plutus script guard supplied with its script and redeemer', async () => {
      const intent = await intentRequiring(plutusGuard, unitDatum);
      const txEvaluator = makeEvaluator();

      const { transaction } = await balance({
        cbor: suppliedTransaction(
          { guards: [plutusGuard] },
          {
            scripts: [dummyScript],
            redeemers: [
              {
                purpose: Cardano.RedeemerPurpose.guarding,
                index: 0,
                data: unitDatum,
                executionUnits: { memory: 0, steps: 0 },
              },
            ],
          },
          [intent],
        ),
        resolvedUtxos: [spent],
        txEvaluator,
      });

      const { body, witness } = transaction.toCore();
      expect(body.guards).toEqual([plutusGuard]);
      expect(witness.redeemers).toEqual([
        {
          purpose: Cardano.RedeemerPurpose.guarding,
          index: 0,
          data: unitDatum,
          executionUnits: evaluatedBudget,
        },
      ]);
      expect(body.collaterals?.length).toBeGreaterThan(0);
      expect(txEvaluator.evaluate).toHaveBeenCalledTimes(1);
    });
  });

  describe('scripts', () => {
    const scriptUtxo = mkUtxo(0xff, 20_000_000n, dummyScriptAddr);
    const spendRedeemer: Cardano.Redeemer = {
      purpose: Cardano.RedeemerPurpose.spend,
      index: 0,
      data: unitDatum,
      executionUnits: { memory: 0, steps: 0 },
    };
    const scriptSpend = (body: Partial<Cardano.TxBody> = {}) =>
      suppliedTransaction(
        {
          inputs: [toTxIn(scriptUtxo)],
          outputs: [{ address: recipientAddr, value: { coins: 25_000_000n } }],
          ...body,
        },
        { scripts: [dummyScript], redeemers: [spendRedeemer] },
      );

    it('moves a spend redeemer to the index of its input among the balanced inputs', async () => {
      const txEvaluator = makeEvaluator();

      const { transaction } = await balance({
        cbor: scriptSpend(),
        resolvedUtxos: [scriptUtxo],
        txEvaluator,
      });

      const { body, witness } = transaction.toCore();
      const scriptInputIndex = [...body.inputs]
        .sort(compareTxIns)
        .findIndex(({ txId }) => txId === scriptUtxo[0].txId);
      expect(scriptInputIndex).toBeGreaterThan(0);
      expect(witness.redeemers).toEqual([
        {
          ...spendRedeemer,
          index: scriptInputIndex,
          executionUnits: evaluatedBudget,
        },
      ]);
      expect(witness.scripts).toEqual([dummyScript]);
      expect(body.scriptIntegrityHash).toBe(
        computeConwayScriptDataHash({
          costModels,
          usedLanguages: [Cardano.PlutusLanguageVersion.V3],
          redeemers: witness.redeemers!,
          datums: undefined,
        }),
      );
      const [evaluated] = vi.mocked(txEvaluator.evaluate).mock.calls[0];
      expect(evaluated.witness.redeemers?.[0].index).toBe(scriptInputIndex);
      expectBalanced(transaction, [...walletUtxos, scriptUtxo]);
    });

    it('posts collateral with its return and total when the supplied transaction posts none', async () => {
      const { transaction } = await balance({
        cbor: scriptSpend(),
        resolvedUtxos: [scriptUtxo],
      });

      const { body } = transaction.toCore();
      const collateralValue = (body.collaterals ?? []).reduce(
        (total, input) =>
          total +
          walletUtxos.find(([{ txId }]) => txId === input.txId)![1].value.coins,
        0n,
      );
      expect(body.collaterals?.length).toBeGreaterThan(0);
      expect(body.totalCollateral).toBe(
        (body.fee * BigInt(protocolParameters.collateralPercentage) + 99n) /
          100n,
      );
      expect(body.collateralReturn).toEqual({
        address: changeAddr,
        value: { coins: collateralValue - body.totalCollateral! },
      });
    });

    it('keeps the collateral the supplied transaction posts', async () => {
      const collateral = mkUtxo(0xc0, 8_000_000n, otherKeyAddr);
      const collateralReturn: Cardano.TxOut = {
        address: otherKeyAddr,
        value: { coins: 3_000_000n },
      };

      const { transaction } = await balance({
        cbor: scriptSpend({
          collaterals: [toTxIn(collateral)],
          collateralReturn,
          totalCollateral: 5_000_000n,
        }),
        resolvedUtxos: [scriptUtxo, collateral],
      });

      const { body } = transaction.toCore();
      expect(body.collaterals).toEqual([toTxIn(collateral)]);
      expect(body.collateralReturn).toEqual(collateralReturn);
      expect(body.totalCollateral).toBe(5_000_000n);
      expectBalanced(transaction, [...walletUtxos, scriptUtxo, collateral]);
    });

    it('derives the total and the return of its own collateral when the supplied transaction states neither', async () => {
      const ownCollateral = walletUtxos[2];

      const { transaction } = await balance({
        cbor: scriptSpend({ collaterals: [toTxIn(ownCollateral)] }),
        resolvedUtxos: [scriptUtxo],
      });

      const { body } = transaction.toCore();
      const totalCollateral =
        (body.fee * BigInt(protocolParameters.collateralPercentage) + 99n) /
        100n;
      expect(body.collaterals).toEqual([toTxIn(ownCollateral)]);
      expect(body.totalCollateral).toBe(totalCollateral);
      expect(body.collateralReturn).toEqual({
        address: changeAddr,
        value: { coins: ownCollateral[1].value.coins - totalCollateral },
      });
      expectBalanced(transaction, [...walletUtxos, scriptUtxo]);
    });

    it('derives the total and the return of its own collateral again, whatever amounts the supplied transaction states', async () => {
      const ownCollateral = walletUtxos[2];
      const { coins } = ownCollateral[1].value;

      for (const stated of [
        {
          totalCollateral: coins - 1_000_000n,
          collateralReturn: {
            address: changeAddr,
            value: { coins: 1_000_000n },
          },
        },
        { totalCollateral: coins },
      ]) {
        const { transaction } = await balance({
          cbor: scriptSpend({
            collaterals: [toTxIn(ownCollateral)],
            ...stated,
          }),
          resolvedUtxos: [scriptUtxo],
        });

        const { body } = transaction.toCore();
        const totalCollateral =
          (body.fee * BigInt(protocolParameters.collateralPercentage) + 99n) /
          100n;
        expect(body.collaterals).toEqual([toTxIn(ownCollateral)]);
        expect(body.totalCollateral).toBe(totalCollateral);
        expect(body.collateralReturn).toEqual({
          address: changeAddr,
          value: { coins: coins - totalCollateral },
        });
        expectBalanced(transaction, [...walletUtxos, scriptUtxo]);
      }
    });

    it('recognises its own collateral by the payment credential when it is given only as a resolved UTxO', async () => {
      const ownCollateral = mkUtxo(0xc0, 40_000_000n, changeAddr);
      const stated = {
        collaterals: [toTxIn(ownCollateral)],
        totalCollateral: 39_000_000n,
        collateralReturn: {
          address: changeAddr,
          value: { coins: 1_000_000n },
        },
      };
      const overrides = {
        cbor: scriptSpend(stated),
        resolvedUtxos: [scriptUtxo, ownCollateral],
      };

      const foreign = await balance(overrides);
      const own = await balance({
        ...overrides,
        isOwnKeyHash: keyHash => keyHash === changeKeyHash,
      });

      expect(foreign.transaction.toCore().body.totalCollateral).toBe(
        stated.totalCollateral,
      );
      const { body } = own.transaction.toCore();
      const totalCollateral =
        (body.fee * BigInt(protocolParameters.collateralPercentage) + 99n) /
        100n;
      expect(body.collaterals).toEqual(stated.collaterals);
      expect(body.totalCollateral).toBe(totalCollateral);
      expect(body.collateralReturn).toEqual({
        address: changeAddr,
        value: { coins: 40_000_000n - totalCollateral },
      });
    });

    it('refuses its own collateral, given only as a resolved UTxO, with a return to another address', async () => {
      const ownCollateral = mkUtxo(0xc0, 40_000_000n, changeAddr);

      const failure = await balance({
        cbor: scriptSpend({
          collaterals: [toTxIn(ownCollateral)],
          totalCollateral: 5_000_000n,
          collateralReturn: {
            address: otherKeyAddr,
            value: { coins: 35_000_000n },
          },
        }),
        resolvedUtxos: [scriptUtxo, ownCollateral],
        isOwnKeyHash: keyHash => keyHash === changeKeyHash,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('collateral');
    });

    it('resolves the dedicated collateral UTxO the supplied transaction posts', async () => {
      const dedicated = mkUtxo(0xc0, 5_000_000n, changeAddr);

      const { transaction } = await balance({
        cbor: scriptSpend({ collaterals: [toTxIn(dedicated)] }),
        resolvedUtxos: [scriptUtxo],
        collateralUtxos: [dedicated],
      });

      const { body } = transaction.toCore();
      const totalCollateral =
        (body.fee * BigInt(protocolParameters.collateralPercentage) + 99n) /
        100n;
      expect(body.collaterals).toEqual([toTxIn(dedicated)]);
      expect(body.totalCollateral).toBe(totalCollateral);
      expect(body.collateralReturn).toEqual({
        address: changeAddr,
        value: { coins: 5_000_000n - totalCollateral },
      });
      expectBalanced(transaction, [...walletUtxos, scriptUtxo, dedicated]);
    });

    it('refuses its own collateral posted among more collateral inputs than the maximum', async () => {
      const ownUtxos = [...walletUtxos, mkUtxo(4, 7_000_000n, changeAddr)];
      expect(ownUtxos.length).toBeGreaterThan(
        protocolParameters.maxCollateralInputs,
      );

      const failure = await balance({
        cbor: scriptSpend({ collaterals: ownUtxos.map(toTxIn) }),
        availableUtxos: ownUtxos,
        resolvedUtxos: [scriptUtxo],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('collateral');
      expect((failure as CannotBalanceError).message).toContain(
        'above the maximum of 3',
      );
    });

    it('hashes the language of a script only an output it creates carries, from Dijkstra on', async () => {
      const deploying = suppliedTransaction(
        {
          inputs: [toTxIn(scriptUtxo)],
          outputs: [
            {
              address: recipientAddr,
              value: { coins: 25_000_000n },
              scriptReference: dummyScript,
            },
          ],
        },
        { redeemers: [spendRedeemer] },
      );
      const hashOver = (
        transaction: Serialization.Transaction,
        usedLanguages: Cardano.PlutusLanguageVersion[],
      ) =>
        computeConwayScriptDataHash({
          costModels,
          usedLanguages,
          redeemers: transaction.toCore().witness.redeemers!,
          datums: undefined,
        });

      const dijkstra = await balance({
        cbor: deploying,
        resolvedUtxos: [scriptUtxo],
        protocolParameters: {
          ...protocolParameters,
          protocolVersion: { major: 12, minor: 0 },
        },
      });
      const conway = await balance({
        cbor: deploying,
        resolvedUtxos: [scriptUtxo],
        protocolParameters: {
          ...protocolParameters,
          protocolVersion: { major: 11, minor: 0 },
        },
      });

      expect(dijkstra.transaction.toCore().body.scriptIntegrityHash).toBe(
        hashOver(dijkstra.transaction, [Cardano.PlutusLanguageVersion.V3]),
      );
      expect(conway.transaction.toCore().body.scriptIntegrityHash).toBe(
        hashOver(conway.transaction, []),
      );
    });

    it('fails with a typed error when the cost model of a language its scripts use is missing', async () => {
      const failure = await balance({
        cbor: scriptSpend(),
        resolvedUtxos: [scriptUtxo],
        costModels: new Map(),
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(MissingCostModelError);
      expect((failure as MissingCostModelError).language).toBe(
        Cardano.PlutusLanguageVersion.V3,
      );
    });

    it('refuses its own collateral supplied with a return to another address', async () => {
      const ownCollateral = walletUtxos[2];

      const failure = await balance({
        cbor: scriptSpend({
          collaterals: [toTxIn(ownCollateral)],
          collateralReturn: {
            address: otherKeyAddr,
            value: { coins: 25_000_000n },
          },
          totalCollateral: 5_000_000n,
        }),
        resolvedUtxos: [scriptUtxo],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('collateral');
    });

    it('refuses to rebuild a collateral return that carries a reference script, from Dijkstra on', async () => {
      const ownCollateral = walletUtxos[2];
      const carryingScript = async (major: number) =>
        balance({
          cbor: scriptSpend({
            collaterals: [toTxIn(ownCollateral)],
            collateralReturn: {
              address: changeAddr,
              value: { coins: ownCollateral[1].value.coins - 5_000_000n },
              scriptReference: dummyScript,
            },
            totalCollateral: 5_000_000n,
          }),
          resolvedUtxos: [scriptUtxo],
          protocolParameters: {
            ...protocolParameters,
            protocolVersion: { major, minor: 0 },
          },
        });

      const failure = await carryingScript(12).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('collateral');
      expect((failure as CannotBalanceError).message).toContain(
        'carries a reference script on its collateral return',
      );
      const { transaction } = await carryingScript(11);
      expect(
        transaction.toCore().body.collateralReturn?.scriptReference,
      ).toBeUndefined();
    });

    it('refuses its own collateral when it cannot cover the collateral the fee may need', async () => {
      const failure = await balance({
        cbor: scriptSpend({ collaterals: [toTxIn(walletUtxos[0])] }),
        resolvedUtxos: [scriptUtxo],
        protocolParameters: {
          ...protocolParameters,
          collateralPercentage: 1000,
        },
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('collateral');
    });

    it('returns the fee saved by evaluation to its own change, never to a supplied output', async () => {
      const suppliedOutput: Cardano.TxOut = {
        address: changeAddr,
        value: { coins: 40_000_000n },
      };

      const { transaction } = await balance({
        cbor: scriptSpend({ outputs: [suppliedOutput] }),
        resolvedUtxos: [scriptUtxo],
      });

      const { outputs } = transaction.toCore().body;
      expect(outputs[0]).toEqual(suppliedOutput);
      expect(outputs.length).toBeGreaterThan(1);
      expect(outputs[1].value.coins).toBeLessThan(40_000_000n);
      expectBalanced(transaction, [...walletUtxos, scriptUtxo]);
    });

    it('fails with a typed error when evaluation fails', async () => {
      const failure = await balance({
        cbor: scriptSpend(),
        resolvedUtxos: [scriptUtxo],
        txEvaluator: failingEvaluator,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(EvaluationFailedError);
      expect((failure as EvaluationFailedError).message).toContain(
        'script returned False',
      );
    });

    it('fails with a typed error when the evaluator skips a redeemer', async () => {
      await expect(
        balance({
          cbor: scriptSpend(),
          resolvedUtxos: [scriptUtxo],
          txEvaluator: { evaluate: async () => [] },
        }),
      ).rejects.toBeInstanceOf(EvaluationFailedError);
    });

    it('evaluates an already balanced transaction and returns it as supplied', async () => {
      const { transaction: balanced } = await balance({
        cbor: scriptSpend(),
        resolvedUtxos: [scriptUtxo],
      });
      const cbor = balanced.toCbor();
      const txEvaluator = makeEvaluator();

      const result = await balance({
        cbor,
        resolvedUtxos: [scriptUtxo],
        txEvaluator,
      });

      expect(result.isBodyChanged).toBe(false);
      expect(result.transaction.toCbor()).toBe(cbor);
      expect(txEvaluator.evaluate).toHaveBeenCalledTimes(1);
      await expect(
        balance({
          cbor,
          resolvedUtxos: [scriptUtxo],
          txEvaluator: failingEvaluator,
        }),
      ).rejects.toBeInstanceOf(EvaluationFailedError);
    });

    describe('a transaction that is already balanced', () => {
      const balancedScriptSpend = async () => {
        const { transaction } = await balance({
          cbor: scriptSpend(),
          resolvedUtxos: [scriptUtxo],
        });
        return transaction;
      };
      const withCollateralFields = (
        transaction: Serialization.Transaction,
        fields: Pick<Cardano.TxBody, 'collateralReturn' | 'totalCollateral'>,
      ) => {
        const core = transaction.toCore();
        return serializeTransaction({
          ...core,
          body: { ...core.body, ...fields },
        }).toCbor();
      };

      it('is refused when a redeemer declares less than its script needs', async () => {
        const cbor = (await balancedScriptSpend()).toCbor();

        for (const budget of [
          { ...evaluatedBudget, memory: evaluatedBudget.memory + 1 },
          { ...evaluatedBudget, steps: evaluatedBudget.steps + 1 },
        ]) {
          const failure = await balance({
            cbor,
            resolvedUtxos: [scriptUtxo],
            txEvaluator: makeEvaluator(budget),
          }).catch((error: unknown) => error);

          expect(failure).toBeInstanceOf(EvaluationFailedError);
          expect((failure as EvaluationFailedError).message).toContain(
            'below the',
          );
        }
      });

      it('is returned as supplied when its redeemers declare more than their scripts need', async () => {
        const cbor = (await balancedScriptSpend()).toCbor();

        const result = await balance({
          cbor,
          resolvedUtxos: [scriptUtxo],
          txEvaluator: makeEvaluator({ memory: 1, steps: 1 }),
        });

        expect(result.isBodyChanged).toBe(false);
        expect(result.transaction.toCbor()).toBe(cbor);
      });

      it('is refused when the evaluator skips a redeemer', async () => {
        const cbor = (await balancedScriptSpend()).toCbor();

        await expect(
          balance({
            cbor,
            resolvedUtxos: [scriptUtxo],
            txEvaluator: { evaluate: async () => [] },
          }),
        ).rejects.toBeInstanceOf(EvaluationFailedError);
      });

      const ownCollateralOf = (transaction: Serialization.Transaction) => {
        const collaterals = transaction.toCore().body.collaterals ?? [];
        expect(collaterals).toHaveLength(1);
        return walletUtxos.find(
          ([{ txId }]) => txId === collaterals[0].txId,
        )![1].value.coins;
      };
      const returning = (coins: bigint): Cardano.TxOut => ({
        address: changeAddr,
        value: { coins },
      });

      it('is returned as supplied when the total it states for its own collateral is at the bound', async () => {
        const balanced = await balancedScriptSpend();
        const cbor = withCollateralFields(balanced, {
          collateralReturn: returning(ownCollateralOf(balanced) - 5_000_000n),
          totalCollateral: 5_000_000n,
        });

        const result = await balance({ cbor, resolvedUtxos: [scriptUtxo] });

        expect(result.isBodyChanged).toBe(false);
        expect(result.transaction.toCbor()).toBe(cbor);
      });

      it('is refused when the total it states for its own collateral is above the bound', async () => {
        const balanced = await balancedScriptSpend();
        const txEvaluator = makeEvaluator();

        const failure = await balance({
          cbor: withCollateralFields(balanced, {
            collateralReturn: returning(ownCollateralOf(balanced) - 5_000_001n),
            totalCollateral: 5_000_001n,
          }),
          resolvedUtxos: [scriptUtxo],
          txEvaluator,
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).reason).toBe('collateral');
        expect(txEvaluator.evaluate).not.toHaveBeenCalled();
      });

      const postingCollateral = (
        transaction: Serialization.Transaction,
        collateral: Cardano.Utxo,
        fields: Pick<Cardano.TxBody, 'collateralReturn' | 'totalCollateral'>,
      ) => {
        const core = transaction.toCore();
        return serializeTransaction({
          ...core,
          body: { ...core.body, collaterals: [toTxIn(collateral)], ...fields },
        }).toCbor();
      };

      it('is refused when collateral another party funds does not cover its fee', async () => {
        const balanced = await balancedScriptSpend();
        const { fee } = balanced.toCore().body;
        const required =
          (fee * BigInt(protocolParameters.collateralPercentage) + 99n) / 100n;
        const post = async (coins: bigint) => {
          const collateral = mkUtxo(0xc2, coins, recipientAddr);
          return balance({
            cbor: postingCollateral(balanced, collateral, {
              collateralReturn: undefined,
              totalCollateral: undefined,
            }),
            resolvedUtxos: [scriptUtxo, collateral],
          });
        };

        const failure = await post(required - 1n).catch(
          (error: unknown) => error,
        );
        const covered = await post(required);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).reason).toBe('collateral');
        expect(covered.isBodyChanged).toBe(false);
      });

      it('is refused when the collateral return leaves out a token the collateral inputs hold', async () => {
        const balanced = await balancedScriptSpend();
        const token = Cardano.AssetId.fromParts(
          Cardano.PolicyId('ab'.repeat(28)),
          Cardano.AssetName('aa'),
        );
        const [collateralTxIn, collateralOutput] = mkUtxo(
          0xc2,
          8_000_000n,
          recipientAddr,
        );
        const collateral: Cardano.Utxo = [
          collateralTxIn,
          {
            ...collateralOutput,
            value: { coins: 8_000_000n, assets: new Map([[token, 7n]]) },
          },
        ];
        const post = async (assets?: Cardano.TokenMap) =>
          balance({
            cbor: postingCollateral(balanced, collateral, {
              collateralReturn: {
                address: recipientAddr,
                value: { coins: 3_000_000n, ...(assets && { assets }) },
              },
              totalCollateral: 5_000_000n,
            }),
            resolvedUtxos: [scriptUtxo, collateral],
          });

        const missing = await post().catch((error: unknown) => error);
        const short = await post(new Map([[token, 6n]])).catch(
          (error: unknown) => error,
        );
        const returned = await post(new Map([[token, 7n]]));

        for (const failure of [missing, short]) {
          expect(failure).toBeInstanceOf(CannotBalanceError);
          expect((failure as CannotBalanceError).reason).toBe('collateral');
          expect((failure as CannotBalanceError).message).toContain(
            'its collateral return holds',
          );
        }
        expect(returned.isBodyChanged).toBe(false);
      });

      it('is refused when the total it states for collateral another party funds differs from what the inputs hold', async () => {
        const collateral = mkUtxo(0xc2, 40_000_000n, recipientAddr);

        const failure = await balance({
          cbor: postingCollateral(await balancedScriptSpend(), collateral, {
            collateralReturn: undefined,
            totalCollateral: 1_000_000n,
          }),
          resolvedUtxos: [scriptUtxo, collateral],
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).message).toContain(
          'states a total collateral',
        );
      });

      it('is refused when the total it states is smaller than its own collateral less the return', async () => {
        const collateral = mkUtxo(0xc1, 1_000_000_000n, changeAddr);
        const txEvaluator = makeEvaluator();

        const failure = await balance({
          cbor: postingCollateral(await balancedScriptSpend(), collateral, {
            collateralReturn: undefined,
            totalCollateral: 1_000_000n,
          }),
          resolvedUtxos: [scriptUtxo],
          collateralUtxos: [collateral],
          txEvaluator,
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).reason).toBe('collateral');
        expect((failure as CannotBalanceError).message).toContain(
          'states a total collateral',
        );
        expect(txEvaluator.evaluate).not.toHaveBeenCalled();
      });

      it('is returned as supplied when the total it states is its own collateral less the return, within the bound', async () => {
        const collateral = mkUtxo(0xc1, 1_000_000_000n, changeAddr);
        const cbor = postingCollateral(
          await balancedScriptSpend(),
          collateral,
          {
            collateralReturn: returning(999_000_000n),
            totalCollateral: 1_000_000n,
          },
        );

        const result = await balance({
          cbor,
          resolvedUtxos: [scriptUtxo],
          collateralUtxos: [collateral],
        });

        expect(result.isBodyChanged).toBe(false);
        expect(result.transaction.toCbor()).toBe(cbor);
      });

      it('is returned as supplied when it posts a 5 ADA UTxO of its own whole, with neither a return nor a total', async () => {
        const collateral = mkUtxo(0xc1, 5_000_000n, changeAddr);
        const cbor = postingCollateral(
          await balancedScriptSpend(),
          collateral,
          {
            collateralReturn: undefined,
            totalCollateral: undefined,
          },
        );

        const result = await balance({
          cbor,
          resolvedUtxos: [scriptUtxo],
          collateralUtxos: [collateral],
        });

        expect(result.isBodyChanged).toBe(false);
        expect(result.transaction.toCbor()).toBe(cbor);
      });

      it('is refused when it posts a 6 ADA UTxO of its own whole, with neither a return nor a total', async () => {
        const collateral = mkUtxo(0xc1, 6_000_000n, changeAddr);

        const failure = await balance({
          cbor: postingCollateral(await balancedScriptSpend(), collateral, {
            collateralReturn: undefined,
            totalCollateral: undefined,
          }),
          resolvedUtxos: [scriptUtxo],
          collateralUtxos: [collateral],
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).reason).toBe('collateral');
      });

      it('is returned as supplied when its own collateral less the return is at the bound and it states no total', async () => {
        const balanced = await balancedScriptSpend();
        const cbor = withCollateralFields(balanced, {
          collateralReturn: returning(ownCollateralOf(balanced) - 5_000_000n),
          totalCollateral: undefined,
        });

        const result = await balance({ cbor, resolvedUtxos: [scriptUtxo] });

        expect(result.isBodyChanged).toBe(false);
        expect(result.transaction.toCbor()).toBe(cbor);
      });

      it('is refused when its own collateral less the return is above the bound and it states no total', async () => {
        const balanced = await balancedScriptSpend();

        const failure = await balance({
          cbor: withCollateralFields(balanced, {
            collateralReturn: returning(ownCollateralOf(balanced) - 5_000_001n),
            totalCollateral: undefined,
          }),
          resolvedUtxos: [scriptUtxo],
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).reason).toBe('collateral');
      });

      it('is returned as supplied when its own collateral is within what the ledger could require, above 5 ADA', async () => {
        const parameters = {
          ...protocolParameters,
          collateralPercentage: 1000,
        };
        const { transaction: balanced } = await balance({
          cbor: scriptSpend(),
          resolvedUtxos: [scriptUtxo],
          protocolParameters: parameters,
        });
        const cbor = withCollateralFields(balanced, {
          collateralReturn: returning(ownCollateralOf(balanced) - 20_000_000n),
          totalCollateral: 20_000_000n,
        });

        const result = await balance({
          cbor,
          resolvedUtxos: [scriptUtxo],
          protocolParameters: parameters,
        });

        expect(result.isBodyChanged).toBe(false);
        expect(result.transaction.toCbor()).toBe(cbor);
        await expect(
          balance({ cbor, resolvedUtxos: [scriptUtxo] }),
        ).rejects.toBeInstanceOf(CannotBalanceError);
      });

      it('is refused when it posts its own collateral with neither a return nor a total', async () => {
        const txEvaluator = makeEvaluator();
        const failure = await balance({
          cbor: withCollateralFields(await balancedScriptSpend(), {
            collateralReturn: undefined,
            totalCollateral: undefined,
          }),
          resolvedUtxos: [scriptUtxo],
          txEvaluator,
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).reason).toBe('collateral');
        expect(txEvaluator.evaluate).not.toHaveBeenCalled();
      });

      it('is refused when it returns its own collateral to another address', async () => {
        const balanced = await balancedScriptSpend();
        const { collateralReturn } = balanced.toCore().body;

        const failure = await balance({
          cbor: withCollateralFields(balanced, {
            collateralReturn: { ...collateralReturn!, address: otherKeyAddr },
          }),
          resolvedUtxos: [scriptUtxo],
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(CannotBalanceError);
        expect((failure as CannotBalanceError).reason).toBe('collateral');
      });

      it('is returned as supplied when the collateral it posts is not its own', async () => {
        const core = (await balancedScriptSpend()).toCore();
        const collateral = mkUtxo(0xc0, 8_000_000n, otherKeyAddr);
        const cbor = serializeTransaction({
          ...core,
          body: {
            ...core.body,
            collaterals: [toTxIn(collateral)],
            collateralReturn: undefined,
            totalCollateral: undefined,
          },
        }).toCbor();

        const result = await balance({
          cbor,
          resolvedUtxos: [scriptUtxo, collateral],
        });

        expect(result.isBodyChanged).toBe(false);
        expect(result.transaction.toCbor()).toBe(cbor);
      });
    });

    it('moves each spend redeemer with its input when its own input sorts between them', async () => {
      const first = mkUtxo(0x10, 20_000_000n, dummyScriptAddr);
      const second = mkUtxo(0xf0, 20_000_000n, dummyScriptAddr);
      const own = mkUtxo(0x80, 60_000_000n, changeAddr);
      const firstData = Serialization.PlutusData.fromCbor(
        HexBlob('01'),
      ).toCore();
      const secondData = Serialization.PlutusData.fromCbor(
        HexBlob('02'),
      ).toCore();

      const { transaction } = await balance({
        cbor: suppliedTransaction(
          {
            inputs: [toTxIn(second), toTxIn(first)],
            outputs: [
              { address: recipientAddr, value: { coins: 60_000_000n } },
            ],
          },
          {
            scripts: [dummyScript],
            redeemers: [
              { ...spendRedeemer, index: 0, data: firstData },
              { ...spendRedeemer, index: 1, data: secondData },
            ],
          },
        ),
        availableUtxos: [own],
        resolvedUtxos: [first, second],
      });

      const { body, witness } = transaction.toCore();
      const sortedIds = [...body.inputs]
        .sort(compareTxIns)
        .map(({ txId }) => txId);
      expect(sortedIds).toEqual([first[0].txId, own[0].txId, second[0].txId]);
      expect(
        witness.redeemers?.map(({ index, data }) => ({ index, data })),
      ).toEqual([
        { index: 0, data: firstData },
        { index: 2, data: secondData },
      ]);
    });

    it('keeps a mint redeemer at the index it was supplied with', async () => {
      const assetId = Cardano.AssetId(`${dummyScriptHash}00`);
      const mintRedeemer: Cardano.Redeemer = {
        ...spendRedeemer,
        purpose: Cardano.RedeemerPurpose.mint,
      };

      const { transaction } = await balance({
        cbor: suppliedTransaction(
          {
            inputs: [toTxIn(scriptUtxo)],
            outputs: [
              {
                address: recipientAddr,
                value: {
                  coins: 25_000_000n,
                  assets: new Map([[assetId, 1n]]),
                },
              },
            ],
            mint: new Map([[assetId, 1n]]),
          },
          {
            scripts: [dummyScript],
            redeemers: [spendRedeemer, mintRedeemer],
          },
        ),
        resolvedUtxos: [scriptUtxo],
      });

      const redeemers = transaction.toCore().witness.redeemers ?? [];
      const indexOf = (purpose: Cardano.RedeemerPurpose) =>
        redeemers.find(redeemer => redeemer.purpose === purpose)?.index;
      expect(redeemers).toHaveLength(2);
      expect(indexOf(Cardano.RedeemerPurpose.mint)).toBe(0);
      expect(indexOf(Cardano.RedeemerPurpose.spend)).toBeGreaterThan(0);
      expectBalanced(transaction, [...walletUtxos, scriptUtxo]);
    });

    it('refuses to balance a transaction with a voting redeemer', async () => {
      const failure = await balance({
        cbor: suppliedTransaction(
          {},
          {
            scripts: [dummyScript],
            redeemers: [
              { ...spendRedeemer, purpose: Cardano.RedeemerPurpose.vote },
            ],
          },
        ),
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe(
        'unsupportedRedeemer',
      );
    });
  });

  describe('existing witnesses', () => {
    const foreignKey = 'aa'.repeat(32) as Crypto.Ed25519PublicKeyHex;
    const ownKey = 'bb'.repeat(32) as Crypto.Ed25519PublicKeyHex;
    const signature = 'f'.repeat(128) as Crypto.Ed25519SignatureHex;
    const unbalanced = (signatures: Cardano.Signatures) =>
      suppliedTransaction(
        { outputs: [{ address: recipientAddr, value: { coins: 5_000_000n } }] },
        { signatures },
      );
    const isOwnKeyHash = (keyHash: Crypto.Ed25519KeyHashHex) =>
      keyHash === keyHashOf(ownKey);

    it('refuses to balance a transaction a foreign key already witnessed', async () => {
      const failure = await balance({
        cbor: unbalanced(
          new Map([
            [ownKey, signature],
            [foreignKey, signature],
          ]),
        ),
        isOwnKeyHash,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(BodyLockedError);
      expect((failure as BodyLockedError).foreignKeyHashes).toEqual([
        keyHashOf(foreignKey),
      ]);
    });

    it('refuses to balance a transaction a foreign key already witnessed as a bootstrap witness', async () => {
      const failure = await balance({
        cbor: suppliedTransaction(
          {
            outputs: [{ address: recipientAddr, value: { coins: 5_000_000n } }],
          },
          {
            bootstrap: [
              {
                key: foreignKey,
                signature,
                chainCode: 'cc'.repeat(32) as HexBlob,
                addressAttributes: Base64Blob('oA=='),
              },
            ],
          },
        ),
        isOwnKeyHash,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(BodyLockedError);
      expect((failure as BodyLockedError).foreignKeyHashes).toEqual([
        keyHashOf(foreignKey),
      ]);
    });

    it('drops the witnesses of its own keys, which balancing invalidates', async () => {
      const { transaction, isBodyChanged } = await balance({
        cbor: unbalanced(new Map([[ownKey, signature]])),
        isOwnKeyHash,
      });

      expect(isBodyChanged).toBe(true);
      expect(transaction.toCore().witness.signatures.size).toBe(0);
      expectBalanced(transaction, walletUtxos);
    });
  });

  describe('transactions that cannot be balanced', () => {
    const reasonOf = async (
      overrides: Parameters<typeof balance>[0],
    ): Promise<unknown> => {
      const failure = await balance(overrides).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CannotBalanceError);
      return (failure as CannotBalanceError).reason;
    };
    const payment = (coins: bigint) =>
      suppliedTransaction({
        outputs: [{ address: recipientAddr, value: { coins } }],
      });

    it('reports insufficient funds', async () => {
      expect(await reasonOf({ cbor: payment(100_000_000n) })).toBe(
        'insufficientFunds',
      );
    });

    it('reports a supplied output below its minimum UTxO value', async () => {
      expect(await reasonOf({ cbor: payment(1000n) })).toBe('minimumUtxoValue');
    });

    it('reports a supplied output whose value is above the maximum value size', async () => {
      const holding = (tokenCount: number): Cardano.Value => ({
        coins: 50_000_000n,
        assets: new Map(
          Array.from({ length: tokenCount }, (_, index) => [
            Cardano.AssetId.fromParts(
              Cardano.PolicyId('ab'.repeat(28)),
              Cardano.AssetName(index.toString(16).padStart(64, '0')),
            ),
            1n,
          ]),
        ),
      });
      const spending = (value: Cardano.Value) => {
        const [txIn, output] = mkUtxo(0xa0, 60_000_000n, otherKeyAddr);
        const spent: Cardano.Utxo = [txIn, { ...output, value }];
        return {
          cbor: suppliedTransaction({
            inputs: [toTxIn(spent)],
            outputs: [{ address: recipientAddr, value }],
          }),
          resolvedUtxos: [spent],
        };
      };
      const sizeOf = (value: Cardano.Value) =>
        Serialization.Value.fromCore(value).toCbor().length / 2;

      const within = await balance(spending(holding(100)));

      expect(sizeOf(holding(100))).toBeLessThanOrEqual(
        protocolParameters.maxValueSize,
      );
      expect(sizeOf(holding(130))).toBeGreaterThan(
        protocolParameters.maxValueSize,
      );
      expect(within.isBodyChanged).toBe(true);
      expect(await reasonOf(spending(holding(130)))).toBe('outputValueSize');
    });

    it('reports a balanced transaction above the maximum size', async () => {
      expect(
        await reasonOf({
          cbor: payment(5_000_000n),
          protocolParameters: { ...protocolParameters, maxTxSize: 200 },
        }),
      ).toBe('transactionSize');
    });

    it('reports a transaction supplied balanced above the maximum size', async () => {
      const built = await new TransactionBuilder(
        Cardano.NetworkMagics.Preprod,
        protocolParameters,
      )
        .setChangeAddress(changeAddr)
        .setUnspentOutputs(walletUtxos)
        .useCoinSelector(new LargeFirstCoinSelector())
        .transferValue(recipientAddr, { coins: 5_000_000n })
        .build();
      const cbor = built.toCbor();

      expect((await balance({ cbor })).isBodyChanged).toBe(false);
      expect(
        await reasonOf({
          cbor,
          protocolParameters: {
            ...protocolParameters,
            maxTxSize: cbor.length / 2 - 1,
          },
        }),
      ).toBe('transactionSize');
    });

    it('reports change below its minimum UTxO value', async () => {
      class SubMinAdaChangeCoinSelector extends LargeFirstCoinSelector {
        public select(params: CoinSelectorParams): CoinSelectorResult {
          return {
            selection: params.availableUtxo,
            remaining: [],
            changeOutputs: [
              { address: params.changeAddress, value: { coins: 1n } },
            ],
          };
        }
      }

      const failure = await balance({
        cbor: payment(5_000_000n),
        coinSelector: new SubMinAdaChangeCoinSelector(),
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('minimumUtxoValue');
      expect((failure as CannotBalanceError).source).toBeInstanceOf(
        ChangeBelowMinimumError,
      );
    });

    it('reports a fee and a selection that do not settle', async () => {
      class NeverBalancingCoinSelector extends LargeFirstCoinSelector {
        public select({
          availableUtxo,
        }: CoinSelectorParams): CoinSelectorResult {
          return { selection: availableUtxo, remaining: [], changeOutputs: [] };
        }
      }

      const failure = await balance({
        cbor: payment(5_000_000n),
        coinSelector: new NeverBalancingCoinSelector(),
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('balancingExhausted');
      expect((failure as CannotBalanceError).source).toBeInstanceOf(
        BalancingExhaustedError,
      );
    });

    it('reports a fee that does not cover the execution units its scripts measure', async () => {
      const scriptUtxo = mkUtxo(0xff, 20_000_000n, dummyScriptAddr);

      const failure = await balance({
        cbor: suppliedTransaction(
          {
            inputs: [toTxIn(scriptUtxo)],
            outputs: [
              { address: recipientAddr, value: { coins: 25_000_000n } },
            ],
          },
          {
            scripts: [dummyScript],
            redeemers: [
              {
                purpose: Cardano.RedeemerPurpose.spend,
                index: 0,
                data: unitDatum,
                executionUnits: { memory: 0, steps: 0 },
              },
            ],
          },
        ),
        resolvedUtxos: [scriptUtxo],
        txEvaluator: makeEvaluator({
          memory: 20_000_000,
          steps: 20_000_000_000,
        }),
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CannotBalanceError);
      expect((failure as CannotBalanceError).reason).toBe('feeShortfall');
      expect((failure as CannotBalanceError).source).toBeInstanceOf(
        EvaluatedFeeShortfallError,
      );
    });

    it('reports collateral the wallet cannot post', async () => {
      const scriptUtxo = mkUtxo(0xff, 20_000_000n, dummyScriptAddr);

      expect(
        await reasonOf({
          cbor: suppliedTransaction(
            { inputs: [toTxIn(scriptUtxo)] },
            {
              scripts: [dummyScript],
              redeemers: [
                {
                  purpose: Cardano.RedeemerPurpose.spend,
                  index: 0,
                  data: unitDatum,
                  executionUnits: { memory: 0, steps: 0 },
                },
              ],
            },
          ),
          resolvedUtxos: [scriptUtxo],
          collateralUtxos: [mkUtxo(0xc0, 1_000_000n, changeAddr)],
        }),
      ).toBe('collateral');
    });
  });
});
