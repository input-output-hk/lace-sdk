/**
 * Reading the keys of an encoded transaction body without decoding it. A
 * top-level body and a subtransaction body share one frame, and the keys
 * they carry tell them apart.
 */
import { Serialization } from '@lace-lib/vendor';

import type { HexBlob } from '@lace-lib/vendor';

/**
 * Whether an encoded body carries a key.
 *
 * @param bodyCbor - The encoded body, a CBOR map.
 * @param key - The key to look for.
 * @returns True when the map has the key.
 */
export const hasBodyKey = (bodyCbor: HexBlob, key: bigint): boolean => {
  const reader = new Serialization.CborReader(bodyCbor);
  const size = reader.readStartMap();
  for (
    let read = 0;
    size === null
      ? reader.peekState() !== Serialization.CborReaderState.EndMap
      : read < size;
    read++
  ) {
    if (reader.readInt() === key) return true;
    reader.skipValue();
  }
  return false;
};
