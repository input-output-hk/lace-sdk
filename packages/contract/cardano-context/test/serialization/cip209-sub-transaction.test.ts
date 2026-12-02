import { Cardano, Serialization, setInConwayEra } from '@lace-lib/cardano-core';
import {
  Ed25519PublicKeyHex,
  Ed25519SignatureHex,
} from '@lace-lib/cardano-crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildCip209SignedTransactionEntry,
  buildCip209SignSubTxsEntry,
} from '../../src/serialization/cip209-sub-transaction';

import type { HexBlob } from '@lace-lib/cardano-util';

const SET_TAG = 'd90102';
const EMPTY_WITNESS_SET = 'a0';

const ADDRESS = Cardano.PaymentAddress(
  'addr_test1qqt3r9kd56aq9ajynjkz8hdfw3kc0pcv3tpzug8azxls62tvvz7nw9gmznn65g4ksrrfvyzhz52knc3mqxdyya47gz2qmcjmcq',
);

const pubKey = (byte: string) => Ed25519PublicKeyHex(byte.repeat(32));
const signature = (byte: string) => Ed25519SignatureHex(byte.repeat(64));

const nativeScript: Cardano.NativeScript = {
  __type: Cardano.ScriptType.Native,
  kind: Cardano.NativeScriptKind.RequireTimeAfter,
  slot: Cardano.Slot(1),
};

/**
 * A subtransaction that carries a native script and the given vkey witnesses,
 * with its sets tagged or plain.
 */
const subTransactionCbor = ({
  isTagged = false,
  signatures = new Map(),
}: {
  isTagged?: boolean;
  signatures?: Cardano.Signatures;
} = {}): HexBlob => {
  setInConwayEra(isTagged);
  const cbor = Serialization.SubTransaction.fromCore({
    body: {
      inputs: [{ txId: Cardano.TransactionId('cd'.repeat(32)), index: 0 }],
      outputs: [{ address: ADDRESS, value: { coins: 1_000_000n } }],
    },
    witness: { scripts: [nativeScript], signatures },
  }).toCbor();
  setInConwayEra(false);
  return cbor;
};

const decode = (cbor: HexBlob) => Serialization.SubTransaction.fromCbor(cbor);

const decodeSignatures = (witnessSetCbor: HexBlob): Cardano.Signatures =>
  Serialization.TransactionWitnessSet.fromCbor(witnessSetCbor).toCore()
    .signatures;

describe('buildCip209SignSubTxsEntry', () => {
  beforeEach(() => setInConwayEra(false));
  afterEach(() => setInConwayEra(false));

  describe('witnessSet format', () => {
    it('is the default and returns a witness set with the wallet witnesses only', () => {
      const serializedSubTransaction = subTransactionCbor();
      const signatures = new Map([[pubKey('aa'), signature('11')]]);

      const entry = buildCip209SignSubTxsEntry({
        serializedSubTransaction,
        signatures,
      });

      expect(entry).toBe(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction,
          signatures,
          format: 'witnessSet',
        }),
      );
      const witnessSet =
        Serialization.TransactionWitnessSet.fromCbor(entry).toCore();
      expect(witnessSet.signatures).toEqual(signatures);
      expect(witnessSet.scripts).toBeUndefined();
    });

    it('returns the empty witness set when the wallet adds no witnesses', () => {
      expect(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction: subTransactionCbor(),
          signatures: new Map(),
        }),
      ).toBe(EMPTY_WITNESS_SET);
    });

    it('leaves out a witness the subtransaction already carries', () => {
      const carried = [pubKey('aa'), signature('11')] as const;
      const added = [pubKey('bb'), signature('22')] as const;

      const entry = buildCip209SignSubTxsEntry({
        serializedSubTransaction: subTransactionCbor({
          signatures: new Map([carried]),
        }),
        signatures: new Map([carried, added]),
      });

      expect(decodeSignatures(entry)).toEqual(new Map([added]));
    });

    it('returns a different signature the wallet produced for a carried key', () => {
      const entry = buildCip209SignSubTxsEntry({
        serializedSubTransaction: subTransactionCbor({
          signatures: new Map([[pubKey('aa'), signature('11')]]),
        }),
        signatures: new Map([[pubKey('aa'), signature('99')]]),
      });

      expect(decodeSignatures(entry).get(pubKey('aa'))).toBe(signature('99'));
    });

    it('encodes the vkey set as the subtransaction encodes its sets, whatever inConwayEra says', () => {
      const signatures = new Map([[pubKey('aa'), signature('11')]]);
      const plain = subTransactionCbor();
      const tagged = subTransactionCbor({ isTagged: true });

      for (const isConwayEra of [false, true]) {
        setInConwayEra(isConwayEra);
        expect(
          buildCip209SignSubTxsEntry({
            serializedSubTransaction: plain,
            signatures,
          }),
        ).not.toContain(SET_TAG);
        expect(
          buildCip209SignSubTxsEntry({
            serializedSubTransaction: tagged,
            signatures,
          }),
        ).toMatch(new RegExp(`^a100${SET_TAG}`));
      }
    });
  });

  describe('full format', () => {
    it.each([
      ['a non-minimal map header', 'b802', ''],
      ['an indefinite-length map', 'bf', 'ff'],
    ])(
      'keeps the body bytes as given when the body has %s',
      (_, header, terminator) => {
        const reader = new Serialization.CborReader(subTransactionCbor());
        reader.readStartArray();
        const [body, witnessSet, auxiliaryData] = [0, 1, 2].map(() =>
          Buffer.from(reader.readEncodedValue()).toString('hex'),
        );
        expect(body.startsWith('a2')).toBe(true);
        const givenBody = `${header}${body.slice(2)}${terminator}`;

        const entry = buildCip209SignSubTxsEntry({
          serializedSubTransaction:
            `83${givenBody}${witnessSet}${auxiliaryData}` as HexBlob,
          signatures: new Map([[pubKey('aa'), signature('11')]]),
          format: 'full',
        });

        expect(entry.startsWith(`83${givenBody}`)).toBe(true);
        expect(decode(entry).toCore().witness.signatures).toEqual(
          new Map([[pubKey('aa'), signature('11')]]),
        );
      },
    );

    it('adds to a tagged vkey set the subtransaction carries and keeps it tagged', () => {
      const carried = [pubKey('aa'), signature('11')] as const;
      const added = [pubKey('bb'), signature('22')] as const;
      const serializedSubTransaction = subTransactionCbor({
        isTagged: true,
        signatures: new Map([carried]),
      });
      expect(
        decode(serializedSubTransaction)
          .witnessSet()
          .vkeys()!
          .toCbor()
          .startsWith(SET_TAG),
      ).toBe(true);

      const signed = decode(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction,
          signatures: new Map([added]),
          format: 'full',
        }),
      );

      expect(signed.witnessSet().vkeys()!.toCbor().startsWith(SET_TAG)).toBe(
        true,
      );
      expect(signed.toCore().witness.signatures).toEqual(
        new Map([carried, added]),
      );
      expect(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction,
          signatures: new Map([carried, added]),
        }),
      ).toMatch(new RegExp(`^a100${SET_TAG}81`));
    });

    it('returns the subtransaction with the wallet witnesses added to the carried ones', () => {
      const carried = [pubKey('aa'), signature('11')] as const;
      const added = [pubKey('bb'), signature('22')] as const;
      const serializedSubTransaction = subTransactionCbor({
        signatures: new Map([carried]),
      });

      const signed = decode(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction,
          signatures: new Map([added]),
          format: 'full',
        }),
      );

      expect(signed.toCore().witness.signatures).toEqual(
        new Map([carried, added]),
      );
      expect(signed.toCore().witness.scripts).toEqual([nativeScript]);
    });

    it('keeps the body bytes, and so the subtransaction id', () => {
      const serializedSubTransaction = subTransactionCbor({ isTagged: true });
      const original = decode(serializedSubTransaction);

      setInConwayEra(false);
      const signed = decode(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction,
          signatures: new Map([[pubKey('aa'), signature('11')]]),
          format: 'full',
        }),
      );

      expect(signed.body().toCbor()).toBe(original.body().toCbor());
      expect(signed.getId()).toBe(original.getId());
      expect(signed.witnessSet().vkeys()!.toCbor().startsWith(SET_TAG)).toBe(
        true,
      );
    });

    it('replaces a different signature the subtransaction carries for the same key', () => {
      const signed = decode(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction: subTransactionCbor({
            signatures: new Map([[pubKey('aa'), signature('11')]]),
          }),
          signatures: new Map([[pubKey('aa'), signature('99')]]),
          format: 'full',
        }),
      );

      expect(signed.toCore().witness.signatures).toEqual(
        new Map([[pubKey('aa'), signature('99')]]),
      );
    });

    it('returns the subtransaction unchanged when the wallet adds no witnesses', () => {
      const serializedSubTransaction = subTransactionCbor({
        signatures: new Map([[pubKey('aa'), signature('11')]]),
      });

      expect(
        buildCip209SignSubTxsEntry({
          serializedSubTransaction,
          signatures: new Map([[pubKey('aa'), signature('11')]]),
          format: 'full',
        }),
      ).toBe(serializedSubTransaction);
    });
  });

  it('throws when the bytes are not a subtransaction', () => {
    expect(() =>
      buildCip209SignSubTxsEntry({
        serializedSubTransaction: 'deadbeef' as HexBlob,
        signatures: new Map(),
      }),
    ).toThrow();
  });
});

/**
 * A transaction that carries a native script and the given vkey witnesses,
 * with its sets tagged or plain.
 */
const transactionCbor = ({
  isTagged = false,
  signatures = new Map(),
}: {
  isTagged?: boolean;
  signatures?: Cardano.Signatures;
} = {}): HexBlob => {
  setInConwayEra(isTagged);
  const cbor = Serialization.Transaction.fromCore({
    id: Cardano.TransactionId('00'.repeat(32)),
    body: {
      inputs: [{ txId: Cardano.TransactionId('cd'.repeat(32)), index: 0 }],
      outputs: [{ address: ADDRESS, value: { coins: 1_000_000n } }],
      fee: 200_000n,
    },
    witness: { scripts: [nativeScript], signatures },
  }).toCbor();
  setInConwayEra(false);
  return cbor;
};

/** The elements of a transaction frame, each as the hex it is encoded in. */
const frameElements = (cbor: HexBlob): string[] => {
  const reader = new Serialization.CborReader(cbor);
  const length = reader.readStartArray()!;
  return Array.from({ length }, () =>
    Buffer.from(reader.readEncodedValue()).toString('hex'),
  );
};

const decodeTransaction = (cbor: HexBlob) =>
  Serialization.Transaction.fromCbor(Serialization.TxCBOR(cbor));

describe('buildCip209SignedTransactionEntry', () => {
  beforeEach(() => setInConwayEra(false));
  afterEach(() => setInConwayEra(false));

  const carried = [pubKey('aa'), signature('11')] as const;
  const added = [pubKey('bb'), signature('22')] as const;

  it('adds the wallet witnesses to the carried ones and keeps every other element of the frame', () => {
    const serializedTransaction = transactionCbor({
      signatures: new Map([carried]),
    });
    const [body, , isValid, auxiliaryData] = frameElements(
      serializedTransaction,
    );

    const entry = buildCip209SignedTransactionEntry({
      serializedTransaction,
      signatures: new Map([added]),
    });

    const [signedBody, , signedIsValid, signedAuxiliaryData] =
      frameElements(entry);
    expect(frameElements(entry)).toHaveLength(4);
    expect(signedBody).toBe(body);
    expect(signedIsValid).toBe(isValid);
    expect(signedAuxiliaryData).toBe(auxiliaryData);
    const signed = decodeTransaction(entry);
    expect(signed.getId()).toBe(
      decodeTransaction(serializedTransaction).getId(),
    );
    expect(signed.toCore().witness.signatures).toEqual(
      new Map([carried, added]),
    );
    expect(signed.toCore().witness.scripts).toEqual([nativeScript]);
  });

  it('keeps a frame without the validity flag as it is', () => {
    const [body, witnessSet, , auxiliaryData] = frameElements(
      transactionCbor({ signatures: new Map([carried]) }),
    );
    const serializedTransaction =
      `83${body}${witnessSet}${auxiliaryData}` as HexBlob;

    const entry = buildCip209SignedTransactionEntry({
      serializedTransaction,
      signatures: new Map([added]),
    });

    const elements = frameElements(entry);
    expect(elements).toHaveLength(3);
    expect(elements[0]).toBe(body);
    expect(elements[2]).toBe(auxiliaryData);
    expect(
      Serialization.TransactionWitnessSet.fromCbor(
        elements[1] as HexBlob,
      ).toCore().signatures,
    ).toEqual(new Map([carried, added]));
  });

  it('keeps a tagged vkey set tagged, whatever inConwayEra says', () => {
    const serializedTransaction = transactionCbor({
      isTagged: true,
      signatures: new Map([carried]),
    });

    setInConwayEra(false);
    const signed = decodeTransaction(
      buildCip209SignedTransactionEntry({
        serializedTransaction,
        signatures: new Map([added]),
      }),
    );

    expect(signed.witnessSet().vkeys()!.toCbor().startsWith(SET_TAG)).toBe(
      true,
    );
    expect(signed.getId()).toBe(
      decodeTransaction(serializedTransaction).getId(),
    );
  });

  it('returns the transaction unchanged when the wallet adds no witnesses', () => {
    const serializedTransaction = transactionCbor({
      signatures: new Map([carried]),
    });

    expect(
      buildCip209SignedTransactionEntry({
        serializedTransaction,
        signatures: new Map([carried]),
      }),
    ).toBe(serializedTransaction);
  });

  it('throws when the bytes are not a transaction', () => {
    expect(() =>
      buildCip209SignedTransactionEntry({
        serializedTransaction: 'deadbeef' as HexBlob,
        signatures: new Map(),
      }),
    ).toThrow();
  });
});
