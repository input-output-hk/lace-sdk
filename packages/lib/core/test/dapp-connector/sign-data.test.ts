import { Cardano, Crypto } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

import { classifyDataCredential } from '../../src/dapp-connector/sign-data';

const keyHash = Crypto.Hash28ByteBase16('ab'.repeat(28));
const credential = { type: Cardano.CredentialType.KeyHash, hash: keyHash };
const reward = Cardano.RewardAddress.fromCredentials(0, credential).toAddress();
const enterprise = Cardano.EnterpriseAddress.fromCredentials(
  0,
  credential,
).toAddress();

describe.each(['sdk-address', 'bytes-first'] as const)(
  'data credentials (%s)',
  encoding => {
    it.each([
      keyHash,
      `22${keyHash}`,
      `99${keyHash}`,
      Cardano.DRepID.cip129FromCredential(credential),
      Cardano.DRepID.cip105FromCredential(credential),
    ])('decodes key credential %s without granting ownership', signWith => {
      expect(classifyDataCredential(signWith, encoding)).toEqual({
        kind: 'drep',
        credential,
      });
    });

    it('keeps script DReps distinct from key credentials', () => {
      expect(classifyDataCredential(`23${keyHash}`, encoding)).toEqual({
        kind: 'drep',
        credential: { ...credential, type: Cardano.CredentialType.ScriptHash },
      });
    });

    it.each([reward, enterprise])(
      'decodes bech32 addresses before DRep forms',
      address => {
        const result = classifyDataCredential(address.toBech32(), encoding);
        expect(result.kind).toBe('address');
        if (result.kind === 'address')
          expect(result.address.toBytes()).toBe(address.toBytes());
      },
    );

    it.each(['', 'not-an-address', 'ab'.repeat(27), `zz${keyHash}`])(
      'rejects malformed %s',
      value => {
        expect(classifyDataCredential(value, encoding)).toEqual({
          kind: 'invalid',
        });
      },
    );
  },
);

it('preserves the SDK reward-address recognition before DRep parsing', () => {
  expect(classifyDataCredential(reward.toBytes(), 'sdk-address').kind).toBe(
    'address',
  );
  expect(classifyDataCredential(reward.toBytes(), 'bytes-first').kind).toBe(
    'address',
  );
  expect(classifyDataCredential(enterprise.toBytes(), 'sdk-address').kind).toBe(
    'address',
  );
  expect(classifyDataCredential(enterprise.toBytes(), 'bytes-first').kind).toBe(
    'address',
  );
});
