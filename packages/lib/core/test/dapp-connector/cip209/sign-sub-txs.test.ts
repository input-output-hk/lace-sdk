import { Cardano, Serialization } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

import {
  Cip209ApiErrorCode,
  Cip209TxSignErrorCode,
  findSignSubTxsRequestRefusal,
  findSignTxRefusal,
  MAX_CIP209_REQUEST_HEX_LENGTH,
  MAX_SIGN_SUB_TXS_ENTRIES,
  planSignSubTxs,
} from '../../../src/dapp-connector/cip209';

import {
  ADA,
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
import { SIGN_SUB_TXS_REQUEST_SHAPES } from './sign-sub-txs-request-shapes';

import type { Party } from './fixtures';
import type {
  AcceptedSignSubTxsPlan,
  PlanSignSubTxsParams,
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

const reviewArgs = (): Omit<
  PlanSignSubTxsParams,
  'entries' | 'format' | 'isDijkstraEra'
> => ({
  ownAddresses: [own.address],
  ownRewardAccounts: [ownStake.rewardAccount],
  ownKeyHashes: [own.keyHash, ownStake.keyHash],
  inputResolver: resolverOf(utxos),
  protocolParameters: { poolDeposit: 500_000_000, stakeKeyDeposit: 2_000_000 },
});

const accepted = async (
  entries: string[],
  format?: string | null,
  isDijkstraEra = true,
): Promise<AcceptedSignSubTxsPlan> => {
  const plan = await planSignSubTxs({
    entries,
    format,
    isDijkstraEra,
    ...reviewArgs(),
  });
  if (plan.isRefused) {
    throw new Error(`Unexpected refusal: ${plan.refusal.info}`);
  }
  return plan;
};

/** An entry with its outer array re-framed as an indefinite-length one. */
const withIndefiniteFrame = (cbor: string): string => `9f${cbor.slice(2)}ff`;

/** One CBOR item: a byte string of the given number of bytes. */
const byteString = (bytes: number): string =>
  `59${bytes.toString(16).padStart(4, '0')}${'00'.repeat(bytes)}`;

/** The user gives 10 ADA to the foreign party. */
const userGives = () =>
  subTransaction({
    inputs: [OWN_INPUT],
    outputs: [txOut(foreign, 10n * ADA)],
  });

/** The foreign party gives 10 ADA to the user. */
const userReceives = () =>
  subTransaction(
    { inputs: [FOREIGN_INPUT], outputs: [txOut(own, 10n * ADA)] },
    [foreign],
  );

describe('signSubTxs', () => {
  it('plans one subtransaction', async () => {
    const entry = userGives();
    const plan = await accepted([entry.toCbor()]);
    expect(plan).toMatchObject({
      format: 'witnessSet',
      shouldExplainIndependentInclusion: false,
      entries: [
        {
          kind: 'subTransaction',
          index: 0,
          id: entry.getId(),
          cbor: entry.toCbor(),
          keyHashes: [own.keyHash],
          unresolvedInputs: [],
        },
      ],
    });
    expect(plan.entries[0].review).toMatchObject({
      id: entry.getId(),
      needsOwnSignature: true,
      ownChange: { coins: -10n * ADA },
    });
  });

  it('plans several subtransactions, each reviewed on its own, in order', async () => {
    const gives = userGives();
    const receives = userReceives();
    const plan = await accepted([gives.toCbor(), receives.toCbor()], 'full');
    expect(plan.format).toBe('full');
    expect(plan.shouldExplainIndependentInclusion).toBe(true);
    expect(
      plan.entries.map(({ id, index, kind }) => ({ id, index, kind })),
    ).toEqual([
      { id: gives.getId(), index: 0, kind: 'subTransaction' },
      { id: receives.getId(), index: 1, kind: 'subTransaction' },
    ]);
    expect(
      plan.entries.map(entry =>
        entry.kind === 'subTransaction' ? entry.review.ownChange.coins : null,
      ),
    ).toEqual([-10n * ADA, 10n * ADA]);
  });

  it('accepts a subtransaction the wallet has nothing to sign for', async () => {
    const plan = await accepted([userReceives().toCbor()]);
    expect(plan.entries[0]).toMatchObject({
      kind: 'subTransaction',
      keyHashes: [],
      review: { needsOwnSignature: false },
    });
  });

  it('accepts a subtransaction that still lacks the witness of another party', async () => {
    const entry = subTransaction({
      inputs: [OWN_INPUT, FOREIGN_INPUT],
      outputs: [txOut(own, 20n * ADA)],
    });
    const plan = await accepted([entry.toCbor()]);
    expect(plan.entries[0].keyHashes).toEqual([own.keyHash]);
  });

  it('signs nothing for a subtransaction the wallet already witnessed', async () => {
    const entry = subTransaction(
      { inputs: [OWN_INPUT], outputs: [txOut(foreign, 10n * ADA)] },
      [own],
    );
    const plan = await accepted([entry.toCbor()]);
    expect(plan.entries[0].keyHashes).toEqual([]);
  });

  it('reports the inputs of a subtransaction that do not resolve', async () => {
    const unresolved = txIn('ee');
    const entry = subTransaction({ inputs: [unresolved] });
    const plan = await accepted([entry.toCbor()]);
    expect(plan.entries[0]).toMatchObject({
      unresolvedInputs: [unresolved],
      review: { needsOwnSignature: true },
    });
  });

  it('plans an ordinary transaction entry as signTx would sign it', async () => {
    const sub = userGives();
    const ordinary = transaction({
      inputs: [OWN_INPUT_2],
      outputs: [txOut(foreign, 4n * ADA)],
      fee: ADA,
    });
    const plan = await accepted([sub.toCbor(), ordinary.toCbor()]);
    expect(plan.shouldExplainIndependentInclusion).toBe(false);
    expect(plan.entries[1]).toMatchObject({
      kind: 'transaction',
      index: 1,
      id: ordinary.getId(),
      cbor: ordinary.toCbor(),
      keyHashes: [own.keyHash],
      review: { total: { coins: -5n * ADA }, topLevel: { fee: ADA } },
    });
  });

  it('rejects an ordinary transaction entry with an unwitnessed subtransaction', async () => {
    const sub = userGives();
    const ordinary = transaction(
      { inputs: [OWN_INPUT_2] },
      { subTransactions: [sub] },
    );
    const plan = await planSignSubTxs({
      entries: [userReceives().toCbor(), ordinary.toCbor()],
      isDijkstraEra: true,
      ...reviewArgs(),
    });
    expect(plan).toMatchObject({
      isRefused: true,
      refusal: {
        code: Cip209TxSignErrorCode.SubTxWitnessesMissing,
        missingWitnesses: [{ index: 0, id: sub.getId() }],
      },
    });
  });

  it.each([
    { label: 'an empty list', entries: [], format: undefined },
    { label: 'an unknown format', entries: ['a0'], format: 'cbor' },
    { label: 'an entry that is not CBOR', entries: ['zz'], format: undefined },
    {
      label: 'an entry that is a witness set',
      entries: ['a0'],
      format: 'full',
    },
  ])('rejects $label as an invalid request', async ({ entries, format }) => {
    const plan = await planSignSubTxs({
      entries,
      format,
      isDijkstraEra: true,
      ...reviewArgs(),
    });
    expect(plan).toMatchObject({
      isRefused: true,
      refusal: { type: 'APIError', code: Cip209ApiErrorCode.InvalidRequest },
    });
  });

  it.each([
    {
      label: 'a subtransaction before the Dijkstra era',
      entries: () => [userGives().toCbor()],
      isDijkstraEra: false,
      expected: true,
    },
    {
      label: 'a subtransaction in the Dijkstra era',
      entries: () => [userGives().toCbor()],
      isDijkstraEra: true,
      expected: false,
    },
    {
      label: 'an ordinary transaction before the Dijkstra era',
      entries: () => [transaction({ inputs: [OWN_INPUT] }).toCbor()],
      isDijkstraEra: false,
      expected: false,
    },
    {
      label:
        'an ordinary transaction that carries subtransactions before the Dijkstra era',
      entries: () => [
        transaction(
          { inputs: [OWN_INPUT] },
          { subTransactions: [userReceives()] },
        ).toCbor(),
      ],
      isDijkstraEra: false,
      expected: true,
    },
  ])(
    'plans $label in any era and tells whether it is ahead of the era: $expected',
    async ({ entries, isDijkstraEra, expected }) => {
      const plan = await accepted(entries(), undefined, isDijkstraEra);
      expect(plan.hasSubTransactionsBeforeDijkstra).toBe(expected);
      expect(plan.entries[0].keyHashes).toEqual([own.keyHash]);
    },
  );

  it.each([
    {
      label: 'a subtransaction followed by a witness set',
      entry: () => `${userGives().toCbor()}a0`,
    },
    {
      label:
        'a subtransaction followed by a witness set, a validity flag and metadata',
      entry: () => `${userGives().toCbor()}a0f5a11902a26568656c6c6f`,
    },
    {
      label: 'a subtransaction followed by a stray break',
      entry: () => `${userGives().toCbor()}ff`,
    },
    {
      label: 'an ordinary transaction followed by another item',
      entry: () => `${transaction({ inputs: [OWN_INPUT] }).toCbor()}f6`,
    },
  ])('rejects $label as more than one CBOR item', async ({ entry }) => {
    const plan = await planSignSubTxs({
      entries: [userReceives().toCbor(), entry()],
      isDijkstraEra: true,
      ...reviewArgs(),
    });
    expect(plan).toEqual({
      isRefused: true,
      refusal: {
        type: 'APIError',
        code: Cip209ApiErrorCode.InvalidRequest,
        info: 'Entry 1 must be exactly one CBOR item',
      },
    });
  });

  it.each([
    { label: 'a format left out', format: undefined },
    { label: 'a null format', format: null },
  ])('reads $label as the witness set format', async ({ format }) => {
    const plan = await accepted([userGives().toCbor()], format);
    expect(plan.format).toBe('witnessSet');
  });

  it.each([
    { label: 'a subtransaction', entry: () => userGives().toCbor() },
    {
      label: 'an ordinary transaction',
      entry: () => transaction({ inputs: [OWN_INPUT] }).toCbor(),
    },
  ])(
    'rejects $label framed as an indefinite-length array, in either format',
    async ({ entry }) => {
      const indefinite = withIndefiniteFrame(entry());
      for (const format of ['witnessSet', 'full']) {
        const plan = await planSignSubTxs({
          entries: [userReceives().toCbor(), indefinite],
          format,
          isDijkstraEra: true,
          ...reviewArgs(),
        });
        expect(plan).toEqual({
          isRefused: true,
          refusal: {
            type: 'APIError',
            code: Cip209ApiErrorCode.InvalidRequest,
            info: 'Entry 1 must be framed as a definite-length array',
          },
        });
      }
    },
  );

  it('plans as many entries as a request may hold and rejects one more', async () => {
    const entries = Array.from({ length: MAX_SIGN_SUB_TXS_ENTRIES }, () =>
      userGives().toCbor(),
    );
    expect((await accepted(entries)).entries).toHaveLength(
      MAX_SIGN_SUB_TXS_ENTRIES,
    );

    const plan = await planSignSubTxs({
      entries: [...entries, userGives().toCbor()],
      isDijkstraEra: true,
      ...reviewArgs(),
    });
    expect(plan).toEqual({
      isRefused: true,
      refusal: {
        type: 'APIError',
        code: Cip209ApiErrorCode.InvalidRequest,
        info: 'The request must hold at most 16 entries',
      },
    });
  });

  it('rejects entries that add up to more hex than a request may hold', async () => {
    const half = byteString(MAX_CIP209_REQUEST_HEX_LENGTH / 4 - 3);
    expect(half).toHaveLength(MAX_CIP209_REQUEST_HEX_LENGTH / 2);
    expect(findSignSubTxsRequestRefusal([half, half])).toBeUndefined();

    for (const entries of [
      [half, half, userGives().toCbor()],
      [userGives().toCbor(), half, half],
    ]) {
      const plan = await planSignSubTxs({
        entries,
        isDijkstraEra: true,
        ...reviewArgs(),
      });
      expect(plan).toEqual({
        isRefused: true,
        refusal: {
          type: 'APIError',
          code: Cip209ApiErrorCode.InvalidRequest,
          info: 'The entries must hold at most 65536 bytes in all',
        },
      });
    }
  });

  it('numbers the limits of a request as the connectors do', () => {
    expect(MAX_SIGN_SUB_TXS_ENTRIES).toBe(16);
    expect(MAX_CIP209_REQUEST_HEX_LENGTH).toBe(131_072);
  });

  it('signs for a native script an entry requires and provides itself', async () => {
    const script: Cardano.NativeScript = {
      __type: Cardano.ScriptType.Native,
      kind: Cardano.NativeScriptKind.RequireSignature,
      keyHash: own.keyHash,
    };
    const guard: Cardano.Credential = {
      type: Cardano.CredentialType.ScriptHash,
      hash: Serialization.NativeScript.fromCore(script).hash(),
    };
    const provided = subTransaction({ guards: [guard] }, [], [script]);
    const absent = subTransaction({ guards: [guard] });
    const plan = await accepted([provided.toCbor(), absent.toCbor()]);
    expect(plan.entries.map(({ keyHashes }) => keyHashes)).toEqual([
      [own.keyHash],
      [],
    ]);
  });
});

describe('the shape of a signSubTxs request', () => {
  const isListOfStrings = (subTxs: unknown): subTxs is string[] =>
    Array.isArray(subTxs) && subTxs.every(entry => typeof entry === 'string');
  const isFormatArgument = (
    format: unknown,
  ): format is string | null | undefined =>
    format === undefined || format === null || typeof format === 'string';

  it.each(
    SIGN_SUB_TXS_REQUEST_SHAPES.flatMap(({ name, subTxs, format, expected }) =>
      isListOfStrings(subTxs) && isFormatArgument(format)
        ? [{ name, subTxs, format, expected }]
        : [],
    ),
  )('decides $name: $expected', ({ subTxs, format, expected }) => {
    const refusal = findSignSubTxsRequestRefusal(subTxs, format);

    expect(refusal === undefined ? 'accepted' : 'invalid').toBe(expected);
    if (refusal) {
      expect(refusal).toMatchObject({
        type: 'APIError',
        code: Cip209ApiErrorCode.InvalidRequest,
      });
    }
  });

  it.each([
    ['lacks its last hex digit', (entry: string) => entry.slice(0, -1)],
    ['is followed by one hex digit', (entry: string) => `${entry}0`],
    ['holds a character that is no hex digit', (entry: string) => `zz${entry}`],
    ['is empty', () => ''],
  ])(
    'refuses an entry that %s before it is decoded, naming the entry',
    async (_, mutate) => {
      const entry = userGives().toCbor();

      const result = await planSignSubTxs({
        entries: [entry, mutate(entry)],
        isDijkstraEra: true,
        ...reviewArgs(),
      });

      expect(result).toEqual({
        isRefused: true,
        refusal: {
          type: 'APIError',
          code: Cip209ApiErrorCode.InvalidRequest,
          info: 'Entry 1 must be a non-empty even-length hex string',
        },
      });
    },
  );

  it('reads hex digits of either case as the same entry', async () => {
    const entry = userGives().toCbor();

    const [lower, upper] = await Promise.all(
      [entry, entry.toUpperCase()].map(async written =>
        planSignSubTxs({
          entries: [written],
          isDijkstraEra: true,
          ...reviewArgs(),
        }),
      ),
    );

    expect(upper.isRefused).toBe(false);
    expect((upper as AcceptedSignSubTxsPlan).entries[0].id).toBe(
      (lower as AcceptedSignSubTxsPlan).entries[0].id,
    );
  });
});

describe('amended signTx', () => {
  const context = () => ({
    ownKeyHashes: [own.keyHash, ownStake.keyHash],
    inputResolver: resolverOf(utxos),
  });

  it('signs a transaction without subtransactions', async () => {
    const tx = transaction({ inputs: [OWN_INPUT, FOREIGN_INPUT] });
    await expect(findSignTxRefusal(tx, context())).resolves.toBeUndefined();
  });

  it('signs a transaction whose subtransactions are fully witnessed', async () => {
    const tx = transaction(
      { inputs: [OWN_INPUT] },
      {
        subTransactions: [
          userReceives(),
          subTransaction({ inputs: [OWN_INPUT_2] }, [own]),
        ],
      },
    );
    await expect(findSignTxRefusal(tx, context())).resolves.toBeUndefined();
  });

  it('rejects when a subtransaction still needs the user witness, reporting all in one error', async () => {
    const needsOwn = userGives();
    const needsBoth = subTransaction({
      inputs: [OWN_INPUT_2, OTHER_INPUT],
      guards: [ownStake.credential],
    });
    const tx = transaction(
      { inputs: [] },
      { subTransactions: [needsOwn, userReceives(), needsBoth] },
    );
    const refusal = await findSignTxRefusal(tx, context());
    expect(refusal).toEqual({
      type: 'TxSignError',
      code: 7,
      info:
        `Subtransactions lack witnesses: ` +
        `subtransaction 0 (${needsOwn.getId()}): key ${own.keyHash}; ` +
        `subtransaction 2 (${needsBoth.getId()}): key ${
          ownStake.keyHash
        }, key ${own.keyHash}, key ${other.keyHash}`,
      missingWitnesses: [
        {
          index: 0,
          id: needsOwn.getId(),
          ownKeyHashes: [own.keyHash],
          foreignKeyHashes: [],
          scriptHashes: [],
          unresolvedInputs: [],
        },
        {
          index: 2,
          id: needsBoth.getId(),
          ownKeyHashes: [ownStake.keyHash, own.keyHash],
          foreignKeyHashes: [other.keyHash],
          scriptHashes: [],
          unresolvedInputs: [],
        },
      ],
    });
  });

  it('rejects when a subtransaction lacks the witness of another party', async () => {
    const lacksForeign = subTransaction({ inputs: [FOREIGN_INPUT] });
    const tx = transaction(
      { inputs: [OWN_INPUT] },
      { subTransactions: [lacksForeign] },
    );
    await expect(findSignTxRefusal(tx, context())).resolves.toMatchObject({
      code: Cip209TxSignErrorCode.SubTxWitnessesMissing,
      missingWitnesses: [
        { index: 0, ownKeyHashes: [], foreignKeyHashes: [foreign.keyHash] },
      ],
    });
  });

  it('asks for the DRep key for a certificate of the own DRep', async () => {
    const dRep = other;
    const retiring = subTransaction({
      certificates: [
        {
          __typename: Cardano.CertificateType.UnregisterDelegateRepresentative,
          dRepCredential: dRep.credential,
          deposit: 500n * ADA,
        },
      ],
    });
    const tx = transaction(
      { inputs: [OWN_INPUT] },
      { subTransactions: [retiring] },
    );
    await expect(
      findSignTxRefusal(tx, { ...context(), dRepKeyHash: dRep.keyHash }),
    ).resolves.toMatchObject({
      missingWitnesses: [
        { ownKeyHashes: [dRep.keyHash], foreignKeyHashes: [] },
      ],
    });
  });

  describe('native scripts of a subtransaction', () => {
    const signedBy = ({ keyHash }: Party): Cardano.NativeScript => ({
      __type: Cardano.ScriptType.Native,
      kind: Cardano.NativeScriptKind.RequireSignature,
      keyHash,
    });
    const anyOf = (
      ...scripts: Cardano.NativeScript[]
    ): Cardano.NativeScript => ({
      __type: Cardano.ScriptType.Native,
      kind: Cardano.NativeScriptKind.RequireAnyOf,
      scripts,
    });
    const after = (slot: number): Cardano.NativeScript => ({
      __type: Cardano.ScriptType.Native,
      kind: Cardano.NativeScriptKind.RequireTimeAfter,
      slot: Cardano.Slot(slot),
    });
    const hashOf = (script: Cardano.NativeScript) =>
      Serialization.NativeScript.fromCore(script).hash();
    const guardOf = (script: Cardano.NativeScript): Cardano.Credential => ({
      type: Cardano.CredentialType.ScriptHash,
      hash: hashOf(script),
    });
    const refusalFor = async (sub: Serialization.SubTransaction) =>
      findSignTxRefusal(
        transaction({ inputs: [OWN_INPUT] }, { subTransactions: [sub] }),
        context(),
      );

    it('asks nothing of the user when the present witnesses satisfy the script', async () => {
      const script = anyOf(signedBy(own), signedBy(foreign));
      const sub = subTransaction(
        { guards: [guardOf(script)] },
        [foreign],
        [script],
      );
      await expect(refusalFor(sub)).resolves.toBeUndefined();
    });

    it('asks for the own key a script names when it is not yet satisfied', async () => {
      const script = anyOf(signedBy(own), signedBy(foreign));
      const sub = subTransaction({ guards: [guardOf(script)] }, [], [script]);
      await expect(refusalFor(sub)).resolves.toMatchObject({
        missingWitnesses: [{ ownKeyHashes: [own.keyHash], scriptHashes: [] }],
      });
    });

    it('names a script no key of the user completes', async () => {
      const script = anyOf(signedBy(foreign), after(100));
      const sub = subTransaction({ guards: [guardOf(script)] }, [], [script]);
      const refusal = await refusalFor(sub);
      expect(refusal).toMatchObject({
        missingWitnesses: [
          { ownKeyHashes: [], scriptHashes: [hashOf(script)] },
        ],
      });
      expect(refusal?.info).toBe(
        `Subtransactions lack witnesses: subtransaction 0 (${sub.getId()}): script ${hashOf(
          script,
        )}`,
      );
    });

    it('asks nothing for a script the subtransaction carries and does not require', async () => {
      const script = signedBy(foreign);
      const sub = subTransaction({}, [], [script]);
      await expect(refusalFor(sub)).resolves.toBeUndefined();
    });

    it('fails closed on a script with a slot it cannot read exactly', async () => {
      const script = after(2 ** 60);
      const sub = subTransaction(
        {
          guards: [guardOf(script)],
          validityInterval: { invalidBefore: Cardano.Slot(2 ** 60) },
        },
        [],
        [script],
      );
      await expect(refusalFor(sub)).resolves.toMatchObject({
        missingWitnesses: [{ scriptHashes: [hashOf(script)] }],
      });
    });
  });

  it('does not count a subtransaction witness with a malformed signature', async () => {
    const signed = subTransaction({ inputs: [FOREIGN_INPUT] }, [foreign]);
    const core = signed.toCore();
    const [publicKey] = [...core.witness.signatures.keys()];
    const malformed = Serialization.SubTransaction.fromCore({
      ...core,
      witness: {
        signatures: new Map([
          [publicKey, 'ab'.repeat(10) as unknown as Crypto.Ed25519SignatureHex],
        ]),
      },
    });
    const tx = transaction(
      { inputs: [OWN_INPUT] },
      { subTransactions: [malformed] },
    );
    await expect(findSignTxRefusal(tx, context())).resolves.toMatchObject({
      missingWitnesses: [
        { id: signed.getId(), foreignKeyHashes: [foreign.keyHash] },
      ],
    });
  });

  it('does not ask for the DRep key for a guard alone', async () => {
    const dRep = other;
    const guarded = subTransaction({ guards: [dRep.credential] });
    const tx = transaction(
      { inputs: [OWN_INPUT] },
      { subTransactions: [guarded] },
    );
    await expect(
      findSignTxRefusal(tx, { ...context(), dRepKeyHash: dRep.keyHash }),
    ).resolves.toMatchObject({
      missingWitnesses: [
        { ownKeyHashes: [], foreignKeyHashes: [dRep.keyHash] },
      ],
    });
  });
});
