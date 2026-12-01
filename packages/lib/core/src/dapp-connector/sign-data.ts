import { Cardano, Crypto, HexBlob } from '@lace-lib/vendor';

type DataCredential =
  | { kind: 'address'; address: Cardano.Address }
  | { kind: 'drep'; credential: Cardano.Credential }
  | { kind: 'invalid' };

/** Decode credentials without granting ownership. The shell uses SDK address
 * validation; mobile tries address bytes first. Both retain CIP-105/129 and
 * LW-14968's prefixed-hash interpretation when no address was decoded. */
export const classifyDataCredential = (
  signWith: string,
  addressEncoding: 'bytes-first' | 'sdk-address',
): DataCredential => {
  if (addressEncoding === 'bytes-first') {
    try {
      const address = Cardano.Address.fromBytes(HexBlob(signWith));
      if (address) return { kind: 'address', address };
    } catch {}
  }
  try {
    if (
      addressEncoding === 'sdk-address' &&
      !Cardano.isRewardAccount(signWith)
    ) {
      Cardano.PaymentAddress(signWith);
    }
    const address = Cardano.Address.fromString(signWith);
    if (address) return { kind: 'address', address };
  } catch {}
  try {
    return {
      kind: 'drep',
      credential: Cardano.DRepID.toCredential(Cardano.DRepID(signWith)),
    };
  } catch {}
  if (/^[\da-f]+$/i.test(signWith) && [56, 58].includes(signWith.length)) {
    const isPrefixed = signWith.length === 58;
    return {
      kind: 'drep',
      credential: {
        hash: Crypto.Hash28ByteBase16(
          isPrefixed ? signWith.slice(2) : signWith,
        ),
        type:
          isPrefixed && signWith.slice(0, 2).toLowerCase() === '23'
            ? Cardano.CredentialType.ScriptHash
            : Cardano.CredentialType.KeyHash,
      },
    };
  }
  return { kind: 'invalid' };
};
