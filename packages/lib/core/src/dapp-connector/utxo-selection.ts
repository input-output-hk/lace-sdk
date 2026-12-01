import type { Cardano } from '@lace-lib/vendor';

/** Return the shortest prefix covering both coins and every requested asset. */
export const selectCovering = <T>(
  utxos: readonly T[],
  required: Cardano.Value,
  valueOf: (utxo: T) => Cardano.Value,
): T[] | null => {
  let coins = 0n;
  const assets = new Map<Cardano.AssetId, bigint>();
  const requested = [...(required.assets ?? [])];
  for (const [index, utxo] of utxos.entries()) {
    const value = valueOf(utxo);
    coins += value.coins;
    for (const [id, quantity] of value.assets ?? [])
      assets.set(id, (assets.get(id) ?? 0n) + quantity);
    if (
      coins >= required.coins &&
      requested.every(([id, quantity]) => (assets.get(id) ?? 0n) >= quantity)
    )
      return utxos.slice(0, index + 1);
  }
  return null;
};
