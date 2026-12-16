import { HexBlob } from '@lace-lib/cardano-util';

import { CborReader, CborReaderState, CborTag } from '../../Serialization/CBOR';
import { PlutusData } from '../../Serialization/PlutusData/PlutusData';

type PropertyValue =
  | PropertyValue[]
  | number
  | string
  | { [key: string]: PropertyValue };

const readValue = (
  reader: CborReader,
  depth = 0,
  isMapKey = false,
): PropertyValue => {
  if (depth > 64) throw new Error('CIP-68 metadata is nested too deeply');
  const state = reader.peekState();
  if (state === CborReaderState.StartArray) {
    reader.readStartArray();
    const items = [];
    while (reader.peekState() !== CborReaderState.EndArray)
      items.push(readValue(reader, depth + 1));
    reader.readEndArray();
    return items;
  }
  if (state === CborReaderState.StartMap) {
    reader.readStartMap();
    const entries = new Map<string, PropertyValue>();
    while (reader.peekState() !== CborReaderState.EndMap) {
      const key = readValue(reader, depth + 1, true);
      if (typeof key !== 'string' && typeof key !== 'number')
        throw new Error('Expected a CIP-68 metadata property key');
      const displayKey = String(key);
      if (entries.has(displayKey))
        throw new Error('Ambiguous CIP-68 metadata property key');
      entries.set(displayKey, readValue(reader, depth + 1));
    }
    reader.readEndMap();
    return Object.fromEntries(entries);
  }
  if (
    state === CborReaderState.ByteString ||
    state === CborReaderState.StartIndefiniteLengthByteString
  ) {
    const bytes = Buffer.from(reader.readByteString());
    if (bytes.length === 0) return '0x';
    const hasControl = bytes.some(byte => {
      if (byte === 0x09 || byte === 0x0a || byte === 0x0d) return isMapKey;
      return byte < 0x20 || byte === 0x7f;
    });
    if (hasControl) return bytes.toString('hex');
    const text = bytes.toString('utf8');
    return text.trim().length > 0 && bytes.equals(Buffer.from(text))
      ? text
      : bytes.toString('hex');
  }
  let integer: bigint;
  if (state === CborReaderState.Tag) {
    const tag = reader.peekTag();
    if (tag !== CborTag.UnsignedBigNum && tag !== CborTag.NegativeBigNum)
      throw new Error('Unsupported CIP-68 property tag');
    integer = PlutusData.fromCbor(
      HexBlob.fromBytes(reader.readEncodedValue()),
    ).asInteger()!;
  } else {
    integer = reader.readInt();
  }
  const number = Number(integer);
  return Number.isSafeInteger(number) ? number : integer.toString();
};

/**
 * Decodes one CBOR-encoded CIP-68 property for display. Binary bytes stay in hex and
 * integers outside the safe range become decimal strings. Returns the original input
 * for malformed, ambiguous, unsupported or oversized values.
 */
export const decodeProperty = (value: string): PropertyValue => {
  if (value.length > 2 * 65_536 || value.length % 2 !== 0) return value;
  try {
    const reader = new CborReader(HexBlob(value));
    const decoded = readValue(reader);
    return reader.getBytesRemaining() === 0 ? decoded : value;
  } catch {
    return value;
  }
};
