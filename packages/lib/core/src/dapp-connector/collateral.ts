import { HexBlob, Serialization } from '@lace-lib/vendor';

import { TxIn } from '../value-objects/tx-in.vo';

import type { Cardano } from '@lace-lib/vendor';

export { TxIn };

const DEFAULT_REQUEST = 5_000_000n;
const MAX_COLLATERAL_AMOUNT = 30_000_000n;

export const isReservableCollateralAmount = (coins: bigint): boolean =>
  coins >= DEFAULT_REQUEST && coins <= MAX_COLLATERAL_AMOUNT;

export type CollateralReservation = { utxo: TxIn | null };

export const isCollateralReservation = (
  value: unknown,
): value is CollateralReservation =>
  typeof value === 'object' &&
  value !== null &&
  'utxo' in value &&
  (value.utxo === null || TxIn.is(value.utxo));

const MAX_REQUEST = 10_000_000n;

/**
 * Prefer reserved pure ADA, then try the available pool without reserving it.
 * The fallback cap applies to the total returned, not to a user-selected reserve.
 * Callers supply only outputs that are currently eligible on their network.
 */
export const selectCollateral = <T>(
  {
    reservedUtxos,
    availableUtxos,
    amount,
  }: {
    reservedUtxos: readonly T[];
    availableUtxos: readonly T[];
    /** CIP-30 CBOR Coin; an omitted amount requests 5 ADA. */
    amount?: unknown;
  },
  valueOf: (utxo: T) => Cardano.Value,
): T[] | { code: -1 | -2; info: string } => {
  let required = DEFAULT_REQUEST;
  if (amount !== undefined) {
    const invalid = {
      code: -1 as const,
      info: 'Collateral amount must be a CBOR coin',
    };
    if (typeof amount !== 'string') return invalid;
    try {
      const reader = new Serialization.CborReader(HexBlob(amount));
      required = reader.readUInt();
      if (reader.getBytesRemaining() !== 0) return invalid;
    } catch {
      return invalid;
    }
  }
  if (required > MAX_REQUEST)
    return { code: -1, info: 'Collateral request exceeds 10 ADA' };
  const covering = (utxos: readonly T[], cap?: bigint): T[] | null => {
    const selected: T[] = [];
    let total = 0n;
    for (const utxo of utxos) {
      const { coins, assets } = valueOf(utxo);
      if (assets?.size || (cap !== undefined && coins > cap)) continue;
      // A later output can fit alone even if adding it to the prefix exceeds the cap.
      if (cap !== undefined && total + coins > cap) return [utxo];
      selected.push(utxo);
      total += coins;
      if (total >= required) return selected;
    }
    return null;
  };
  return (
    covering(reservedUtxos) ??
    covering(availableUtxos, MAX_COLLATERAL_AMOUNT) ?? {
      code: -2,
      info: 'Insufficient eligible pure-ADA collateral',
    }
  );
};
