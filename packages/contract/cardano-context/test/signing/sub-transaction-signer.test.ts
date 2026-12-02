import { AuthenticationCancelledError } from '@lace-contract/signer';
import { Cardano, Serialization } from '@lace-lib/cardano-core';
import {
  blake2b,
  Ed25519PublicKey,
  Ed25519Signature,
} from '@lace-lib/cardano-crypto';
import { HexBytes } from '@lace-lib/util';
import { firstValueFrom, from, of, switchMap } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { CardanoInMemoryTransactionSigner } from '../../src/signing/cardano-in-memory-transaction-signer';
import { createCardanoKeyAgentFromMnemonic } from '../../src/signing/cardano-key-agent';
import { withCollateralOwnershipGuard } from '../../src/signing/guarded-transaction-signer';
import {
  signCardanoSubTransactions,
  SubTransactionSigningNotSupportedError,
} from '../../src/signing/sub-transaction-signer';
import { createInputResolver } from '../../src/util';

import {
  address,
  knownAddresses,
  serializedTx,
  utxo,
  words,
} from './sign-with-words.fixtures';

import type { WithCardanoKeyAgent$ } from '../../src/signing/cardano-in-memory-transaction-signer';
import type {
  CardanoKeyAgent,
  CardanoTransactionSigner,
  CardanoTransactionSignerContext,
} from '../../src/signing/types';
import type { SignerAuth } from '@lace-contract/signer';
import type { Ed25519KeyHashHex } from '@lace-lib/cardano-crypto';
import type { HexBlob } from '@lace-lib/cardano-util';

const FOREIGN_ADDRESS = Cardano.PaymentAddress(
  'addr_test1qqt3r9kd56aq9ajynjkz8hdfw3kc0pcv3tpzug8azxls62tvvz7nw9gmznn65g4ksrrfvyzhz52knc3mqxdyya47gz2qmcjmcq',
);
const [[ownInput]] = utxo;
const foreignInput: Cardano.TxIn = {
  txId: Cardano.TransactionId('ab'.repeat(32)),
  index: 3,
};

const ownPaymentKeyHash = Cardano.Address.fromBech32(address)
  .asBase()!
  .getPaymentCredential().hash as unknown as Ed25519KeyHashHex;
const ownStakeKeyHash = Cardano.Address.fromBech32(address)
  .asBase()!
  .getStakeCredential().hash as unknown as Ed25519KeyHashHex;

const subTransactionOf = (
  body: Cardano.SubTransactionBody,
): Serialization.SubTransaction =>
  Serialization.SubTransaction.fromCore({
    body,
    witness: { signatures: new Map() },
  });

/** Spends an own input and pays a foreign address. */
const spendingSubTransaction = subTransactionOf({
  inputs: [{ txId: ownInput.txId, index: ownInput.index }],
  outputs: [{ address: FOREIGN_ADDRESS, value: { coins: 4_000_000n } }],
});
/** Spends only a foreign input and withdraws from the own reward account. */
const withdrawingSubTransaction = subTransactionOf({
  inputs: [foreignInput],
  outputs: [{ address, value: { coins: 2_000_000n } }],
  withdrawals: [
    { stakeAddress: knownAddresses[0].rewardAccount, quantity: 2_000_000n },
  ],
});
/** Touches nothing of the account. */
const foreignSubTransaction = subTransactionOf({
  inputs: [foreignInput],
  outputs: [{ address: FOREIGN_ADDRESS, value: { coins: 1_000_000n } }],
});

const serialized = (subTransaction: Serialization.SubTransaction) =>
  HexBytes(subTransaction.toCbor());

const withKeyAgent$: WithCardanoKeyAgent$ = use =>
  from(
    createCardanoKeyAgentFromMnemonic({
      accountIndex: 0,
      chainId: Cardano.ChainIds.Preprod,
      mnemonicWords: words,
    }),
  ).pipe(switchMap(use));

const createAuth = (isConfirmed = true): SignerAuth => ({
  authenticate: vi.fn().mockReturnValue(of(isConfirmed)),
  accessAuthSecret: vi.fn(),
});

const createSigner = (auth: SignerAuth = createAuth()) =>
  new CardanoInMemoryTransactionSigner({
    withKeyAgent$,
    knownAddresses,
    utxo,
    auth,
  });

const signerContext = {
  knownAddresses,
  collateralInputResolver: createInputResolver(utxo),
} as unknown as CardanoTransactionSignerContext;

/** The body, witness set and auxiliary data of a subtransaction, as hex. */
const frameOf = (subTransaction: Serialization.SubTransaction): string[] => {
  const reader = new Serialization.CborReader(subTransaction.toCbor());
  reader.readStartArray();
  return [0, 1, 2].map(() =>
    Buffer.from(reader.readEncodedValue()).toString('hex'),
  );
};

/**
 * The two-entry body map of a subtransaction under another map header, the
 * rest of the subtransaction unchanged.
 */
const withBodyMapHeader = (
  subTransaction: Serialization.SubTransaction,
  header: string,
  terminator = '',
) => {
  const [body, witnessSet, auxiliaryData] = frameOf(subTransaction);
  expect(body.startsWith('a2')).toBe(true);
  const reencodedBody = `${header}${body.slice(2)}${terminator}`;
  return {
    body: reencodedBody as HexBlob,
    serialized: HexBytes(`83${reencodedBody}${witnessSet}${auxiliaryData}`),
  };
};

const bodyHashOf = (subTransaction: Serialization.SubTransaction): HexBlob =>
  blake2b.hash<HexBlob>(subTransaction.body().toCbor(), 32);

/** The key hashes of the signatures, each verified against the body hash. */
const verifiedSignerKeyHashes = (
  subTransaction: Serialization.SubTransaction,
  signatures: Cardano.Signatures,
): string[] =>
  [...signatures].map(([publicKeyHex, signatureHex]) => {
    const publicKey = Ed25519PublicKey.fromHex(publicKeyHex);
    expect(
      publicKey.verify(
        Ed25519Signature.fromHex(signatureHex),
        bodyHashOf(subTransaction),
      ),
    ).toBe(true);
    return publicKey.hash().hex();
  });

describe('signCardanoSubTransactions', () => {
  describe('with an in-memory wallet signer', () => {
    it('witnesses a subtransaction with a signature that verifies against its body hash', async () => {
      const witnesses = await firstValueFrom(
        signCardanoSubTransactions(createSigner(), {
          serializedSubTransactions: [serialized(spendingSubTransaction)],
        }),
      );

      const subTransactionId = spendingSubTransaction.getId();
      expect(subTransactionId).toBe(bodyHashOf(spendingSubTransaction));
      expect([...witnesses.keys()]).toEqual([subTransactionId]);
      expect(
        verifiedSignerKeyHashes(
          spendingSubTransaction,
          witnesses.get(subTransactionId)!,
        ),
      ).toEqual([ownPaymentKeyHash]);
    });

    it('signs with the stake key a withdrawal from the own reward account needs', async () => {
      const witnesses = await firstValueFrom(
        signCardanoSubTransactions(createSigner(), {
          serializedSubTransactions: [serialized(withdrawingSubTransaction)],
        }),
      );

      expect(
        verifiedSignerKeyHashes(
          withdrawingSubTransaction,
          witnesses.get(withdrawingSubTransaction.getId())!,
        ),
      ).toEqual([ownStakeKeyHash]);
    });

    it('returns the witnesses of every subtransaction by id under one authentication', async () => {
      const auth = createAuth();

      const witnesses = await firstValueFrom(
        signCardanoSubTransactions(createSigner(auth), {
          serializedSubTransactions: [
            serialized(spendingSubTransaction),
            serialized(foreignSubTransaction),
            serialized(withdrawingSubTransaction),
          ],
        }),
      );

      expect(auth.authenticate).toHaveBeenCalledTimes(1);
      expect([...witnesses.keys()]).toEqual([
        spendingSubTransaction.getId(),
        foreignSubTransaction.getId(),
        withdrawingSubTransaction.getId(),
      ]);
      expect(witnesses.get(spendingSubTransaction.getId())!.size).toBe(1);
      expect(witnesses.get(withdrawingSubTransaction.getId())!.size).toBe(1);
    });

    it('returns no witnesses for a subtransaction the account has nothing to sign for', async () => {
      const witnesses = await firstValueFrom(
        signCardanoSubTransactions(createSigner(), {
          serializedSubTransactions: [serialized(foreignSubTransaction)],
        }),
      );

      expect(witnesses.get(foreignSubTransaction.getId())).toEqual(new Map());
    });

    it('signs through the collateral ownership guard the signer factories apply', async () => {
      const guarded = withCollateralOwnershipGuard(
        createSigner(),
        signerContext,
      );

      const witnesses = await firstValueFrom(
        signCardanoSubTransactions(guarded, {
          serializedSubTransactions: [serialized(spendingSubTransaction)],
        }),
      );

      expect(witnesses.get(spendingSubTransaction.getId())!.size).toBe(1);
    });

    it('fails with AuthenticationCancelledError when the user does not confirm', async () => {
      await expect(
        firstValueFrom(
          signCardanoSubTransactions(createSigner(createAuth(false)), {
            serializedSubTransactions: [serialized(spendingSubTransaction)],
          }),
        ),
      ).rejects.toThrow(AuthenticationCancelledError);
    });

    it.each([
      ['a non-minimal map header', 'b802', ''],
      ['an indefinite-length map', 'bf', 'ff'],
    ])(
      'signs the hash of the body bytes as given when the body has %s',
      async (_, header, terminator) => {
        const { body, serialized: nonCanonical } = withBodyMapHeader(
          spendingSubTransaction,
          header,
          terminator,
        );
        const bodyHash = blake2b.hash<HexBlob>(body, 32);
        expect(bodyHash).not.toBe(spendingSubTransaction.getId());

        const witnesses = await firstValueFrom(
          signCardanoSubTransactions(createSigner(), {
            serializedSubTransactions: [nonCanonical],
          }),
        );

        expect([...witnesses.keys()]).toEqual([bodyHash]);
        const [[publicKeyHex, signatureHex]] = [
          ...witnesses.get(Cardano.TransactionId(bodyHash))!,
        ];
        const publicKey = Ed25519PublicKey.fromHex(publicKeyHex);
        expect(
          publicKey.verify(Ed25519Signature.fromHex(signatureHex), bodyHash),
        ).toBe(true);
        expect(publicKey.hash().hex()).toBe(ownPaymentKeyHash);
      },
    );

    describe('for a request with an entry that is not a subtransaction', () => {
      const [body, witnessSet, auxiliaryData] = frameOf(spendingSubTransaction);
      /** A subtransaction frame whose body also carries a fee. */
      const withFee = HexBytes(
        `83a3${body.slice(2)}021a000297d0${witnessSet}${auxiliaryData}`,
      );

      it.each([
        ['an ordinary transaction', serializedTx],
        ['a three-element frame whose body carries a fee', withFee],
        ['bytes that do not decode', HexBytes('deadbeef')],
      ])(
        'refuses %s without asking the user or reaching the key',
        async (_, malformed) => {
          const auth = createAuth();
          const withMockedKeyAgent$ = vi.fn();
          const signer = new CardanoInMemoryTransactionSigner({
            withKeyAgent$: withMockedKeyAgent$ as WithCardanoKeyAgent$,
            knownAddresses,
            utxo,
            auth,
          });

          await expect(
            firstValueFrom(
              signCardanoSubTransactions(signer, {
                serializedSubTransactions: [
                  serialized(spendingSubTransaction),
                  malformed,
                ],
              }),
            ),
          ).rejects.toThrow();
          expect(auth.authenticate).not.toHaveBeenCalled();
          expect(withMockedKeyAgent$).not.toHaveBeenCalled();
        },
      );

      it('decodes the frame with a fee once the fee is taken out', () => {
        expect(
          Serialization.SubTransaction.fromCbor(
            `83a2${body.slice(2)}${witnessSet}${auxiliaryData}` as HexBlob,
          ).getId(),
        ).toBe(spendingSubTransaction.getId());
      });
    });

    it('fails with the typed refusal when the key agent cannot sign subtransactions', async () => {
      const keyAgent: CardanoKeyAgent = {
        signTransaction: vi.fn(),
        signBlob: vi.fn(),
      };
      const signer = new CardanoInMemoryTransactionSigner({
        withKeyAgent$: use => use(keyAgent),
        knownAddresses,
        utxo,
        auth: createAuth(),
      });

      await expect(
        firstValueFrom(
          signCardanoSubTransactions(signer, {
            serializedSubTransactions: [serialized(spendingSubTransaction)],
          }),
        ),
      ).rejects.toThrow(SubTransactionSigningNotSupportedError);
    });
  });

  describe('with a hardware wallet signer', () => {
    const createHardwareSigner = () => {
      const sign = vi.fn();
      const signer: CardanoTransactionSigner = { sign };
      return { sign, signer };
    };

    it('refuses with SubTransactionSigningNotSupportedError and never reaches the device', async () => {
      const { sign, signer } = createHardwareSigner();

      const error: unknown = await firstValueFrom(
        signCardanoSubTransactions(signer, {
          serializedSubTransactions: [serialized(spendingSubTransaction)],
        }),
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SubTransactionSigningNotSupportedError);
      expect((error as Error).name).toBe(
        'SubTransactionSigningNotSupportedError',
      );
      expect(sign).not.toHaveBeenCalled();
    });

    it('still refuses behind the collateral ownership guard', async () => {
      const { signer } = createHardwareSigner();

      await expect(
        firstValueFrom(
          signCardanoSubTransactions(
            withCollateralOwnershipGuard(signer, signerContext),
            { serializedSubTransactions: [serialized(spendingSubTransaction)] },
          ),
        ),
      ).rejects.toThrow(SubTransactionSigningNotSupportedError);
    });
  });
});
