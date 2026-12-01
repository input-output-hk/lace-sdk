/**
 * The witness set a CIP-30 `signTx` call answers with: only the vkey witnesses
 * this call produced, which the dApp merges into its own copy of the
 * transaction. Scripts and witnesses the request already carried are left out.
 */
import { Buffer, Serialization } from '@lace-lib/vendor';

import type { Cardano } from '@lace-lib/vendor';

/** `transaction_witness_set` map key of the vkey witness set. */
const VKEY_WITNESSES_KEY = 0;

const vkeyWitnessesOf = (
  tx: Serialization.Transaction,
): readonly Serialization.VkeyWitness[] =>
  tx.witnessSet().vkeys()?.values() ?? [];

/**
 * Builds the `signTx` reply from the request (`originalTxCbor`) and the
 * transaction the signer returned (`signedTxCbor`).
 *
 * - Keeps the vkey witnesses of `signedTxCbor` whose (vkey, signature) pair
 *   `originalTxCbor` does not already carry.
 * - None kept → the empty map `a0`.
 * - Otherwise a map with key 0 only, its set tagged 258 iff the request's body
 *   uses tagged sets, so the dApp's merged transaction stays in one encoding.
 *
 * Written with `CborWriter` rather than `TransactionWitnessSet.toCbor()` so
 * the bytes do not depend on the process-wide `setInConwayEra` flag.
 */
export const buildCip30SignTxWitnessSet = (
  originalTxCbor: string,
  signedTxCbor: string,
): string => {
  const originalTx = Serialization.Transaction.fromCbor(
    Serialization.TxCBOR(originalTxCbor),
  );
  const signedTx = Serialization.Transaction.fromCbor(
    Serialization.TxCBOR(signedTxCbor),
  );

  const alreadyPresent = new Set(
    vkeyWitnessesOf(originalTx).map(
      witness => `${witness.vkey()}:${witness.signature()}`,
    ),
  );
  const own = vkeyWitnessesOf(signedTx).filter(
    witness => !alreadyPresent.has(`${witness.vkey()}:${witness.signature()}`),
  );

  return encodeVkeyWitnesses(own, originalTx.body().hasTaggedSets());
};

/** Encode only contributed signatures. An omitted tag policy preserves the
 * shell SDK's encoding; mobile binds its encoding to the request's body. */
export const encodeCip30Signatures = (
  signatures: Cardano.Signatures,
  tagged?: boolean,
): string => {
  if (tagged === undefined) {
    return Serialization.TransactionWitnessSet.fromCore({
      signatures,
    }).toCbor();
  }
  return encodeVkeyWitnesses(
    [...signatures].map(pair => Serialization.VkeyWitness.fromCore(pair)),
    tagged,
  );
};

const encodeVkeyWitnesses = (
  witnesses: readonly Serialization.VkeyWitness[],
  isTagged: boolean,
): string => {
  const writer = new Serialization.CborWriter();
  if (witnesses.length === 0) {
    writer.writeStartMap(0);
    return writer.encodeAsHex();
  }
  writer.writeStartMap(1);
  writer.writeInt(VKEY_WITNESSES_KEY);
  if (isTagged) {
    writer.writeTag(Serialization.CborTag.Set);
  }
  writer.writeStartArray(witnesses.length);
  for (const witness of witnesses) {
    writer.writeEncodedValue(Buffer.from(witness.toCbor(), 'hex'));
  }
  return writer.encodeAsHex();
};
