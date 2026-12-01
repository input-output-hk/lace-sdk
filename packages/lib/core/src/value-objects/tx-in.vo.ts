import type { Cardano } from '@lace-lib/vendor';

export type TxIn = Cardano.TxIn;

export const TxIn = {
  same: (left: unknown, right: TxIn): boolean =>
    TxIn.is(left) && left.txId === right.txId && left.index === right.index,
  is: (value: unknown): value is TxIn =>
    typeof value === 'object' &&
    value !== null &&
    'txId' in value &&
    typeof value.txId === 'string' &&
    /^[0-9a-f]{64}$/.test(value.txId) &&
    'index' in value &&
    typeof value.index === 'number' &&
    Number.isSafeInteger(value.index) &&
    value.index >= 0,
};
