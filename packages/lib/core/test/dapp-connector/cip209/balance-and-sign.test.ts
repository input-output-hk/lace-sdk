import { Cardano, Serialization } from '@lace-lib/vendor';
import { describe, expect, it, vi } from 'vitest';

import {
  buildBalanceSignResult,
  CIP209_EXTENSION,
  Cip209ApiErrorCode,
  Cip209TxSendErrorCode,
  Cip209TxSignErrorCode,
  classifyBalanceAndSignInput,
  findBalanceAndSignRequestRefusal,
  findSignTxRefusal,
  isTransactionComplete,
  MAX_CIP209_REQUEST_HEX_LENGTH,
  planBalanceAndSign,
  toBalancingRefusal,
} from '../../../src/dapp-connector/cip209';

import {
  ADA,
  builderError,
  foreign,
  other,
  own,
  ownStake,
  resolverOf,
  subTransaction,
  transaction,
  txIn,
  txOut,
  utxo,
} from './fixtures';

import type { Party } from './fixtures';
import type {
  AcceptedBalanceAndSignPlan,
  BalanceAndSignInputForm,
  BalanceAndSignOutcome,
  BalancedTransaction,
  BalanceSignSubmission,
} from '../../../src/dapp-connector/cip209';
import type { Crypto } from '@lace-lib/vendor';

const OWN_INPUT = txIn('a1');
const OWN_INPUT_2 = txIn('a2');
const FOREIGN_INPUT = txIn('f1');
const OTHER_INPUT = txIn('f2');

const utxos: Cardano.Utxo[] = [
  utxo(OWN_INPUT, own, { coins: 10n * ADA }),
  utxo(OWN_INPUT_2, own, { coins: 5n * ADA }),
  utxo(FOREIGN_INPUT, foreign, { coins: 10n * ADA }),
  utxo(OTHER_INPUT, other, { coins: 10n * ADA }),
];

/**
 * The request of a test whose balancer is stood in for: one CBOR item the
 * shape rules accept, which nothing then reads.
 */
const SUPPLIED = 'a0';

const context = () => ({
  ownKeyHashes: [own.keyHash, ownStake.keyHash],
  inputResolver: resolverOf(utxos),
});

const plan = async (balanced: BalancedTransaction, isDijkstraEra = true) =>
  planBalanceAndSign({
    cbor: SUPPLIED,
    balance: async () => balanced,
    isDijkstraEra,
    ...context(),
  });

const accepted = async (
  balanced: BalancedTransaction,
): Promise<AcceptedBalanceAndSignPlan> => {
  const result = await plan(balanced);
  if (result.isRefused) {
    throw new Error(`Unexpected refusal: ${result.refusal.info}`);
  }
  return result;
};

/** A subtransaction that spends an input of the given party, signed by `signers`. */
const subSpending = (input: Cardano.TxIn, signers: Party[]) =>
  subTransaction({ inputs: [input], outputs: [txOut(own, 2n * ADA)] }, signers);

/** A native script every one of the given parties must sign. */
const allOf = (...parties: Party[]): Cardano.NativeScript => ({
  __type: Cardano.ScriptType.Native,
  kind: Cardano.NativeScriptKind.RequireAllOf,
  scripts: parties.map(({ keyHash }) => ({
    __type: Cardano.ScriptType.Native,
    kind: Cardano.NativeScriptKind.RequireSignature,
    keyHash,
  })),
});

/** The credential that names a native script. */
const guardOf = (script: Cardano.NativeScript): Cardano.Credential => ({
  type: Cardano.CredentialType.ScriptHash,
  hash: Serialization.NativeScript.fromCore(script).hash(),
});

/** An enterprise address a script credential locks. */
const scriptAddress = (credential: Cardano.Credential) => ({
  address: Cardano.EnterpriseAddress.fromCredentials(
    Cardano.NetworkId.Testnet,
    credential,
  )
    .toAddress()
    .toBech32() as Cardano.PaymentAddress,
});

/** A reward account a script credential controls. */
const scriptRewardAccount = (credential: Cardano.Credential) =>
  Cardano.RewardAddress.fromCredentials(Cardano.NetworkId.Testnet, credential)
    .toAddress()
    .toBech32() as Cardano.RewardAccount;

describe('CIP-209 extension', () => {
  it('is advertised as { cip: 209 }', () => {
    expect(CIP209_EXTENSION).toEqual({ cip: 209 });
  });
});

describe('balanceAndSignTx accepted input forms', () => {
  const rows: {
    label: string;
    balanced: () => BalancedTransaction;
    form: BalanceAndSignInputForm;
    outcome: BalanceAndSignOutcome;
    hasWalletBalanced: boolean;
    topLevelKeyHashes: () => string[];
  }[] = [
    {
      label: 'complete top-level transaction: shown, signing skipped',
      balanced: () => ({
        transaction: transaction(
          { inputs: [OWN_INPUT, FOREIGN_INPUT] },
          { signers: [own, foreign] },
        ),
        form: 'transaction',
        isBodyChanged: false,
      }),
      form: 'completeTransaction',
      outcome: 'submits-only',
      hasWalletBalanced: false,
      topLevelKeyHashes: () => [],
    },
    {
      label: 'balanced top-level transaction lacking the own witness',
      balanced: () => ({
        transaction: transaction(
          { inputs: [OWN_INPUT, FOREIGN_INPUT] },
          { signers: [foreign] },
        ),
        form: 'transaction',
        isBodyChanged: false,
      }),
      form: 'balancedTransaction',
      outcome: 'signs-and-submits',
      hasWalletBalanced: false,
      topLevelKeyHashes: () => [own.keyHash],
    },
    {
      label: 'balanced top-level transaction lacking a foreign witness too',
      balanced: () => ({
        transaction: transaction({ inputs: [OWN_INPUT, FOREIGN_INPUT] }),
        form: 'transaction',
        isBodyChanged: false,
      }),
      form: 'balancedTransaction',
      outcome: 'awaits-signatures',
      hasWalletBalanced: false,
      topLevelKeyHashes: () => [own.keyHash],
    },
    {
      label: 'incomplete top-level transaction without subtransactions',
      balanced: () => ({
        transaction: transaction({ inputs: [OWN_INPUT] }),
        form: 'transaction',
        isBodyChanged: true,
      }),
      form: 'incompleteTransaction',
      outcome: 'signs-and-submits',
      hasWalletBalanced: true,
      topLevelKeyHashes: () => [own.keyHash],
    },
    {
      label: 'incomplete top-level transaction with subtransactions',
      balanced: () => ({
        transaction: transaction(
          { inputs: [OWN_INPUT] },
          { subTransactions: [subSpending(FOREIGN_INPUT, [foreign])] },
        ),
        form: 'transaction',
        isBodyChanged: true,
      }),
      form: 'incompleteTransaction',
      outcome: 'signs-and-submits',
      hasWalletBalanced: true,
      topLevelKeyHashes: () => [own.keyHash],
    },
    {
      label: 'one subtransaction, wrapped',
      balanced: () => ({
        transaction: transaction(
          { inputs: [OWN_INPUT] },
          { subTransactions: [subSpending(FOREIGN_INPUT, [foreign])] },
        ),
        form: 'subTransaction',
        isBodyChanged: true,
      }),
      form: 'subTransaction',
      outcome: 'signs-and-submits',
      hasWalletBalanced: true,
      topLevelKeyHashes: () => [own.keyHash],
    },
    {
      label: 'several subtransactions, wrapped',
      balanced: () => ({
        transaction: transaction(
          { inputs: [OWN_INPUT] },
          {
            subTransactions: [
              subSpending(FOREIGN_INPUT, [foreign]),
              subSpending(OTHER_INPUT, [other]),
            ],
          },
        ),
        form: 'subTransactions',
        isBodyChanged: true,
      }),
      form: 'subTransactions',
      outcome: 'signs-and-submits',
      hasWalletBalanced: true,
      topLevelKeyHashes: () => [own.keyHash],
    },
    {
      label: 'wrapped subtransaction whose top level a foreign key must guard',
      balanced: () => ({
        transaction: transaction(
          { inputs: [OWN_INPUT], guards: [foreign.credential] },
          { subTransactions: [subSpending(FOREIGN_INPUT, [foreign])] },
        ),
        form: 'subTransaction',
        isBodyChanged: true,
      }),
      form: 'subTransaction',
      outcome: 'awaits-signatures',
      hasWalletBalanced: true,
      topLevelKeyHashes: () => [own.keyHash],
    },
  ];

  it.each(rows)('$label', async row => {
    const balanced = row.balanced();
    const result = await accepted(balanced);
    expect(result).toMatchObject({
      form: row.form,
      outcome: row.outcome,
      hasWalletBalanced: row.hasWalletBalanced,
      cbor: balanced.transaction.toCbor(),
      topLevelKeyHashes: row.topLevelKeyHashes(),
    });
  });

  it.each<{
    form: BalancedTransaction['form'];
    isBodyChanged: boolean;
    isFullyWitnessed: boolean;
    expected: BalanceAndSignInputForm;
  }>([
    {
      form: 'transaction',
      isBodyChanged: false,
      isFullyWitnessed: true,
      expected: 'completeTransaction',
    },
    {
      form: 'transaction',
      isBodyChanged: false,
      isFullyWitnessed: false,
      expected: 'balancedTransaction',
    },
    {
      form: 'transaction',
      isBodyChanged: true,
      isFullyWitnessed: false,
      expected: 'incompleteTransaction',
    },
    {
      form: 'subTransaction',
      isBodyChanged: true,
      isFullyWitnessed: false,
      expected: 'subTransaction',
    },
    {
      form: 'subTransactions',
      isBodyChanged: true,
      isFullyWitnessed: false,
      expected: 'subTransactions',
    },
  ])(
    'classifies $form, body changed $isBodyChanged, fully witnessed $isFullyWitnessed as $expected',
    ({ form, isBodyChanged, isFullyWitnessed, expected }) => {
      expect(
        classifyBalanceAndSignInput({ form, isBodyChanged }, isFullyWitnessed),
      ).toBe(expected);
    },
  );

  it('passes the supplied CBOR to the balancer', async () => {
    const balance = vi.fn(async () => ({
      transaction: transaction({ inputs: [OWN_INPUT] }),
      form: 'transaction' as const,
      isBodyChanged: true,
    }));
    await planBalanceAndSign({
      cbor: '84a0',
      balance,
      isDijkstraEra: true,
      ...context(),
    });
    expect(balance).toHaveBeenCalledExactlyOnceWith('84a0');
  });

  it('refuses CBOR with bytes after its item before anything is balanced', async () => {
    const balance = vi.fn(async () => ({
      transaction: transaction({ inputs: [OWN_INPUT] }),
      form: 'transaction' as const,
      isBodyChanged: true,
    }));
    const result = await planBalanceAndSign({
      cbor: `${transaction({ inputs: [OWN_INPUT] }).toCbor()}a0`,
      balance,
      isDijkstraEra: true,
      ...context(),
    });
    expect(result).toMatchObject({
      isRefused: true,
      refusal: {
        type: 'APIError',
        code: Cip209ApiErrorCode.InvalidRequest,
        info: 'The request must be exactly one CBOR item',
      },
    });
    expect(balance).not.toHaveBeenCalled();
  });

  it('refuses more hex than a request may hold before anything is balanced', async () => {
    const balance = vi.fn(async () => ({
      transaction: transaction({ inputs: [OWN_INPUT] }),
      form: 'transaction' as const,
      isBodyChanged: true,
    }));
    const atLimit = `59fffd${'00'.repeat(65_533)}`;
    expect(atLimit).toHaveLength(MAX_CIP209_REQUEST_HEX_LENGTH);
    await planBalanceAndSign({
      cbor: atLimit,
      balance,
      isDijkstraEra: true,
      ...context(),
    });
    expect(balance).toHaveBeenCalledExactlyOnceWith(atLimit);
    balance.mockClear();

    const result = await planBalanceAndSign({
      cbor: `59fffe${'00'.repeat(65_534)}`,
      balance,
      isDijkstraEra: true,
      ...context(),
    });
    expect(result).toEqual({
      isRefused: true,
      refusal: {
        type: 'APIError',
        code: Cip209ApiErrorCode.InvalidRequest,
        info: 'The request must hold at most 65536 bytes',
      },
    });
    expect(balance).not.toHaveBeenCalled();
  });

  it.each([
    ['lacks its last hex digit', (tx: string) => tx.slice(0, -1)],
    ['is followed by one hex digit', (tx: string) => `${tx}0`],
    ['holds a character that is no hex digit', (tx: string) => `zz${tx}`],
    ['is empty', () => ''],
  ])(
    'refuses a request that %s before anything reads it',
    async (_, mutate) => {
      const balance = vi.fn();
      const request = mutate(transaction({ inputs: [OWN_INPUT] }).toCbor());

      const result = await planBalanceAndSign({
        cbor: request,
        balance,
        isDijkstraEra: false,
        ...context(),
      });

      const refusal = {
        type: 'APIError',
        code: Cip209ApiErrorCode.InvalidRequest,
        info: 'The request must be a non-empty even-length hex string',
      };
      expect(result).toEqual({ isRefused: true, refusal });
      expect(findBalanceAndSignRequestRefusal(request)).toEqual(refusal);
      expect(balance).not.toHaveBeenCalled();
    },
  );

  it('reads hex digits of either case as hex, and one CBOR item as a well-formed request', () => {
    const tx = transaction({ inputs: [OWN_INPUT] }).toCbor();

    expect(findBalanceAndSignRequestRefusal(tx)).toBeUndefined();
    expect(findBalanceAndSignRequestRefusal(tx.toUpperCase())).toBeUndefined();
    expect(findBalanceAndSignRequestRefusal(`${tx}a0`)).toMatchObject({
      code: Cip209ApiErrorCode.InvalidRequest,
      info: 'The request must be exactly one CBOR item',
    });
    expect(
      findBalanceAndSignRequestRefusal(`59fffe${'00'.repeat(65_534)}`),
    ).toMatchObject({
      code: Cip209ApiErrorCode.InvalidRequest,
      info: 'The request must hold at most 65536 bytes',
    });
  });
});

describe('balanceAndSignTx signing requirements', () => {
  it('counts a key-hash guard and a withdrawal as signing requirements', async () => {
    const result = await accepted({
      transaction: transaction({
        guards: [own.credential],
        withdrawals: [{ stakeAddress: ownStake.rewardAccount, quantity: ADA }],
      }),
      form: 'transaction',
      isBodyChanged: true,
    });
    expect(result.topLevelKeyHashes.sort()).toEqual(
      [own.keyHash, ownStake.keyHash].sort(),
    );
    expect(result.outcome).toBe('signs-and-submits');
  });

  it('lists the foreign keys the top level still waits for', async () => {
    const result = await accepted({
      transaction: transaction({
        inputs: [OWN_INPUT],
        guards: [foreign.credential, other.credential],
      }),
      form: 'transaction',
      isBodyChanged: true,
    });
    expect(result.outcome).toBe('awaits-signatures');
    expect(result.awaitedKeyHashes).toEqual([foreign.keyHash, other.keyHash]);
  });

  it('does not count a witness whose signature is over another body', async () => {
    const elsewhere = transaction(
      { inputs: [FOREIGN_INPUT], fee: 1n },
      { signers: [foreign] },
    );
    const forged = transaction({ inputs: [FOREIGN_INPUT] });
    forged.setWitnessSet(elsewhere.witnessSet());
    const result = await accepted({
      transaction: forged,
      form: 'transaction',
      isBodyChanged: false,
    });
    expect(result.outcome).toBe('awaits-signatures');
    expect(result.awaitedKeyHashes).toEqual([foreign.keyHash]);
  });

  it('signs a subtransaction that spends an own input before the top level', async () => {
    const sub = subSpending(OWN_INPUT_2, []);
    const result = await accepted({
      transaction: transaction(
        { inputs: [OWN_INPUT] },
        { subTransactions: [subSpending(FOREIGN_INPUT, [foreign]), sub] },
      ),
      form: 'subTransactions',
      isBodyChanged: true,
    });
    expect(result.subTransactionSignings).toEqual([
      { index: 1, id: sub.getId(), keyHashes: [own.keyHash] },
    ]);
    expect(result.outcome).toBe('signs-and-submits');
  });

  it('signs the top level again when it signs a subtransaction of a balanced transaction', async () => {
    const result = await accepted({
      transaction: transaction(
        { inputs: [OWN_INPUT] },
        { subTransactions: [subSpending(OWN_INPUT_2, [])], signers: [own] },
      ),
      form: 'transaction',
      isBodyChanged: false,
    });
    expect(result.topLevelKeyHashes).toEqual([own.keyHash]);
    expect(result).toMatchObject({
      form: 'balancedTransaction',
      outcome: 'signs-and-submits',
    });
  });

  describe('native-script guard', () => {
    it('is met when the script is supplied and the wallet holds its keys', async () => {
      const script = allOf(own);
      const result = await accepted({
        transaction: transaction(
          { guards: [guardOf(script)] },
          { scripts: [script] },
        ),
        form: 'transaction',
        isBodyChanged: true,
      });
      expect(result).toMatchObject({
        outcome: 'signs-and-submits',
        topLevelKeyHashes: [own.keyHash],
        awaitedScriptHashes: [],
      });
    });

    it('is found on a reference input', async () => {
      const script = allOf(own);
      const reference = txIn('c1');
      const result = await planBalanceAndSign({
        cbor: SUPPLIED,
        balance: async () => ({
          transaction: transaction({
            guards: [guardOf(script)],
            referenceInputs: [reference],
          }),
          form: 'transaction',
          isBodyChanged: true,
        }),
        isDijkstraEra: true,
        ownKeyHashes: [own.keyHash],
        inputResolver: resolverOf([
          utxo(reference, foreign, { coins: ADA, scriptReference: script }),
        ]),
      });
      expect(result).toMatchObject({
        isRefused: false,
        outcome: 'signs-and-submits',
        topLevelKeyHashes: [own.keyHash],
      });
    });

    it('leaves the transaction incomplete when another signature is missing', async () => {
      const script = allOf(own, foreign);
      const result = await accepted({
        transaction: transaction(
          { guards: [guardOf(script)] },
          { scripts: [script] },
        ),
        form: 'transaction',
        isBodyChanged: true,
      });
      expect(result).toMatchObject({
        outcome: 'awaits-signatures',
        topLevelKeyHashes: [own.keyHash],
        awaitedScriptHashes: [guardOf(script).hash],
      });
    });

    it('leaves the transaction incomplete when the script is missing', async () => {
      const guard = guardOf(allOf(own));
      const result = await accepted({
        transaction: transaction({ inputs: [OWN_INPUT], guards: [guard] }),
        form: 'transaction',
        isBodyChanged: true,
      });
      expect(result).toMatchObject({
        outcome: 'awaits-signatures',
        awaitedScriptHashes: [guard.hash],
      });
    });

    it('is met for a subtransaction by a script the top level attaches', async () => {
      const script = allOf(foreign);
      const guarded = subTransaction({ guards: [guardOf(script)] }, [foreign]);
      const tx = transaction(
        { inputs: [OWN_INPUT] },
        { subTransactions: [guarded], scripts: [script] },
      );
      const result = await accepted({
        transaction: tx,
        form: 'transaction',
        isBodyChanged: true,
      });
      expect(result).toMatchObject({
        outcome: 'signs-and-submits',
        subTransactionSignings: [],
        topLevelKeyHashes: [own.keyHash],
      });
      await expect(findSignTxRefusal(tx, context())).resolves.toBeUndefined();
    });

    it('is met for the top level by a script a subtransaction attaches', async () => {
      const script = allOf(own);
      const carrier = subTransaction({}, [], [script]);
      const result = await accepted({
        transaction: transaction(
          { inputs: [OWN_INPUT], guards: [guardOf(script)] },
          { subTransactions: [carrier] },
        ),
        form: 'transaction',
        isBodyChanged: true,
      });
      expect(result).toMatchObject({
        outcome: 'signs-and-submits',
        subTransactionSignings: [],
        topLevelKeyHashes: [own.keyHash],
        awaitedScriptHashes: [],
      });
    });

    it('is met for a subtransaction by a script an input of another level carries', async () => {
      const script = allOf(foreign);
      const reference = txIn('c1');
      const guarded = subTransaction({ guards: [guardOf(script)] }, [foreign]);
      const result = await planBalanceAndSign({
        cbor: SUPPLIED,
        balance: async () => ({
          transaction: transaction(
            { inputs: [OWN_INPUT], referenceInputs: [reference] },
            { subTransactions: [guarded] },
          ),
          form: 'transaction',
          isBodyChanged: true,
        }),
        isDijkstraEra: true,
        ownKeyHashes: [own.keyHash],
        inputResolver: resolverOf([
          ...utxos,
          utxo(reference, foreign, { coins: ADA, scriptReference: script }),
        ]),
      });
      expect(result).toMatchObject({
        isRefused: false,
        outcome: 'signs-and-submits',
      });
    });

    it('does not block a subtransaction that carries a script for another level', async () => {
      const script = allOf(foreign);
      const carrier = subTransaction({}, [], [script]);
      const tx = transaction(
        { inputs: [OWN_INPUT], guards: [guardOf(script)] },
        { subTransactions: [carrier] },
      );
      const result = await accepted({
        transaction: tx,
        form: 'transaction',
        isBodyChanged: true,
      });
      expect(result).toMatchObject({
        outcome: 'awaits-signatures',
        subTransactionSignings: [],
        awaitedScriptHashes: [guardOf(script).hash],
      });
      await expect(findSignTxRefusal(tx, context())).resolves.toBeUndefined();
    });

    it('fails on a guard it requires that the level does not list', async () => {
      const script: Cardano.NativeScript = {
        __type: Cardano.ScriptType.Native,
        kind: Cardano.NativeScriptKind.RequireGuard,
        credential: own.credential,
      };
      const locked = txIn('d1');
      const planned = async (guards?: Cardano.Credential[]) =>
        planBalanceAndSign({
          cbor: SUPPLIED,
          balance: async () => ({
            transaction: transaction(
              { inputs: [locked], ...(guards && { guards }) },
              { scripts: [script] },
            ),
            form: 'transaction',
            isBodyChanged: true,
          }),
          isDijkstraEra: true,
          ownKeyHashes: [own.keyHash],
          inputResolver: resolverOf([
            utxo(locked, scriptAddress(guardOf(script)), { coins: 10n * ADA }),
          ]),
        });
      await expect(planned()).resolves.toMatchObject({
        outcome: 'awaits-signatures',
        topLevelKeyHashes: [],
        awaitedScriptHashes: [guardOf(script).hash],
      });
      await expect(planned([own.credential])).resolves.toMatchObject({
        outcome: 'signs-and-submits',
        topLevelKeyHashes: [own.keyHash],
        awaitedScriptHashes: [],
      });
    });

    it('reads a guard the top level lists as a key hash', async () => {
      const script: Cardano.NativeScript = {
        __type: Cardano.ScriptType.Native,
        kind: Cardano.NativeScriptKind.RequireGuard,
        credential: own.credential,
      };
      const locked = txIn('d1');
      const inputResolver = resolverOf([
        utxo(locked, scriptAddress(guardOf(script)), { coins: 10n * ADA }),
      ]);
      const listing = (signers: Party[]) =>
        transaction(
          { inputs: [locked], requiredExtraSignatures: [own.keyHash] },
          { scripts: [script], signers },
        );
      expect(listing([]).toCore().body.guards).toBeUndefined();
      await expect(
        planBalanceAndSign({
          cbor: SUPPLIED,
          balance: async () => ({
            transaction: listing([]),
            form: 'transaction',
            isBodyChanged: true,
          }),
          isDijkstraEra: true,
          ownKeyHashes: [own.keyHash],
          inputResolver,
        }),
      ).resolves.toMatchObject({
        outcome: 'signs-and-submits',
        topLevelKeyHashes: [own.keyHash],
        awaitedScriptHashes: [],
      });
      await expect(
        isTransactionComplete(listing([own]).toCbor(), { inputResolver }),
      ).resolves.toBe(true);
    });

    it('reads a guard a subtransaction lists as a key hash', async () => {
      const script: Cardano.NativeScript = {
        __type: Cardano.ScriptType.Native,
        kind: Cardano.NativeScriptKind.RequireGuard,
        credential: foreign.credential,
      };
      const locked = txIn('d1');
      const inputResolver = resolverOf([
        ...utxos,
        utxo(locked, scriptAddress(guardOf(script)), { coins: 10n * ADA }),
      ]);
      const guarded = subTransaction(
        { inputs: [locked], requiredExtraSignatures: [foreign.keyHash] },
        [foreign],
        [script],
      );
      expect(guarded.toCore().body.guards).toBeUndefined();
      const tx = transaction(
        { inputs: [OWN_INPUT] },
        { subTransactions: [guarded] },
      );
      await expect(
        planBalanceAndSign({
          cbor: SUPPLIED,
          balance: async () => ({
            transaction: tx,
            form: 'transaction',
            isBodyChanged: true,
          }),
          isDijkstraEra: true,
          ownKeyHashes: [own.keyHash],
          inputResolver,
        }),
      ).resolves.toMatchObject({
        isRefused: false,
        outcome: 'signs-and-submits',
        subTransactionSignings: [],
      });
      await expect(
        findSignTxRefusal(tx, { ownKeyHashes: [own.keyHash], inputResolver }),
      ).resolves.toBeUndefined();
    });
  });

  describe('scripts a body requires', () => {
    const script = allOf(foreign);
    const required = guardOf(script);
    const policy = required.hash as unknown as Cardano.PolicyId;
    const assetId = Cardano.AssetId.fromParts(policy, Cardano.AssetName(''));
    const locked = txIn('d1');
    const reference = txIn('c1');
    const resolver = (withScript: boolean) =>
      resolverOf([
        ...utxos,
        utxo(locked, scriptAddress(required), { coins: 10n * ADA }),
        utxo(reference, foreign, {
          coins: ADA,
          ...(withScript && { scriptReference: script }),
        }),
      ]);
    const anchor = {
      url: 'https://example.com/anchor',
      dataHash: 'ab'.repeat(32) as Crypto.Hash32ByteBase16,
    };
    const rows: { label: string; body: () => Partial<Cardano.TxBody> }[] = [
      {
        label: 'an input at a script address',
        body: () => ({ inputs: [OWN_INPUT, locked] }),
      },
      {
        label: 'collateral at a script address',
        body: () => ({ collaterals: [locked] }),
      },
      {
        label: 'a withdrawal from a script account',
        body: () => ({
          withdrawals: [
            { stakeAddress: scriptRewardAccount(required), quantity: ADA },
          ],
        }),
      },
      {
        label: 'a mint policy',
        body: () => ({ mint: new Map([[assetId, 1n]]) }),
      },
      {
        label: 'a certificate with a script stake credential',
        body: () => ({
          certificates: [
            {
              __typename: Cardano.CertificateType.StakeDeregistration,
              stakeCredential: required,
            },
          ],
        }),
      },
      {
        label: 'a certificate with a script DRep credential',
        body: () => ({
          certificates: [
            {
              __typename: Cardano.CertificateType.UpdateDelegateRepresentative,
              dRepCredential: required,
              anchor: null,
            },
          ],
        }),
      },
      {
        label: 'a certificate with a script committee cold credential',
        body: () => ({
          certificates: [
            {
              __typename: Cardano.CertificateType.AuthorizeCommitteeHot,
              coldCredential: required,
              hotCredential: own.credential,
            },
          ],
        }),
      },
      {
        label: 'a script voter',
        body: () => ({
          votingProcedures: [
            {
              voter: {
                __typename: Cardano.VoterType.dRepScriptHash,
                credential: {
                  type: Cardano.CredentialType.ScriptHash,
                  hash: required.hash,
                },
              },
              votes: [
                {
                  actionId: { id: txIn('e1').txId, actionIndex: 0 },
                  votingProcedure: { vote: Cardano.Vote.yes, anchor: null },
                },
              ],
            },
          ],
        }),
      },
      {
        label: 'a proposal with a guardrails script',
        body: () => ({
          proposalProcedures: [
            {
              deposit: 100n * ADA,
              rewardAccount: own.rewardAccount,
              anchor,
              governanceAction: {
                __typename:
                  Cardano.GovernanceActionType.treasury_withdrawals_action,
                withdrawals: new Set([
                  { rewardAccount: own.rewardAccount, coin: ADA },
                ]),
                policyHash: required.hash,
              },
            },
          ],
        }),
      },
      {
        label: 'a parameter change proposal with a guardrails script',
        body: () => ({
          proposalProcedures: [
            {
              deposit: 100n * ADA,
              rewardAccount: own.rewardAccount,
              anchor,
              governanceAction: {
                __typename:
                  Cardano.GovernanceActionType.parameter_change_action,
                governanceActionId: null,
                protocolParamUpdate: {},
                policyHash: required.hash,
              },
            },
          ],
        }),
      },
    ];
    const planned = async (
      body: Partial<Cardano.TxBody>,
      withScript: boolean,
      signers: Party[] = [],
    ) => {
      const tx = transaction(
        { inputs: [OWN_INPUT], ...body, referenceInputs: [reference] },
        { signers },
      );
      const inputResolver = resolver(withScript);
      const result = await planBalanceAndSign({
        cbor: SUPPLIED,
        balance: async () => ({
          transaction: tx,
          form: 'transaction',
          isBodyChanged: false,
        }),
        isDijkstraEra: true,
        ownKeyHashes: [own.keyHash],
        inputResolver,
      });
      return {
        result,
        isComplete: await isTransactionComplete(tx.toCbor(), { inputResolver }),
      };
    };

    it.each(rows)(
      'awaits the script of $label when no level provides it',
      async row => {
        const { result, isComplete } = await planned(row.body(), false, [own]);
        expect(result).toMatchObject({
          outcome: 'awaits-signatures',
          awaitedScriptHashes: [required.hash],
        });
        expect(isComplete).toBe(false);
      },
    );

    it.each(rows)(
      'awaits the native script of $label until its keys have signed',
      async row => {
        const { result, isComplete } = await planned(row.body(), true, [own]);
        expect(result).toMatchObject({
          outcome: 'awaits-signatures',
          awaitedScriptHashes: [required.hash],
        });
        expect(isComplete).toBe(false);
      },
    );

    it.each(rows)(
      'is complete with the native script of $label satisfied',
      async row => {
        const { result, isComplete } = await planned(row.body(), true, [
          own,
          foreign,
        ]);
        expect(result).toMatchObject({
          outcome: 'submits-only',
          awaitedScriptHashes: [],
        });
        expect(isComplete).toBe(true);
      },
    );

    it('does not pass a subtransaction that mints under a policy no key of its own satisfies', async () => {
      const minting = subTransaction({ mint: new Map([[assetId, 1n]]) });
      const result = await plan({
        transaction: transaction(
          { inputs: [OWN_INPUT] },
          { subTransactions: [minting], scripts: [script] },
        ),
        form: 'subTransaction',
        isBodyChanged: true,
      });
      expect(result).toMatchObject({
        isRefused: true,
        refusal: {
          code: Cip209TxSignErrorCode.SubTxWitnessesMissing,
          missingWitnesses: [{ index: 0, scriptHashes: [required.hash] }],
        },
      });
    });
  });
});

describe('balanceAndSignTx before the Dijkstra era', () => {
  const sub = () => subSpending(FOREIGN_INPUT, [foreign]);
  const wrapping = () =>
    transaction({ inputs: [OWN_INPUT] }, { subTransactions: [sub()] });
  const invalidRequest = {
    isRefused: true,
    refusal: { type: 'APIError', code: Cip209ApiErrorCode.InvalidRequest },
  };

  it.each([
    { label: 'one subtransaction', cbor: () => sub().toCbor() },
    {
      label: 'several subtransactions',
      cbor: () => `82${sub().toCbor()}${sub().toCbor()}`,
    },
    {
      label: 'a top-level transaction that carries subtransactions',
      cbor: () => wrapping().toCbor(),
    },
  ])('refuses $label without balancing it', async ({ cbor }) => {
    const balance = vi.fn(async () => {
      throw builderError('CannotBalanceError', 'no funds');
    });
    const result = await planBalanceAndSign({
      cbor: cbor(),
      balance,
      isDijkstraEra: false,
      ...context(),
    });
    expect(result).toMatchObject(invalidRequest);
    expect(balance).not.toHaveBeenCalled();
  });

  it.each<BalancedTransaction['form']>(['subTransaction', 'subTransactions'])(
    'refuses what the balancer read as the %s form',
    async form => {
      const result = await plan(
        { transaction: wrapping(), form, isBodyChanged: true },
        false,
      );
      expect(result).toMatchObject(invalidRequest);
    },
  );

  it('applies the same rules to a transaction without subtransactions', async () => {
    const tx = transaction({ inputs: [OWN_INPUT] });
    const result = await planBalanceAndSign({
      cbor: tx.toCbor(),
      balance: async () => ({
        transaction: tx,
        form: 'transaction',
        isBodyChanged: true,
      }),
      isDijkstraEra: false,
      ...context(),
    });
    expect(result).toMatchObject({
      isRefused: false,
      form: 'incompleteTransaction',
      outcome: 'signs-and-submits',
    });
  });

  it('accepts the subtransaction forms once the era is active', async () => {
    const result = await planBalanceAndSign({
      cbor: sub().toCbor(),
      balance: async () => ({
        transaction: wrapping(),
        form: 'subTransaction',
        isBodyChanged: true,
      }),
      isDijkstraEra: true,
      ...context(),
    });
    expect(result).toMatchObject({ isRefused: false, form: 'subTransaction' });
  });
});

describe('balanceAndSignTx errors', () => {
  const guard: Cardano.Credential = {
    type: Cardano.CredentialType.ScriptHash,
    hash: 'ab'.repeat(28) as Crypto.Hash28ByteBase16,
  };

  const rows: {
    name: string;
    fields?: Record<string, unknown>;
    expected: Record<string, unknown>;
  }[] = [
    {
      name: 'BodyLockedError',
      fields: { foreignKeyHashes: ['cd'.repeat(28)] },
      expected: {
        type: 'TxSignError',
        code: 3,
        foreignKeyHashes: ['cd'.repeat(28)],
      },
    },
    {
      name: 'CannotBalanceError',
      fields: { reason: 'insufficientFunds' },
      expected: { type: 'TxSignError', code: 4, reason: 'insufficientFunds' },
    },
    {
      name: 'EvaluationFailedError',
      expected: { type: 'TxSignError', code: 5 },
    },
    {
      name: 'UnsatisfiedGuardError',
      fields: { credential: guard, missing: 'script' },
      expected: { type: 'TxSignError', code: 6, credential: guard },
    },
    {
      name: 'InvalidSuppliedTransactionError',
      expected: { type: 'APIError', code: -1 },
    },
    {
      name: 'UnresolvedInputError',
      expected: { type: 'APIError', code: -1 },
    },
    {
      name: 'MissingCostModelError',
      expected: { type: 'APIError', code: -2 },
    },
    { name: 'TypeError', expected: { type: 'APIError', code: -2 } },
  ];

  it.each(rows)(
    'maps $name to $expected.type $expected.code',
    async ({ name, fields, expected }) => {
      const message = `${name} for guard ${guard.hash}`;
      const result = await planBalanceAndSign({
        cbor: SUPPLIED,
        balance: async () => {
          throw builderError(name, message, fields);
        },
        isDijkstraEra: true,
        ...context(),
      });
      expect(result).toEqual({
        isRefused: true,
        refusal: { ...expected, info: message },
      });
    },
  );

  it('maps a thrown value that is no error to an internal error', () => {
    expect(toBalancingRefusal('offline')).toEqual({
      type: 'APIError',
      code: Cip209ApiErrorCode.InternalError,
      info: 'offline',
    });
  });

  it('numbers the codes as CIP-209 does', () => {
    expect(Cip209TxSignErrorCode).toEqual({
      BodyLocked: 3,
      CannotBalance: 4,
      EvaluationFailed: 5,
      UnsatisfiedGuard: 6,
      SubTxWitnessesMissing: 7,
    });
    expect(Cip209TxSendErrorCode).toEqual({ Refused: 1, Failure: 2 });
    expect(Cip209ApiErrorCode).toEqual({
      InvalidRequest: -1,
      InternalError: -2,
    });
  });

  it('reports every subtransaction witness the wallet cannot provide in one error', async () => {
    const lacksForeign = subSpending(FOREIGN_INPUT, []);
    const complete = subSpending(OWN_INPUT_2, [own]);
    const lacksTwo = subTransaction(
      { inputs: [OTHER_INPUT], guards: [foreign.credential, own.credential] },
      [],
    );
    const result = await plan({
      transaction: transaction(
        { inputs: [OWN_INPUT] },
        { subTransactions: [lacksForeign, complete, lacksTwo] },
      ),
      form: 'subTransactions',
      isBodyChanged: true,
    });
    expect(result).toEqual({
      isRefused: true,
      refusal: {
        type: 'TxSignError',
        code: Cip209TxSignErrorCode.SubTxWitnessesMissing,
        info:
          `Subtransactions lack witnesses: ` +
          `subtransaction 0 (${lacksForeign.getId()}): key ${
            foreign.keyHash
          }; ` +
          `subtransaction 2 (${lacksTwo.getId()}): key ${
            foreign.keyHash
          }, key ${other.keyHash}`,
        missingWitnesses: [
          {
            index: 0,
            id: lacksForeign.getId(),
            ownKeyHashes: [],
            foreignKeyHashes: [foreign.keyHash],
            scriptHashes: [],
            unresolvedInputs: [],
          },
          {
            index: 2,
            id: lacksTwo.getId(),
            ownKeyHashes: [],
            foreignKeyHashes: [foreign.keyHash, other.keyHash],
            scriptHashes: [],
            unresolvedInputs: [],
          },
        ],
      },
    });
  });

  it('refuses a subtransaction with an input it cannot resolve', async () => {
    const unresolved = txIn('ee');
    const result = await plan({
      transaction: transaction(
        { inputs: [OWN_INPUT] },
        { subTransactions: [subSpending(unresolved, [foreign])] },
      ),
      form: 'subTransaction',
      isBodyChanged: true,
    });
    expect(result).toMatchObject({
      isRefused: true,
      refusal: {
        code: Cip209TxSignErrorCode.SubTxWitnessesMissing,
        missingWitnesses: [{ index: 0, unresolvedInputs: [unresolved] }],
      },
    });
  });

  it('refuses to sign a subtransaction under a top level another party already signed', async () => {
    const sub = subSpending(OWN_INPUT_2, []);
    const result = await plan({
      transaction: transaction(
        { inputs: [OWN_INPUT, FOREIGN_INPUT] },
        { subTransactions: [sub], signers: [foreign] },
      ),
      form: 'transaction',
      isBodyChanged: false,
    });
    expect(result).toMatchObject({
      isRefused: true,
      refusal: {
        code: Cip209TxSignErrorCode.SubTxWitnessesMissing,
        missingWitnesses: [
          { index: 0, id: sub.getId(), ownKeyHashes: [own.keyHash] },
        ],
      },
    });
  });

  it('signs a subtransaction under a top level only the own DRep key signed', async () => {
    const dRep = other;
    const sub = subSpending(OWN_INPUT_2, []);
    const signedByDRep = async (body: Partial<Cardano.TxBody>) =>
      planBalanceAndSign({
        cbor: SUPPLIED,
        balance: async () => ({
          transaction: transaction(
            { inputs: [OWN_INPUT], ...body },
            { subTransactions: [sub], signers: [dRep] },
          ),
          form: 'transaction',
          isBodyChanged: false,
        }),
        isDijkstraEra: true,
        ...context(),
        dRepKeyHash: dRep.keyHash,
      });
    const retiring = await signedByDRep({
      certificates: [
        {
          __typename: Cardano.CertificateType.UnregisterDelegateRepresentative,
          dRepCredential: dRep.credential,
          deposit: 500n * ADA,
        },
      ],
    });
    expect(retiring).toMatchObject({
      isRefused: false,
      outcome: 'signs-and-submits',
      subTransactionSignings: [
        { index: 0, id: sub.getId(), keyHashes: [own.keyHash] },
      ],
    });
    expect(
      !retiring.isRefused && [...retiring.topLevelKeyHashes].sort(),
    ).toEqual([own.keyHash, dRep.keyHash].sort());
    await expect(
      signedByDRep({ guards: [dRep.credential] }),
    ).resolves.toMatchObject({
      isRefused: true,
      refusal: { code: Cip209TxSignErrorCode.SubTxWitnessesMissing },
    });
  });

  it('refuses a top-level input it cannot resolve as an invalid request', async () => {
    const result = await plan({
      transaction: transaction({ inputs: [txIn('ee')] }),
      form: 'transaction',
      isBodyChanged: false,
    });
    expect(result).toMatchObject({
      isRefused: true,
      refusal: { type: 'APIError', code: Cip209ApiErrorCode.InvalidRequest },
    });
  });
});

describe('balanceAndSignTx result', () => {
  const failure = { code: Cip209TxSendErrorCode.Failure, info: 'rejected' };
  const rows: {
    label: string;
    submission: BalanceSignSubmission;
    expected: Record<string, unknown>;
  }[] = [
    {
      label: 'submitted',
      submission: { status: 'submitted' },
      expected: { complete: true, submitted: true },
    },
    {
      label: 'returned unsubmitted for other parties to sign',
      submission: { status: 'awaiting-signatures' },
      expected: { complete: false, submitted: false },
    },
    {
      label: 'submission failed',
      submission: { status: 'submit-failed', error: failure },
      expected: { complete: true, submitted: false, submitError: failure },
    },
  ];

  it.each(rows)('$label', ({ submission, expected }) => {
    const signed = transaction({ inputs: [OWN_INPUT] }, { signers: [own] });
    expect(buildBalanceSignResult(signed.toCbor(), submission)).toEqual({
      cbor: signed.toCbor(),
      txHash: signed.getId(),
      ...expected,
    });
  });

  it.each([
    {
      label: 'every witness present',
      signers: () => [own, foreign],
      isComplete: true,
    },
    { label: 'a witness missing', signers: () => [own], isComplete: false },
  ])(
    'tells a signed transaction with $label is complete: $isComplete',
    async row => {
      const signed = transaction(
        { inputs: [OWN_INPUT, FOREIGN_INPUT] },
        {
          subTransactions: [subSpending(OTHER_INPUT, [other])],
          signers: row.signers(),
        },
      );
      await expect(
        isTransactionComplete(signed.toCbor(), context()),
      ).resolves.toBe(row.isComplete);
    },
  );

  it('tells a transaction with an unwitnessed subtransaction is incomplete', async () => {
    const signed = transaction(
      { inputs: [OWN_INPUT] },
      { subTransactions: [subSpending(OTHER_INPUT, [])], signers: [own] },
    );
    await expect(
      isTransactionComplete(signed.toCbor(), context()),
    ).resolves.toBe(false);
  });
});
