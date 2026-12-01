import {
  decodeReviewTransaction,
  transactionReviewFacts,
} from '@lace-lib/core/dapp-connector/review';
import { Cardano, Crypto, HexBlob, Serialization } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

const address = Cardano.PaymentAddress(
  Cardano.Address.fromBytes(HexBlob(`60${'11'.repeat(28)}`)).toBech32(),
);
const credential = {
  type: Cardano.CredentialType.KeyHash as const,
  hash: Crypto.Hash28ByteBase16('11'.repeat(28)),
};
const vote: Cardano.VotingProcedures[number] = {
  voter: { __typename: Cardano.VoterType.dRepKeyHash, credential },
  votes: [
    {
      actionId: { id: Cardano.TransactionId('77'.repeat(32)), actionIndex: 1 },
      votingProcedure: { vote: Cardano.Vote.yes, anchor: null },
    },
  ],
};
const subTransaction: Cardano.SubTransaction = {
  body: {
    inputs: [{ txId: Cardano.TransactionId('33'.repeat(32)), index: 0 }],
    outputs: [{ address, value: { coins: 3_000_000n } }],
    certificates: [
      {
        __typename: Cardano.CertificateType.VoteDelegation,
        stakeCredential: credential,
        dRep: credential,
      },
    ],
    votingProcedures: [vote],
  },
  witness: { signatures: new Map() },
};
const bytes = (body: Partial<Cardano.TxBody> = {}) =>
  Serialization.Transaction.fromCore({
    id: Cardano.TransactionId('00'.repeat(32)),
    witness: { signatures: new Map() },
    body: {
      inputs: [{ txId: Cardano.TransactionId('22'.repeat(32)), index: 0 }],
      outputs: [{ address, value: { coins: 2_000_000n } }],
      fee: 200_000n,
      ...body,
    },
  }).toCbor();

describe('shared byte-derived transaction review facts', () => {
  it('requires explicit batch support and preserves governance from every level', () => {
    const cbor = bytes({
      subTransactions: [subTransaction],
      votingProcedures: [vote],
    });
    expect(() => decodeReviewTransaction(cbor)).toThrow(
      'review does not support',
    );
    const tx = decodeReviewTransaction(cbor, {
      renderedDijkstraFields: ['subTransactions'],
    });
    const facts = transactionReviewFacts(tx);
    expect(facts.certificates).toEqual(subTransaction.body.certificates);
    expect(facts.votingProcedures).toEqual([vote, vote]);
    expect(
      facts.outputs.map(({ level, output }) => [level, output.value.coins]),
    ).toEqual([
      [0, 2_000_000n],
      [1, 3_000_000n],
    ]);
  });

  it('does not offer a batch-internal output as a destination', () => {
    const cbor = bytes({
      subTransactions: [subTransaction],
      inputs: [
        {
          txId: Serialization.SubTransaction.fromCore(subTransaction).getId(),
          index: 0,
        },
      ],
    });
    const facts = transactionReviewFacts(
      decodeReviewTransaction(cbor, {
        renderedDijkstraFields: ['subTransactions'],
      }),
    );
    expect(facts.outputs.map(({ level }) => level)).toEqual([0]);
  });

  it('does not silently enable another unrendered field when batches are enabled', () => {
    expect(() =>
      decodeReviewTransaction(
        bytes({
          subTransactions: [subTransaction],
          guards: [{ ...credential, type: Cardano.CredentialType.ScriptHash }],
        }),
        { renderedDijkstraFields: ['subTransactions'] },
      ),
    ).toThrow('review does not support');
  });

  it('requires explicit support for scheduled pool retirement', () => {
    const cbor = bytes({
      certificates: [
        {
          __typename: Cardano.CertificateType.PoolRetirement,
          poolId: Cardano.PoolId.fromKeyHash(
            Crypto.Ed25519KeyHashHex('22'.repeat(28)),
          ),
          epoch: Cardano.EpochNo(200),
        },
      ],
    });
    expect(() => decodeReviewTransaction(cbor)).toThrow(
      'Pool retirement effects',
    );
    expect(
      transactionReviewFacts(
        decodeReviewTransaction(cbor, { supportsPoolRetirement: true }),
      ).certificates,
    ).toHaveLength(1);
  });
});
