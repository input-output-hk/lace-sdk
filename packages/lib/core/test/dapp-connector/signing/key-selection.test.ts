import { Cardano, AddressType, Crypto, Serialization } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

import {
  bodyAndScriptWitnessPaths,
  getScriptOnlyKeyPaths,
} from '../../../src/dapp-connector/signing';

import type { GroupedAddress } from '@lace-lib/vendor';

const payment = Crypto.Ed25519KeyHashHex('ab'.repeat(28));
const stake = Crypto.Ed25519KeyHashHex('cd'.repeat(28));
const key = (hash: string): Cardano.Credential => ({
  hash: Crypto.Hash28ByteBase16(hash),
  type: Cardano.CredentialType.KeyHash,
});
const address = Cardano.BaseAddress.fromCredentials(0, key(payment), key(stake))
  .toAddress()
  .toBech32() as Cardano.PaymentAddress;
const knownAddresses: GroupedAddress[] = [
  {
    address,
    accountIndex: 0,
    index: 4,
    networkId: 0,
    type: AddressType.Internal,
    rewardAccount: Cardano.RewardAddress.fromCredentials(0, key(stake))
      .toAddress()
      .toBech32() as Cardano.RewardAccount,
    stakeKeyDerivationPath: { role: 2, index: 3 },
  },
];
const requireSignature = (
  keyHash: Crypto.Ed25519KeyHashHex,
): Cardano.NativeScript => ({
  __type: Cardano.ScriptType.Native,
  kind: Cardano.NativeScriptKind.RequireSignature,
  keyHash,
});
const body = { inputs: [], outputs: [], fee: 0n } as unknown as Cardano.TxBody;
const inputs = {
  txBody: body,
  knownAddresses,
  txInKeyPathMap: {},
  scripts: undefined,
};

describe('shared signing candidates', () => {
  it('finds payment and nonzero stake paths in every any-of branch', () => {
    const scripts: Cardano.Script[] = [
      {
        __type: Cardano.ScriptType.Native,
        kind: Cardano.NativeScriptKind.RequireAnyOf,
        scripts: [requireSignature(payment), requireSignature(stake)],
      },
    ];
    const txBody = {
      ...body,
      mint: new Map([
        [
          Cardano.AssetId(
            `${Serialization.Script.fromCore(scripts[0]).hash()}00`,
          ),
          1n,
        ],
      ]),
    };
    expect(bodyAndScriptWitnessPaths({ ...inputs, txBody, scripts })).toEqual(
      expect.arrayContaining([
        { role: 1, index: 4 },
        { role: 2, index: 3 },
      ]),
    );
    expect(getScriptOnlyKeyPaths({ ...inputs, txBody, scripts })).toHaveLength(
      2,
    );
  });

  it('does not call a body-required key script-only', () => {
    const txBody = { ...body, requiredExtraSignatures: [payment] };
    expect(
      getScriptOnlyKeyPaths({
        ...inputs,
        txBody,
        scripts: [requireSignature(payment)],
      }),
    ).toEqual([]);
    expect(
      bodyAndScriptWitnessPaths({ ...inputs, txBody, scripts: undefined }),
    ).toEqual([{ role: 1, index: 4 }]);
  });

  it('uses spent-output addresses to select a carried input script', () => {
    const script = requireSignature(payment);
    const hash = Serialization.Script.fromCore(script).hash();
    const input = { txId: Cardano.TransactionId('11'.repeat(32)), index: 0 };
    const scriptAddress = Cardano.EnterpriseAddress.fromCredentials(0, {
      type: Cardano.CredentialType.ScriptHash,
      hash,
    })
      .toAddress()
      .toBech32() as Cardano.PaymentAddress;
    const options = {
      ...inputs,
      txBody: { ...body, inputs: [input] },
      scripts: [script],
      spentOutputAddresses: { [`${input.txId}_0`]: scriptAddress },
    };
    expect(bodyAndScriptWitnessPaths(options)).toEqual([{ role: 1, index: 4 }]);
  });

  it('adds no key for absent scripts or foreign keys', () => {
    expect(getScriptOnlyKeyPaths(inputs)).toEqual([]);
    expect(
      bodyAndScriptWitnessPaths({
        ...inputs,
        scripts: [requireSignature(Crypto.Ed25519KeyHashHex('ff'.repeat(28)))],
      }),
    ).toEqual([]);
  });
});
