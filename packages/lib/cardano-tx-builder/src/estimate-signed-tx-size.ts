import { Serialization } from '@lace-lib/cardano-core';

import { getUniqueSignerKeyHashes } from './getUniqueSigners';

import type { Cardano } from '@lace-lib/cardano-core';
import type * as Crypto from '@lace-lib/cardano-crypto';

// A vkey witness is a fixed-width 32-byte key plus 64-byte signature, so only
// the witness COUNT affects the serialized size. These dummy values are
// content-independent (keeping the estimate deterministic). The keys are
// distinct per index so the signatures map does not dedupe and under-count.
const DUMMY_SIGNATURE = 'f'.repeat(128) as Crypto.Ed25519SignatureHex;
const dummyVkey = (index: number): Crypto.Ed25519PublicKeyHex =>
  index.toString(16).padStart(64, '0') as Crypto.Ed25519PublicKeyHex;

/**
 * Byte length of `tx` once signed. Estimated exactly by populating one dummy
 * vkey witness per unique signer and letting the serializer measure the result
 * (the cardano-sdk `getTxSize` technique), which counts the real Conway witness
 * set framing, unlike a hand-summed byte formula. The body and auxiliary
 * data keep the bytes `tx` carries.
 *
 * `resolvedInputs` must resolve every input so the signer count (input payment
 * keys plus withdrawal / certificate stake keys) is complete: an incomplete set
 * would under-count witnesses and under-estimate the size, the dangerous
 * direction for a size guard.
 */
export const estimateSignedTxSize = (
  tx: Serialization.Transaction,
  resolvedInputs: Cardano.Utxo[],
): number => {
  const core = tx.toCore();
  const signerCount = getUniqueSignerKeyHashes(core, resolvedInputs).size;
  const signatures: Cardano.Signatures = new Map();
  for (let index = 0; index < signerCount; index++) {
    signatures.set(dummyVkey(index), DUMMY_SIGNATURE);
  }
  const signed = Serialization.Transaction.fromCbor(tx.toCbor());
  signed.setWitnessSet(
    Serialization.TransactionWitnessSet.fromCore({
      ...core.witness,
      signatures,
    }),
  );
  // CBOR hex is even-length, two hex chars per byte.
  return signed.toCbor().length / 2;
};

/**
 * The bytes `count` more vkey witnesses add to a witness set, next to the
 * ones it already carries. Both sizes are measured in the same encoding, so
 * the difference holds whatever encoding the witness set was written in.
 *
 * @param witness - The witness set the witnesses are added to.
 * @param count - How many vkey witnesses are added.
 * @returns The bytes the added witnesses take.
 */
export const addedVkeyWitnessesSize = (
  witness: Cardano.Witness,
  count: number,
): number => {
  if (count === 0) return 0;
  const sizeWith = (signatures: Cardano.Signatures): number =>
    Serialization.TransactionWitnessSet.fromCore({
      ...witness,
      signatures,
    }).toCbor().length / 2;
  const signatures: Cardano.Signatures = new Map(witness.signatures);
  for (let index = 0; index < count; index++) {
    signatures.set(dummyVkey(index), DUMMY_SIGNATURE);
  }
  return sizeWith(signatures) - sizeWith(witness.signatures);
};
