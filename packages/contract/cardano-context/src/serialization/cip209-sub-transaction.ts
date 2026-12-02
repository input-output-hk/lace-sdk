import { Serialization } from '@lace-lib/cardano-core';
import { HexBlob } from '@lace-lib/cardano-util';

import { encodeCborSet } from './cbor-set-encoding';

import type { Cardano } from '@lace-lib/cardano-core';

const VKEY_WITNESSES_KEY = 0n;
const WITNESS_SET_INDEX = 1;

/**
 * What a CIP-209 `signSubTxs` call returns per entry: the witness set the
 * wallet adds (`witnessSet`, the default), or the signed subtransaction
 * (`full`).
 */
export type Cip209SignSubTxsFormat = 'full' | 'witnessSet';

/** One entry of a witness set map, its value kept as the bytes it was read in. */
type WitnessSetEntry = { key: bigint; value: Uint8Array };

/** Whether an encoded set carries the set tag. */
const isTaggedSet = (setCbor: HexBlob): boolean => {
  const reader = new Serialization.CborReader(setCbor);
  return (
    reader.peekState() === Serialization.CborReaderState.Tag &&
    reader.peekTag() === Serialization.CborTag.Set
  );
};

/** Reads the fields of an encoded witness set, in the order given. */
const witnessSetEntriesOf = (witnessSetCbor: Uint8Array): WitnessSetEntry[] => {
  const reader = new Serialization.CborReader(
    HexBlob.fromBytes(witnessSetCbor),
  );
  const entries: WitnessSetEntry[] = [];
  reader.readStartMap();
  while (reader.peekState() !== Serialization.CborReaderState.EndMap)
    entries.push({ key: reader.readInt(), value: reader.readEncodedValue() });
  return entries;
};

/** Writes witness set fields back as one map, keeping each value's bytes. */
const encodeWitnessSet = (entries: readonly WitnessSetEntry[]): Uint8Array => {
  const writer = new Serialization.CborWriter();
  writer.writeStartMap(entries.length);
  for (const { key, value } of entries) {
    writer.writeInt(key);
    writer.writeEncodedValue(value);
  }
  return writer.encode();
};

/** The elements of an encoded array, each kept as the bytes it was read in. */
const frameElementsOf = (frameCbor: HexBlob): Uint8Array[] => {
  const reader = new Serialization.CborReader(frameCbor);
  const elements: Uint8Array[] = [];
  reader.readStartArray();
  while (reader.peekState() !== Serialization.CborReaderState.EndArray)
    elements.push(reader.readEncodedValue());
  return elements;
};

/**
 * The subtransaction or transaction with its vkey witnesses replaced. The
 * frame keeps its elements: the body, the auxiliary data, the validity flag of
 * a transaction and every other witness set field keep the bytes they were
 * given in, so the id and the script data still match.
 */
const withVkeyWitnesses = (
  frameCbor: HexBlob,
  vkeySetCbor: HexBlob,
): HexBlob => {
  const elements = frameElementsOf(frameCbor);
  const vkeys: WitnessSetEntry = {
    key: VKEY_WITNESSES_KEY,
    value: Buffer.from(vkeySetCbor, 'hex'),
  };
  const writer = new Serialization.CborWriter();
  writer.writeStartArray(elements.length);
  for (const [index, element] of elements.entries()) {
    writer.writeEncodedValue(
      index === WITNESS_SET_INDEX
        ? encodeWitnessSet([
            vkeys,
            ...witnessSetEntriesOf(element).filter(
              ({ key }) => key !== VKEY_WITNESSES_KEY,
            ),
          ])
        : element,
    );
  }
  return writer.encodeAsHex();
};

/** The parts of a subtransaction or a transaction an entry is built from. */
type WitnessedFrame = Pick<
  Serialization.SubTransaction | Serialization.Transaction,
  'witnessSet'
> & {
  body: () => { inputs: () => { toCbor: () => HexBlob } };
};

/**
 * Builds the entry of a decoded subtransaction or transaction. See
 * {@link buildCip209SignSubTxsEntry} for what each format holds.
 */
const buildEntry = ({
  serialized,
  frame,
  signatures,
  format,
}: {
  serialized: HexBlob;
  frame: WitnessedFrame;
  signatures: Cardano.Signatures;
  format: Cip209SignSubTxsFormat;
}): HexBlob => {
  const carriedVkeys = frame.witnessSet().vkeys();
  const carried = carriedVkeys?.values() ?? [];
  const carriedSignatures = new Map(
    carried.map(witness => [witness.vkey(), witness.signature()]),
  );
  const ownSignatures = [...signatures].filter(
    ([publicKey, signature]) => carriedSignatures.get(publicKey) !== signature,
  );

  if (ownSignatures.length === 0) {
    return format === 'full'
      ? serialized
      : new Serialization.CborWriter().writeStartMap(0).encodeAsHex();
  }

  const isTagged = isTaggedSet(
    (carriedVkeys ?? frame.body().inputs()).toCbor(),
  );
  const ownWitnesses = ownSignatures.map(signature =>
    Serialization.VkeyWitness.fromCore(signature).toCbor(),
  );

  if (format === 'full') {
    const overridden = new Set(ownSignatures.map(([publicKey]) => publicKey));
    return withVkeyWitnesses(
      serialized,
      encodeCborSet(
        [
          ...carried
            .filter(witness => !overridden.has(witness.vkey()))
            .map(witness => witness.toCbor()),
          ...ownWitnesses,
        ],
        isTagged,
      ),
    );
  }

  return HexBlob.fromBytes(
    encodeWitnessSet([
      {
        key: VKEY_WITNESSES_KEY,
        value: Buffer.from(encodeCborSet(ownWitnesses, isTagged), 'hex'),
      },
    ]),
  );
};

/**
 * Builds one entry of the list a CIP-209 `signSubTxs` call returns, for a
 * subtransaction and the vkey witnesses the wallet produced for it.
 *
 * The wallet's witnesses are those the subtransaction does not already carry,
 * compared by public key and signature, so a freshly produced signature
 * overrides a different one for the same key. With `witnessSet` the entry is a
 * witness set holding exactly those, or the empty map when there are none.
 * With `full` it is the subtransaction with those witnesses added to the ones
 * it carries, or the subtransaction unchanged when there are none.
 *
 * The vkey set follows the encoding of the set the subtransaction already
 * carries, or of its inputs when it carries none, so the assembled
 * subtransaction stays consistent. The maps are written directly to avoid
 * `TransactionWitnessSet.toCbor()`, which re-encodes the set under the global
 * `inConwayEra` flag. Throws when the CBOR is not a subtransaction.
 */
export const buildCip209SignSubTxsEntry = ({
  serializedSubTransaction,
  signatures,
  format = 'witnessSet',
}: {
  serializedSubTransaction: HexBlob;
  signatures: Cardano.Signatures;
  format?: Cip209SignSubTxsFormat;
}): HexBlob =>
  buildEntry({
    serialized: serializedSubTransaction,
    frame: Serialization.SubTransaction.fromCbor(serializedSubTransaction),
    signatures,
    format,
  });

/**
 * Builds the `full` entry a CIP-209 `signSubTxs` call returns for an ordinary
 * transaction: the transaction with the vkey witnesses the wallet produced
 * added to the ones it carries, or the transaction unchanged when the wallet
 * adds none.
 *
 * The frame is kept as given, with or without the validity flag, and so are
 * the bytes of the body, of the auxiliary data and of every other witness set
 * field. The wallet's witnesses and the encoding of the vkey set are decided
 * as {@link buildCip209SignSubTxsEntry} decides them. Throws when the CBOR is
 * not a transaction.
 */
export const buildCip209SignedTransactionEntry = ({
  serializedTransaction,
  signatures,
}: {
  serializedTransaction: HexBlob;
  signatures: Cardano.Signatures;
}): HexBlob =>
  buildEntry({
    serialized: serializedTransaction,
    frame: Serialization.Transaction.fromCbor(
      Serialization.TxCBOR(serializedTransaction),
    ),
    signatures,
    format: 'full',
  });
