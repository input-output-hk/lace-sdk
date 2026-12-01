import {
  cborNetworkBindingRefusal,
  cborStatedNetworkLabel,
} from '@lace-lib/core/dapp-connector/network-binding';
import { describe, expect, it } from 'vitest';

import { networkBindingCases } from './support/network-binding-cases';

describe('shared transaction network verdicts', () => {
  it.each(networkBindingCases)(
    '$name',
    ({ txCbor, walletNetworkId, refusal, statedNetwork }) => {
      expect(cborNetworkBindingRefusal(txCbor, walletNetworkId)).toBe(refusal);
      expect(cborStatedNetworkLabel(txCbor, walletNetworkId)).toBe(
        statedNetwork,
      );
    },
  );
});
