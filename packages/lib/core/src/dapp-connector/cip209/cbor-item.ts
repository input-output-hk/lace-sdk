/**
 * Telling whether dApp-supplied CBOR is written as whole bytes of hex, is
 * one item and nothing more, and how its outer array is framed. The decoders
 * read the first item and ignore what follows it, so bytes after it would
 * travel with a request without being part of what the wallet reviews and
 * signs.
 */
import { HexBlob, Serialization } from '@lace-lib/vendor';

/** One or more bytes written as hex, two digits each, in either case. */
const HEX_BYTES = /^(?:[\da-f]{2})+$/i;

/**
 * Whether the text is one or more whole bytes of hex. Digits of either case
 * are hex. An empty text, a text of an odd length and a text that holds
 * anything but hex digits are not: the decoders would read such a text
 * without its last digit, or not at all.
 *
 * @param cbor - The CBOR hex the dApp passed.
 * @returns True for a non-empty, even-length hex string.
 */
export const isHexBytes = (cbor: string): boolean => HEX_BYTES.test(cbor);

/**
 * Whether bytes follow the first CBOR item.
 *
 * @param cbor - The CBOR hex the dApp passed.
 * @returns True when the first item reads and bytes remain after it. False
 *   for exactly one item, and for CBOR that cannot be read, which is left
 *   for its decoder to refuse.
 */
export const hasBytesAfterFirstItem = (cbor: string): boolean => {
  try {
    const reader = new Serialization.CborReader(HexBlob(cbor));
    reader.readEncodedValue();
    return reader.getBytesRemaining() > 0;
  } catch {
    return false;
  }
};

/**
 * Whether the outer array of an entry has no stated length. Only the frame
 * is looked at: what it holds may use any encoding.
 *
 * @param cbor - The CBOR hex the dApp passed.
 * @returns True for an array without a length. False for an array with one,
 *   and for CBOR that is no array or cannot be read, which is left for its
 *   decoder to refuse.
 */
export const hasIndefiniteLengthFrame = (cbor: string): boolean => {
  try {
    const reader = new Serialization.CborReader(HexBlob(cbor));
    return (
      reader.peekState() === Serialization.CborReaderState.StartArray &&
      reader.readStartArray() === null
    );
  } catch {
    return false;
  }
};
