import {
  blake2b,
  Ed25519KeyHashHex,
  Hash28ByteBase16,
} from '@lace-lib/cardano-crypto';
import { HexBlob, InvalidArgumentError } from '@lace-lib/cardano-util';
import { dummyLogger as logger } from 'ts-log';

import {
  Milliseconds,
  Serialization,
  transactionSummaryInspector,
} from '../../src';
import * as Cardano from '../../src/Cardano';
import { inspectTransactionReview } from '../../src/util/transactionReview';

import { createDijkstraBatchFixture } from './dijkstraBatchFixture';
import { createMockAssetProvider, createMockUtxoResolver } from './mocks';

import type { TransactionReviewArgs } from '../../src/util/transactionReview';
import type {
  Ed25519PublicKeyHex,
  Ed25519SignatureHex,
} from '@lace-lib/cardano-crypto';

const { actors, cbor, externalUtxos, hydratedTx, mintedAssetId, subTxIds, tx } =
  createDijkstraBatchFixture();
const serializedTx = Serialization.Transaction.fromCbor(cbor);

const foreignRewardAccount = Cardano.RewardAccount(
  'stake_test1up7pvfq8zn4quy45r2g572290p9vf99mr9tn7r9xrgy2l2qdsf58d',
);
const ownPaymentKeyHash = Ed25519KeyHashHex(
  Cardano.Address.fromBech32(actors.walletAddress)
    .asBase()!
    .getPaymentCredential().hash,
);
const ownStakeKeyHash = Ed25519KeyHashHex(
  Cardano.RewardAccount.toHash(actors.walletRewardAccount),
);
const foreignKeyHash = Ed25519KeyHashHex(
  '00112233445566778899aabbccddeeff00112233445566778899aabb',
);
const scriptHash = Hash28ByteBase16(
  'aabbccddeeff00112233445566778899aabbccddeeff001122334455',
);

const walletUtxoId = Cardano.TransactionId(
  '3000000000000000000000000000000000000000000000000000000000000003',
);
const counterpartyUtxoId = Cardano.TransactionId(
  '1000000000000000000000000000000000000000000000000000000000000001',
);
const unknownUtxoId = Cardano.TransactionId(
  '7000000000000000000000000000000000000000000000000000000000000007',
);
const tokenUtxoId = Cardano.TransactionId(
  '4000000000000000000000000000000000000000000000000000000000000004',
);
const walletInput: Cardano.TxIn = { index: 0, txId: walletUtxoId };
const walletTokenInput: Cardano.TxIn = { index: 0, txId: tokenUtxoId };
const counterpartyInput: Cardano.TxIn = { index: 0, txId: counterpartyUtxoId };

const protocolParameters = {
  poolDeposit: 500_000_000,
  stakeKeyDeposit: 2_000_000,
};

const args: TransactionReviewArgs = {
  inputResolver: createMockUtxoResolver([
    ...externalUtxos,
    [
      { ...walletTokenInput, address: actors.walletAddress },
      {
        address: actors.walletAddress,
        value: { assets: new Map([[mintedAssetId, 40n]]), coins: 2_000_000n },
      },
    ],
  ]),
  ownAddresses: [actors.walletAddress],
  ownKeyHashes: [ownPaymentKeyHash, ownStakeKeyHash],
  ownRewardAccounts: [actors.walletRewardAccount],
  protocolParameters,
};

const emptyWitness = (): Cardano.Witness => ({ signatures: new Map() });

const payTo = (
  address: Cardano.PaymentAddress,
  coins: bigint,
): Cardano.TxOut => ({ address, value: { coins } });

const createSubTransaction = (
  body: Partial<Cardano.SubTransactionBody>,
): Cardano.SubTransaction & { id: Cardano.TransactionId } => {
  const subTransaction: Cardano.SubTransaction = {
    body: { inputs: [], outputs: [], ...body },
    witness: emptyWitness(),
  };
  return {
    ...subTransaction,
    id: Serialization.SubTransaction.fromCore(subTransaction).getId(),
  };
};

const createTx = (body: Partial<Cardano.TxBody>): Cardano.Tx => ({
  body: { fee: 200_000n, inputs: [], outputs: [], ...body },
  id: Cardano.TransactionId(
    '8000000000000000000000000000000000000000000000000000000000000008',
  ),
  witness: emptyWitness(),
});

const reviewSubTransaction = async (
  body: Partial<Cardano.SubTransactionBody>,
  reviewArgs = args,
) => {
  const review = await inspectTransactionReview(
    createTx({ subTransactions: [createSubTransaction(body)] }),
    reviewArgs,
  );
  return review.subTransactions[0];
};

const keyCredential = (hash: Ed25519KeyHashHex): Cardano.Credential => ({
  hash: Hash28ByteBase16(hash),
  type: Cardano.CredentialType.KeyHash,
});

const registerDRep = (
  hash: Ed25519KeyHashHex,
  deposit: bigint,
): Cardano.Certificate => ({
  __typename: Cardano.CertificateType.RegisterDelegateRepresentative,
  anchor: null,
  dRepCredential: keyCredential(hash),
  deposit,
});

/**
 * Re-encodes the batch fixture so the body of its first subtransaction does not serialize to the
 * same bytes again: the set tag of its inputs is dropped. The id of that subtransaction is the
 * hash of the new bytes, and the input of the second subtransaction that spends its output
 * follows it.
 */
const createNonCanonicalBatch = () => {
  const [firstSubTransaction] = serializedTx.body().subTransactions()!.values();
  const bodyCbor = firstSubTransaction.body().toCbor();
  const setTag = 'd90102';
  const untaggedBodyCbor = bodyCbor.replace(setTag, '');
  const firstId = blake2b.hash<Cardano.TransactionId>(
    HexBlob(untaggedBodyCbor),
    32,
  );
  const transaction = Serialization.Transaction.fromCbor(
    Serialization.TxCBOR(
      cbor.replace(bodyCbor, untaggedBodyCbor).replaceAll(subTxIds[0], firstId),
    ),
  );
  return { firstId, transaction };
};

const counterparty2Args: TransactionReviewArgs = {
  ...args,
  ownAddresses: [actors.counterparty2Address],
  ownKeyHashes: [],
  ownRewardAccounts: [],
};

describe('inspectTransactionReview', () => {
  describe('with the batch fixture', () => {
    it('totals the own change of every level of the batch', async () => {
      const review = await inspectTransactionReview(serializedTx, args);

      expect(review.total).toEqual({
        assets: new Map([[mintedAssetId, 100n]]),
        coins: 14_700_000n,
      });
      expect(review.topLevel.ownChange).toEqual({
        assets: new Map(),
        coins: 2_700_000n,
      });
      expect(review.subTransactions.map(({ ownChange }) => ownChange)).toEqual([
        { assets: new Map([[mintedAssetId, 100n]]), coins: 12_000_000n },
        { assets: new Map(), coins: 0n },
      ]);
      expect(review.unresolvedInputs).toEqual([]);
    });

    it('yields the net change transactionSummaryInspector does', async () => {
      const review = await inspectTransactionReview(serializedTx, args);
      const summary = await transactionSummaryInspector({
        addresses: args.ownAddresses,
        assetProvider: createMockAssetProvider([]),
        inputResolver: args.inputResolver,
        logger,
        protocolParameters,
        rewardAccounts: args.ownRewardAccounts,
        timeout: Milliseconds(1000),
      })(tx);

      expect(review.total.coins).toBe(summary.coins);
      expect(review.topLevel.fee).toBe(summary.fee);
    });

    it('identifies each subtransaction by the hash of its body', async () => {
      const review = await inspectTransactionReview(serializedTx, args);

      expect(review.subTransactions.map(({ id }) => id)).toEqual(subTxIds);
    });

    it('resolves a subtransaction input that is an output of another level of the batch', async () => {
      const review = await inspectTransactionReview(serializedTx, args);

      expect(review.subTransactions[1].fromAddresses).toEqual(
        new Map([
          [
            actors.counterparty2Address,
            { assets: new Map(), coins: -9_000_000n },
          ],
        ]),
      );
      expect(review.subTransactions[1].toAddresses).toEqual(
        new Map([
          [
            actors.counterparty1Address,
            { assets: new Map(), coins: 1_000_000n },
          ],
        ]),
      );
    });

    it('nets what an address both spends and receives within a level', async () => {
      const review = await inspectTransactionReview(serializedTx, args);

      expect(review.topLevel.fromAddresses).toEqual(new Map());
      expect(review.topLevel.toAddresses).toEqual(
        new Map([
          [actors.walletAddress, { assets: new Map(), coins: 700_000n }],
        ]),
      );
    });

    it('lists the fee, the guards and the account entries of the top level', async () => {
      const { topLevel } = await inspectTransactionReview(serializedTx, args);

      expect(topLevel.fee).toBe(300_000n);
      expect(topLevel.directDeposits).toEqual([
        {
          amount: 2_000_000n,
          isOwn: true,
          rewardAccount: actors.walletRewardAccount,
        },
      ]);
      expect(topLevel.guards).toEqual([
        { hash: foreignKeyHash, isOwn: false, kind: 'key' },
        { hash: scriptHash, isOwn: false, kind: 'script' },
      ]);
      expect(topLevel.accountBalanceIntervals).toEqual([
        {
          interval: {
            exclusiveUpperBound: 100_000_000n,
            inclusiveLowerBound: 2_000_000n,
          },
          isOwn: true,
          rewardAccount: actors.walletRewardAccount,
        },
      ]);
    });

    it('limits ownership to the given account', async () => {
      const review = await inspectTransactionReview(serializedTx, {
        ...args,
        ownAddresses: [actors.counterparty1Address],
        ownKeyHashes: [],
        ownRewardAccounts: [foreignRewardAccount],
      });

      expect(review.total).toEqual({ assets: new Map(), coins: -9_000_000n });
      expect(review.topLevel.ownChange.coins).toBe(0n);
      expect(review.topLevel.directDeposits[0].isOwn).toBe(false);
      expect(review.topLevel.accountBalanceIntervals[0].isOwn).toBe(false);
    });

    it('reads a batch marked as failing script validation as the loss of its collateral while each level keeps its declared change', async () => {
      const review = await inspectTransactionReview(
        {
          ...tx,
          body: {
            ...tx.body,
            collaterals: [walletInput],
            subTransactions: tx.body.subTransactions!.map(
              (subTransaction, index) => ({
                ...subTransaction,
                id: subTxIds[index],
              }),
            ),
          },
          isValid: false,
        },
        args,
      );

      expect(review.topLevel.collateral).toBe(5_000_000n);
      expect(review.total).toEqual({ assets: new Map(), coins: -5_000_000n });
      expect(review.topLevel.ownChange).toEqual({
        assets: new Map(),
        coins: 2_700_000n,
      });
      expect(review.subTransactions.map(({ ownChange }) => ownChange)).toEqual([
        { assets: new Map([[mintedAssetId, 100n]]), coins: 12_000_000n },
        { assets: new Map(), coins: 0n },
      ]);
    });

    it('reads a batch from chain history that spent its collateral as the loss of that collateral', async () => {
      const failedTx: Cardano.HydratedTx = {
        ...hydratedTx,
        body: {
          ...hydratedTx.body,
          collaterals: [{ ...walletInput, address: actors.walletAddress }],
        },
        inputSource: Cardano.InputSource.collaterals,
      };
      const review = await inspectTransactionReview(failedTx, args);
      const summary = await transactionSummaryInspector({
        addresses: args.ownAddresses,
        assetProvider: createMockAssetProvider([]),
        inputResolver: args.inputResolver,
        logger,
        protocolParameters,
        rewardAccounts: args.ownRewardAccounts,
        timeout: Milliseconds(1000),
      })(failedTx);

      expect(review.topLevel.collateral).toBe(5_000_000n);
      expect(review.total).toEqual({ assets: new Map(), coins: -5_000_000n });
      expect(review.total.coins).toBe(summary.coins);
    });
  });

  describe('subtransaction ids', () => {
    it('hashes the ids from the original bytes of a body that serializes differently again', async () => {
      const { firstId, transaction } = createNonCanonicalBatch();
      const review = await inspectTransactionReview(
        transaction,
        counterparty2Args,
      );

      expect(firstId).not.toBe(subTxIds[0]);
      expect(review.subTransactions.map(({ id }) => id)).toEqual([
        firstId,
        transaction.body().subTransactions()!.values()[1].getId(),
      ]);
      expect(review.unresolvedInputs).toEqual([]);
      expect(review.total).toEqual({ assets: new Map(), coins: -6_000_000n });
    });

    it('keeps the id a subtransaction of a decoded transaction carries', async () => {
      const { firstId, transaction } = createNonCanonicalBatch();
      const core = transaction.toCore();
      const ids = [
        firstId,
        transaction.body().subTransactions()!.values()[1].getId(),
      ];
      const review = await inspectTransactionReview(
        {
          ...core,
          body: {
            ...core.body,
            subTransactions: core.body.subTransactions!.map(
              (subTransaction, index) => ({
                ...subTransaction,
                id: ids[index],
              }),
            ),
          },
        },
        counterparty2Args,
      );

      expect(review.subTransactions.map(({ id }) => id)).toEqual(ids);
      expect(review.unresolvedInputs).toEqual([]);
      expect(review.total).toEqual({ assets: new Map(), coins: -6_000_000n });
    });

    it('rejects a decoded transaction whose subtransactions carry no id', async () => {
      await expect(inspectTransactionReview(tx, args)).rejects.toThrow(
        InvalidArgumentError,
      );
    });

    it('rejects a decoded transaction whose subtransaction carries an undefined id', async () => {
      await expect(
        inspectTransactionReview(
          {
            ...tx,
            body: {
              ...tx.body,
              subTransactions: tx.body.subTransactions!.map(subTransaction => ({
                ...subTransaction,
                id: undefined,
              })),
            },
          },
          args,
        ),
      ).rejects.toThrow(InvalidArgumentError);
    });
  });

  describe('value moved between levels and addresses', () => {
    it('nets an intermediate output at an own address out of the total while each level shows its side', async () => {
      const paying = createSubTransaction({
        inputs: [counterpartyInput],
        outputs: [payTo(actors.walletAddress, 4_000_000n)],
      });
      const spending = createSubTransaction({
        inputs: [{ index: 0, txId: paying.id }],
        outputs: [payTo(actors.counterparty1Address, 4_000_000n)],
      });
      const review = await inspectTransactionReview(
        createTx({ subTransactions: [paying, spending] }),
        args,
      );

      expect(review.total).toEqual({ assets: new Map(), coins: 0n });
      expect(review.subTransactions.map(({ ownChange }) => ownChange)).toEqual([
        { assets: new Map(), coins: 4_000_000n },
        { assets: new Map(), coins: -4_000_000n },
      ]);
      expect(review.subTransactions[0].toAddresses).toEqual(
        new Map([
          [actors.walletAddress, { assets: new Map(), coins: 4_000_000n }],
        ]),
      );
      expect(review.subTransactions[1].fromAddresses).toEqual(
        new Map([
          [actors.walletAddress, { assets: new Map(), coins: -4_000_000n }],
        ]),
      );
      expect(
        review.subTransactions.map(
          ({ needsOwnSignature }) => needsOwnSignature,
        ),
      ).toEqual([false, true]);
      expect(review.unresolvedInputs).toEqual([]);
    });

    it('reads own tokens paid away as a negative asset change', async () => {
      const review = await inspectTransactionReview(
        createTx({
          inputs: [walletTokenInput],
          outputs: [
            {
              address: actors.counterparty1Address,
              value: {
                assets: new Map([[mintedAssetId, 30n]]),
                coins: 1_500_000n,
              },
            },
            {
              address: actors.walletAddress,
              value: {
                assets: new Map([[mintedAssetId, 10n]]),
                coins: 300_000n,
              },
            },
          ],
        }),
        args,
      );

      expect(review.total).toEqual({
        assets: new Map([[mintedAssetId, -30n]]),
        coins: -1_700_000n,
      });
      expect(review.topLevel.fromAddresses).toEqual(
        new Map([
          [
            actors.walletAddress,
            { assets: new Map([[mintedAssetId, -30n]]), coins: -1_700_000n },
          ],
        ]),
      );
    });

    it('counts an address of another account of the wallet as foreign', async () => {
      const secondAccountAddress = actors.counterparty2Address;
      const review = await inspectTransactionReview(
        createTx({
          inputs: [walletInput],
          outputs: [
            payTo(secondAccountAddress, 3_000_000n),
            payTo(actors.walletAddress, 1_800_000n),
          ],
        }),
        args,
      );

      expect(review.total).toEqual({ assets: new Map(), coins: -3_200_000n });
      expect(review.topLevel.toAddresses).toEqual(
        new Map([
          [secondAccountAddress, { assets: new Map(), coins: 3_000_000n }],
        ]),
      );
    });
  });

  describe('direct deposits and withdrawals', () => {
    it('reads a direct deposit into an own account as no change', async () => {
      const review = await inspectTransactionReview(
        createTx({
          directDeposits: [
            { quantity: 3_000_000n, stakeAddress: actors.walletRewardAccount },
          ],
          fee: 0n,
          inputs: [walletInput],
          outputs: [payTo(actors.walletAddress, 2_000_000n)],
        }),
        args,
      );

      expect(review.total.coins).toBe(0n);
      expect(review.topLevel.ownChange.coins).toBe(0n);
    });

    it('reads an own withdrawal paid into an own output as no change', async () => {
      const review = await inspectTransactionReview(
        createTx({
          subTransactions: [
            createSubTransaction({
              outputs: [payTo(actors.walletAddress, 4_000_000n)],
              withdrawals: [
                {
                  quantity: 4_000_000n,
                  stakeAddress: actors.walletRewardAccount,
                },
              ],
            }),
          ],
        }),
        args,
      );
      const [subTransaction] = review.subTransactions;

      expect(review.total.coins).toBe(0n);
      expect(subTransaction.ownChange.coins).toBe(0n);
      expect(subTransaction.withdrawals).toEqual([
        {
          amount: 4_000_000n,
          isOwn: true,
          rewardAccount: actors.walletRewardAccount,
        },
      ]);
    });

    it('reads an own withdrawal paid to someone else as a loss', async () => {
      const review = await inspectTransactionReview(
        createTx({
          subTransactions: [
            createSubTransaction({
              outputs: [payTo(actors.counterparty1Address, 4_000_000n)],
              withdrawals: [
                {
                  quantity: 4_000_000n,
                  stakeAddress: actors.walletRewardAccount,
                },
              ],
            }),
          ],
        }),
        args,
      );

      expect(review.total.coins).toBe(-4_000_000n);
      expect(review.subTransactions[0].ownChange.coins).toBe(-4_000_000n);
      expect(review.topLevel.ownChange.coins).toBe(0n);
    });

    it('ignores the direct deposits and withdrawals of other accounts', async () => {
      const review = await inspectTransactionReview(
        createTx({
          directDeposits: [
            { quantity: 3_000_000n, stakeAddress: foreignRewardAccount },
          ],
          withdrawals: [
            { quantity: 5_000_000n, stakeAddress: foreignRewardAccount },
          ],
        }),
        args,
      );

      expect(review.total.coins).toBe(0n);
      expect(review.topLevel.directDeposits[0].isOwn).toBe(false);
      expect(review.topLevel.withdrawals[0].isOwn).toBe(false);
    });
  });

  describe('account balance intervals', () => {
    it.each<[string, Cardano.AccountBalanceInterval]>([
      ['an exact balance', { exactBalance: 5_000_000n }],
      ['a lower bound only', { inclusiveLowerBound: 0n }],
      ['an upper bound only', { exclusiveUpperBound: 9_000_000n }],
      [
        'both bounds',
        { exclusiveUpperBound: 9_000_000n, inclusiveLowerBound: 1_000_000n },
      ],
    ])('keeps %s as the ledger states it', async (_, interval) => {
      const subTransaction = await reviewSubTransaction({
        accountBalanceIntervals: [
          { interval, rewardAccount: actors.walletRewardAccount },
        ],
      });

      expect(subTransaction.accountBalanceIntervals).toEqual([
        { interval, isOwn: true, rewardAccount: actors.walletRewardAccount },
      ]);
    });

    it('keeps the starting account balance intervals of a batch apart', async () => {
      const interval = { inclusiveLowerBound: 1_000_000n };
      const levelInterval = { exactBalance: 2_000_000n };
      const { topLevel } = await inspectTransactionReview(
        createTx({
          accountBalanceIntervals: [
            { interval: levelInterval, rewardAccount: foreignRewardAccount },
          ],
          startingAccountBalanceIntervals: [
            { interval, rewardAccount: foreignRewardAccount },
          ],
          subTransactions: [createSubTransaction({})],
        }),
        args,
      );

      expect(topLevel.startingAccountBalanceIntervals).toEqual([
        { interval, isOwn: false, rewardAccount: foreignRewardAccount },
      ]);
      expect(topLevel.accountBalanceIntervals).toEqual([
        {
          interval: levelInterval,
          isOwn: false,
          rewardAccount: foreignRewardAccount,
        },
      ]);
    });

    it('lists the starting account balance intervals of a transaction without subtransactions with its other required balances', async () => {
      const interval = { exactBalance: 0n };
      const levelInterval = {
        exclusiveUpperBound: 9_000_000n,
        inclusiveLowerBound: 1_000_000n,
      };
      const { topLevel } = await inspectTransactionReview(
        createTx({
          accountBalanceIntervals: [
            { interval: levelInterval, rewardAccount: foreignRewardAccount },
          ],
          startingAccountBalanceIntervals: [
            { interval, rewardAccount: actors.walletRewardAccount },
          ],
        }),
        args,
      );

      expect(topLevel.accountBalanceIntervals).toEqual([
        {
          interval: levelInterval,
          isOwn: false,
          rewardAccount: foreignRewardAccount,
        },
        { interval, isOwn: true, rewardAccount: actors.walletRewardAccount },
      ]);
      expect(topLevel.startingAccountBalanceIntervals).toEqual([]);
    });
  });

  describe('guards and required signers', () => {
    it('lists the keys of a level with guards under guards only', async () => {
      const subTransaction = await reviewSubTransaction({
        guards: [
          {
            hash: Hash28ByteBase16(ownPaymentKeyHash),
            type: Cardano.CredentialType.KeyHash,
          },
          { hash: scriptHash, type: Cardano.CredentialType.ScriptHash },
        ],
        requiredExtraSignatures: [ownPaymentKeyHash],
      });

      expect(subTransaction.guards).toEqual([
        { hash: ownPaymentKeyHash, isOwn: true, kind: 'key' },
        { hash: scriptHash, isOwn: false, kind: 'script' },
      ]);
      expect(subTransaction.requiredSigners).toEqual([]);
    });

    it('lists the required signers of a level without guards', async () => {
      const subTransaction = await reviewSubTransaction({
        requiredExtraSignatures: [ownStakeKeyHash, foreignKeyHash],
      });

      expect(subTransaction.guards).toEqual([]);
      expect(subTransaction.requiredSigners).toEqual([
        { hash: ownStakeKeyHash, isOwn: true, kind: 'key' },
        { hash: foreignKeyHash, isOwn: false, kind: 'key' },
      ]);
    });

    it('lists a required top-level guard with and without data', async () => {
      const datum: Cardano.PlutusData = 42n;
      const subTransaction = await reviewSubTransaction({
        requiredTopLevelGuards: [
          {
            credential: {
              hash: scriptHash,
              type: Cardano.CredentialType.ScriptHash,
            },
            datum,
          },
          {
            credential: {
              hash: Hash28ByteBase16(ownPaymentKeyHash),
              type: Cardano.CredentialType.KeyHash,
            },
            datum: null,
          },
        ],
      });

      expect(subTransaction.requiredTopLevelGuards).toEqual([
        {
          dataCbor: Serialization.PlutusData.fromCore(datum).toCbor(),
          hash: scriptHash,
          isOwn: false,
          kind: 'script',
        },
        { hash: ownPaymentKeyHash, isOwn: true, kind: 'key' },
      ]);
    });
  });

  describe('needsOwnSignature', () => {
    it.each<[string, Partial<Cardano.SubTransactionBody>]>([
      ['spends an input at an own address', { inputs: [walletInput] }],
      [
        'carries an own key guard',
        {
          guards: [
            {
              hash: Hash28ByteBase16(ownStakeKeyHash),
              type: Cardano.CredentialType.KeyHash,
            },
          ],
        },
      ],
      [
        'requires an own key to sign',
        { requiredExtraSignatures: [ownPaymentKeyHash] },
      ],
      [
        'withdraws from an own account',
        {
          withdrawals: [
            { quantity: 1n, stakeAddress: actors.walletRewardAccount },
          ],
        },
      ],
      [
        'carries a certificate for an own key',
        {
          certificates: [
            Cardano.createStakeDeregistrationCert(actors.walletRewardAccount),
          ],
        },
      ],
    ])('is true when the subtransaction %s', async (_, body) => {
      const subTransaction = await reviewSubTransaction(body);

      expect(subTransaction.needsOwnSignature).toBe(true);
    });

    describe('with witnesses the subtransaction already carries', () => {
      const publicKeyOf = (byte: string) =>
        byte.repeat(32) as Ed25519PublicKeyHex;
      const keyHashOf = (publicKey: Ed25519PublicKeyHex) =>
        blake2b.hash<Ed25519KeyHashHex>(publicKey, 28);
      const signature = 'f'.repeat(128) as Ed25519SignatureHex;
      const firstKey = publicKeyOf('a1');
      const secondKey = publicKeyOf('b2');
      const review = async (signedBy: Ed25519PublicKeyHex[]) => {
        const subTransaction = createSubTransaction({
          requiredExtraSignatures: [keyHashOf(firstKey), keyHashOf(secondKey)],
        });
        const { subTransactions } = await inspectTransactionReview(
          createTx({
            subTransactions: [
              {
                ...subTransaction,
                witness: {
                  signatures: new Map(
                    signedBy.map(publicKey => [publicKey, signature]),
                  ),
                },
              },
            ],
          }),
          {
            ...args,
            ownKeyHashes: [keyHashOf(firstKey), keyHashOf(secondKey)],
          },
        );
        return subTransactions[0];
      };

      it('is false once every own key it needs has signed', async () => {
        expect((await review([firstKey, secondKey])).needsOwnSignature).toBe(
          false,
        );
      });

      it('is true while one of the own keys it needs has not signed', async () => {
        expect((await review([firstKey])).needsOwnSignature).toBe(true);
      });

      it('is true when only another key has signed', async () => {
        expect((await review([publicKeyOf('c3')])).needsOwnSignature).toBe(
          true,
        );
      });
    });

    it.each<[string, Cardano.Certificate]>([
      [
        'retires a pool keyed by an own key',
        {
          __typename: Cardano.CertificateType.PoolRetirement,
          epoch: Cardano.EpochNo(500),
          poolId: Cardano.PoolId.fromKeyHash(ownStakeKeyHash),
        },
      ],
      [
        'registers a pool owned by an own key',
        {
          __typename: Cardano.CertificateType.PoolRegistration,
          poolParameters: {
            cost: 340_000_000n,
            id: Cardano.PoolId.fromKeyHash(foreignKeyHash),
            margin: { denominator: 100, numerator: 1 },
            owners: [actors.walletRewardAccount],
            pledge: 0n,
            relays: [],
            rewardAccount: foreignRewardAccount,
            vrf: Cardano.VrfVkHex(
              '5000000000000000000000000000000000000000000000000000000000000005',
            ),
          },
        },
      ],
    ])('is true when the subtransaction %s', async (_, certificate) => {
      const subTransaction = await reviewSubTransaction({
        certificates: [certificate],
      });

      expect(subTransaction.needsOwnSignature).toBe(true);
    });

    it('is true when an input of the subtransaction does not resolve', async () => {
      const subTransaction = await reviewSubTransaction({
        inputs: [{ index: 0, txId: unknownUtxoId }],
      });

      expect(subTransaction.needsOwnSignature).toBe(true);
    });

    it('is true when the subtransaction spends an input locked by an own key at an address the wallet does not list', async () => {
      const subTransaction = await reviewSubTransaction(
        { inputs: [walletInput] },
        { ...args, ownAddresses: [] },
      );

      expect(subTransaction.needsOwnSignature).toBe(true);
    });

    it.each<[string, Partial<Cardano.SubTransactionBody>]>([
      [
        'carries a certificate for the own DRep',
        { certificates: [registerDRep(foreignKeyHash, 500_000_000n)] },
      ],
      [
        'votes as the own DRep',
        {
          votingProcedures: [
            {
              voter: {
                __typename: Cardano.VoterType.dRepKeyHash,
                credential: {
                  hash: Hash28ByteBase16(foreignKeyHash),
                  type: Cardano.CredentialType.KeyHash,
                },
              },
              votes: [
                {
                  actionId: { actionIndex: 0, id: unknownUtxoId },
                  votingProcedure: { anchor: null, vote: Cardano.Vote.yes },
                },
              ],
            },
          ],
        },
      ],
    ])(
      'follows the given DRep key when the subtransaction %s',
      async (_, body) => {
        const withOwnDRep = await reviewSubTransaction(body, {
          ...args,
          dRepKeyHash: foreignKeyHash,
        });
        const withoutDRep = await reviewSubTransaction(body);

        expect(withOwnDRep.needsOwnSignature).toBe(true);
        expect(withoutDRep.needsOwnSignature).toBe(false);
      },
    );

    it('does not take a guard equal to the DRep key as an own key', async () => {
      const subTransaction = await reviewSubTransaction(
        { guards: [keyCredential(foreignKeyHash)] },
        { ...args, dRepKeyHash: foreignKeyHash },
      );

      expect(subTransaction.guards).toEqual([
        { hash: foreignKeyHash, isOwn: false, kind: 'key' },
      ]);
      expect(subTransaction.needsOwnSignature).toBe(false);
    });

    it('does not take a required signer equal to the DRep key as an own key', async () => {
      const subTransaction = await reviewSubTransaction(
        { requiredExtraSignatures: [foreignKeyHash] },
        { ...args, dRepKeyHash: foreignKeyHash },
      );

      expect(subTransaction.requiredSigners).toEqual([
        { hash: foreignKeyHash, isOwn: false, kind: 'key' },
      ]);
      expect(subTransaction.needsOwnSignature).toBe(false);
    });

    it('is false when nothing in the subtransaction is the wallet own', async () => {
      const subTransaction = await reviewSubTransaction({
        certificates: [
          Cardano.createStakeDeregistrationCert(foreignRewardAccount),
        ],
        guards: [
          { hash: scriptHash, type: Cardano.CredentialType.ScriptHash },
          {
            hash: Hash28ByteBase16(foreignKeyHash),
            type: Cardano.CredentialType.KeyHash,
          },
        ],
        inputs: [counterpartyInput],
        outputs: [payTo(actors.walletAddress, 10_000_000n)],
        withdrawals: [{ quantity: 1n, stakeAddress: foreignRewardAccount }],
      });

      expect(subTransaction.needsOwnSignature).toBe(false);
      expect(subTransaction.ownChange.coins).toBe(10_000_000n);
    });
  });

  it('includes the deposits of a certificate inside a subtransaction in the batch-wide deposit', async () => {
    const { topLevel } = await inspectTransactionReview(
      createTx({
        certificates: [
          Cardano.createStakeDeregistrationCert(actors.walletRewardAccount),
        ],
        subTransactions: [
          createSubTransaction({
            certificates: [
              Cardano.createStakeRegistrationCert(actors.walletRewardAccount),
            ],
          }),
        ],
      }),
      args,
    );

    expect(topLevel.deposit).toBe(2_000_000n);
    expect(topLevel.returnedDeposit).toBe(2_000_000n);
  });

  it('limits the DRep deposits to the given DRep', async () => {
    const ownDRepKeyHash = ownStakeKeyHash;
    const batch = createTx({
      certificates: [registerDRep(foreignKeyHash, 500_000_000n)],
      subTransactions: [
        createSubTransaction({
          certificates: [registerDRep(ownDRepKeyHash, 400_000_000n)],
        }),
      ],
    });

    const limited = await inspectTransactionReview(batch, {
      ...args,
      dRepKeyHash: ownDRepKeyHash,
    });
    const unlimited = await inspectTransactionReview(batch, args);

    expect(limited.topLevel.deposit).toBe(400_000_000n);
    expect(unlimited.topLevel.deposit).toBe(900_000_000n);
  });

  it('counts no deposit of a reward account when the wallet owns none', async () => {
    const { topLevel } = await inspectTransactionReview(
      createTx({
        certificates: [
          Cardano.createStakeRegistrationCert(foreignRewardAccount),
          Cardano.createStakeDeregistrationCert(actors.walletRewardAccount),
          registerDRep(foreignKeyHash, 500_000_000n),
        ],
      }),
      { ...args, ownRewardAccounts: [] },
    );

    expect(topLevel.deposit).toBe(500_000_000n);
    expect(topLevel.returnedDeposit).toBe(0n);
  });

  it('reports the inputs of any level that do not resolve', async () => {
    const unknownTopLevelInput: Cardano.TxIn = {
      index: 0,
      txId: unknownUtxoId,
    };
    const unknownSubTransactionInput: Cardano.TxIn = {
      index: 1,
      txId: unknownUtxoId,
    };
    const review = await inspectTransactionReview(
      createTx({
        inputs: [walletInput, unknownTopLevelInput],
        subTransactions: [
          createSubTransaction({ inputs: [unknownSubTransactionInput] }),
        ],
      }),
      args,
    );

    expect(review.unresolvedInputs).toEqual([
      unknownTopLevelInput,
      unknownSubTransactionInput,
    ]);
    expect(review.total.coins).toBe(-5_000_000n);
  });

  it('lists the validity interval of each level', async () => {
    const review = await inspectTransactionReview(
      createTx({
        subTransactions: [
          createSubTransaction({
            validityInterval: {
              invalidBefore: Cardano.Slot(100),
              invalidHereafter: Cardano.Slot(200),
            },
          }),
        ],
        validityInterval: { invalidHereafter: Cardano.Slot(300) },
      }),
      args,
    );

    expect(review.topLevel.validityIntervalStart).toBeUndefined();
    expect(review.topLevel.ttl).toBe(300);
    expect(review.subTransactions[0].validityIntervalStart).toBe(100);
    expect(review.subTransactions[0].ttl).toBe(200);
  });

  describe('with a transaction that has no Dijkstra fields', () => {
    const plainTx = createTx({
      inputs: [walletInput],
      outputs: [
        payTo(actors.counterparty1Address, 3_000_000n),
        payTo(actors.walletAddress, 1_800_000n),
      ],
      requiredExtraSignatures: [ownPaymentKeyHash],
      withdrawals: [
        { quantity: 500_000n, stakeAddress: actors.walletRewardAccount },
      ],
    });

    it('yields the net coin change transactionSummaryInspector does', async () => {
      const review = await inspectTransactionReview(plainTx, args);
      const summary = await transactionSummaryInspector({
        addresses: args.ownAddresses,
        assetProvider: createMockAssetProvider([]),
        inputResolver: args.inputResolver,
        logger,
        protocolParameters,
        rewardAccounts: args.ownRewardAccounts,
        timeout: Milliseconds(1000),
      })(plainTx);

      expect(review.total.coins).toBe(-3_700_000n);
      expect(review.total.coins).toBe(summary.coins);
      expect(review.topLevel.ownChange).toEqual(review.total);
    });

    it('reviews the top level alone', async () => {
      const review = await inspectTransactionReview(plainTx, args);

      expect(review.subTransactions).toEqual([]);
      expect(review.topLevel.guards).toEqual([]);
      expect(review.topLevel.requiredSigners).toEqual([
        { hash: ownPaymentKeyHash, isOwn: true, kind: 'key' },
      ]);
      expect(review.topLevel.fromAddresses).toEqual(
        new Map([
          [actors.walletAddress, { assets: new Map(), coins: -3_200_000n }],
        ]),
      );
      expect(review.topLevel.toAddresses).toEqual(
        new Map([
          [
            actors.counterparty1Address,
            { assets: new Map(), coins: 3_000_000n },
          ],
        ]),
      );
    });

    it('reads a transaction marked as failing script validation as the loss of its collateral', async () => {
      const review = await inspectTransactionReview(
        {
          ...plainTx,
          body: { ...plainTx.body, collaterals: [walletInput] },
          isValid: false,
        },
        args,
      );

      expect(review.topLevel.collateral).toBe(5_000_000n);
      expect(review.total).toEqual({ assets: new Map(), coins: -5_000_000n });
    });

    it('counts a collateral return paid to the wallet when another party posts the collateral', async () => {
      const review = await inspectTransactionReview(
        {
          ...plainTx,
          body: {
            ...plainTx.body,
            collateralReturn: payTo(actors.walletAddress, 1_500_000n),
            collaterals: [counterpartyInput],
          },
          isValid: false,
        },
        args,
      );

      expect(review.topLevel.collateral).toBe(0n);
      expect(review.total).toEqual({ assets: new Map(), coins: 1_500_000n });
    });

    it('counts the assets of an own collateral input that the collateral return pays elsewhere', async () => {
      const review = await inspectTransactionReview(
        {
          ...plainTx,
          body: {
            ...plainTx.body,
            collateralReturn: payTo(actors.counterparty1Address, 500_000n),
            collaterals: [walletTokenInput],
          },
          isValid: false,
        },
        args,
      );

      expect(review.topLevel.collateral).toBe(2_000_000n);
      expect(review.total).toEqual({
        assets: new Map([[mintedAssetId, -40n]]),
        coins: -2_000_000n,
      });
    });
  });
});
