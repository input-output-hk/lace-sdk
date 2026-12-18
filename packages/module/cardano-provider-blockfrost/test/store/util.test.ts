import {
  CARDANO_TOKEN_METADATA_SCHEMA_VERSION,
  CardanoRewardAccount,
  CardanoPaymentAddress,
  toContractAddress,
} from '@lace-contract/cardano-context';
import { Asset, Cardano } from '@lace-lib/cardano-core';
import { AddressType, KeyRole } from '@lace-lib/cardano-key-management';
import { toContractTokenMetadata } from '@lace-lib/cardano-provider-core';
import { describe, expect, it } from 'vitest';

import type { AnyBlockchainAddress } from '@lace-contract/addresses';
import type {
  CardanoAddressData,
  CardanoTokenMetadata,
} from '@lace-contract/cardano-context';
import type { TokenMetadata } from '@lace-contract/tokens';

describe('blockfrost provider sideEffectDependencies utils', () => {
  describe('toContractAddress', () => {
    const rewardAccount = CardanoRewardAccount(
      'stake_test1uqrw9tjymlm8wrwq7jk68n6v7fs9qz8z0tkdkve26dylmfc2ux2hj',
    );
    const address = CardanoPaymentAddress(
      'addr_test1qzrljm7nskakjydxlr450ktsj08zuw6aktvgfkmmyw9semrkrezryq3ydtmkg0e7e2jvzg443h0ffzfwd09wpcxy2fuql9tk0g',
    );

    it('maps GroupedAddress into AnyBlockchainAddress<CardanoAddressData>', () => {
      expect(
        toContractAddress(
          {
            accountIndex: 1,
            address: address as unknown as Cardano.PaymentAddress,
            index: 1,
            networkId: Cardano.NetworkId.Testnet,
            rewardAccount: rewardAccount as unknown as Cardano.RewardAccount,
            type: AddressType.External,
            stakeKeyDerivationPath: { index: 1, role: KeyRole.Stake },
          },
          Cardano.NetworkMagics.Preprod,
        ),
      ).toEqual<AnyBlockchainAddress<CardanoAddressData>>({
        address,
        name: '0/1',
        data: {
          accountIndex: 1,
          index: 1,
          networkId: Cardano.NetworkId.Testnet,
          networkMagic: Cardano.NetworkMagics.Preprod,
          rewardAccount,
          type: AddressType.External,
          stakeKeyDerivationPath: { index: 1, role: KeyRole.Stake },
        },
      });
    });
  });

  describe('toContractTokenMetadata', () => {
    const mediaType = Asset.MediaType('image/png');
    const file: Asset.NftMetadataFile = {
      src: Asset.Uri('https://img.com/other-img.png'),
      mediaType,
      name: 'Puppy',
      otherProperties: new Map<string, Cardano.Metadatum>([
        ['good-boy', 'yes'],
        [
          'traits',
          new Map<string, Cardano.Metadatum>([
            ['rarity', 'legendary'],
            ['levels', [1n, 2n]],
          ]),
        ],
      ]),
    };
    const assetInfo = {
      assetId: Cardano.AssetId(
        '50fdcdbfa3154db86a87e4b5697ae30d272e0bbcfa8122efd3e301cb6d616361726f6e2d63616b65',
      ),
      fingerprint: Cardano.AssetFingerprint(
        'asset1f0azzptnr8dghzjh7egqvdjmt33e3lz5uy59th',
      ),
      name: Cardano.AssetName('6d616361726f6e2d63616b65'),
      policyId: Cardano.PolicyId(
        '50fdcdbfa3154db86a87e4b5697ae30d272e0bbcfa8122efd3e301cb',
      ),
      nftMetadata: {
        name: 'Dog',
        image: Asset.Uri('https://img.com/img.png'),
        version: '1',
        description: 'Good boy',
        files: [file],
        mediaType: Asset.ImageMediaType(mediaType),
        otherProperties: new Map([['hungry', 'yes']]),
      },
      quantity: 1n,
      supply: 1n,
      metadataSources: ['on-chain' as const],
    };

    it.each([
      undefined,
      [],
      ['on-chain'],
      ['token-registry'],
      ['on-chain', 'token-registry'],
    ] as Array<CardanoTokenMetadata['metadataSources']>)(
      'preserves explicit provenance %j independently of presentation metadata',
      metadataSources => {
        const result = toContractTokenMetadata({
          ...assetInfo,
          metadataSources,
          tokenMetadata: {
            assetId: assetInfo.assetId,
            name: 'Registry name',
            ticker: 'SAME',
            decimals: 6,
          },
        });
        expect(result.blockchainSpecific.metadataSources).toEqual(
          metadataSources,
        );
        expect(result.blockchainSpecific).not.toHaveProperty('verified');
      },
    );

    it('keeps the first value of a repeated byte string key in nested metadata', () => {
      const traits = new Map<Cardano.Metadatum, Cardano.Metadatum>([
        [new Uint8Array([0x61]), 'first'],
        [new Uint8Array([0x61]), 'second'],
        [new Uint8Array([0x62]), 'other'],
      ]);
      const result = toContractTokenMetadata({
        ...assetInfo,
        nftMetadata: {
          ...assetInfo.nftMetadata,
          otherProperties: new Map([['traits', traits]]),
        },
      });
      expect(result.additionalProperties).toMatchObject({
        traits: { a: 'first', b: 'other' },
      });
    });

    const serializeTraits = (
      entries: Array<[Cardano.Metadatum, Cardano.Metadatum]>,
    ) =>
      toContractTokenMetadata({
        ...assetInfo,
        nftMetadata: {
          ...assetInfo.nftMetadata,
          otherProperties: new Map([['traits', new Map(entries)]]),
        },
      }).additionalProperties?.traits as Record<string, unknown>;

    it('keeps the last value of different keys with the same display name', () => {
      expect(
        serializeTraits([
          [1n, 'integer'],
          ['1', 'text'],
        ]),
      ).toEqual({ '1': 'text' });
    });

    it('keeps a "__proto__" key of nested metadata as an ordinary property', () => {
      const traits = serializeTraits([
        ['__proto__', new Map([['color', 'red']])],
      ]);
      expect(traits.color).toBeUndefined();
      expect(JSON.stringify(traits)).toBe('{"__proto__":{"color":"red"}}');
    });

    it('maps AssetInfo into TokenMetadata<CardanoTokenMetadata>', () => {
      expect(toContractTokenMetadata(assetInfo)).toEqual<
        TokenMetadata<CardanoTokenMetadata>
      >({
        blockchainSpecific: {
          metadataSources: ['on-chain'],
          metadataSchemaVersion: CARDANO_TOKEN_METADATA_SCHEMA_VERSION,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          updatedAt: expect.any(Number),
          policyId: assetInfo.policyId.toString(),
          files: [
            {
              mediaType: file.mediaType,
              src: file.src,
              additionalProperties: {
                'good-boy': 'yes',
                traits: {
                  rarity: 'legendary',
                  levels: ['1', '2'],
                },
              },
              name: file.name,
            },
          ],
        },
        decimals: 0,
        additionalProperties: {
          description: assetInfo.nftMetadata.description,
          hungry: 'yes',
        },
        image: assetInfo.nftMetadata.image,
        isNft: true,
        name: assetInfo.nftMetadata.name,
        ticker: undefined,
      });
    });

    it('decodes UTF-8 byte-string metadata values', () => {
      const assetInfoWithBytes = {
        ...assetInfo,
        nftMetadata: {
          ...assetInfo.nftMetadata,
          otherProperties: new Map([
            ['caption', new Uint8Array(Buffer.from('hello world', 'utf8'))],
          ]),
        },
      };

      expect(toContractTokenMetadata(assetInfoWithBytes)).toEqual<
        TokenMetadata<CardanoTokenMetadata>
      >({
        blockchainSpecific: {
          metadataSources: ['on-chain'],
          metadataSchemaVersion: CARDANO_TOKEN_METADATA_SCHEMA_VERSION,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          updatedAt: expect.any(Number),
          policyId: assetInfo.policyId.toString(),
          files: [
            {
              mediaType: file.mediaType,
              src: file.src,
              additionalProperties: {
                'good-boy': 'yes',
                traits: {
                  rarity: 'legendary',
                  levels: ['1', '2'],
                },
              },
              name: file.name,
            },
          ],
        },
        decimals: 0,
        additionalProperties: {
          description: assetInfo.nftMetadata.description,
          caption: 'hello world',
        },
        image: assetInfo.nftMetadata.image,
        isNft: true,
        name: assetInfo.nftMetadata.name,
        ticker: undefined,
      });
    });

    it('preserves a readable fallback for invalid UTF-8 byte strings', () => {
      const assetInfoWithInvalidBytes = {
        ...assetInfo,
        nftMetadata: {
          ...assetInfo.nftMetadata,
          otherProperties: new Map([
            ['caption', new Uint8Array([0xff, 0xfe, 0x00, 0x01])],
          ]),
        },
      };

      expect(toContractTokenMetadata(assetInfoWithInvalidBytes)).toEqual<
        TokenMetadata<CardanoTokenMetadata>
      >({
        blockchainSpecific: {
          metadataSources: ['on-chain'],
          metadataSchemaVersion: CARDANO_TOKEN_METADATA_SCHEMA_VERSION,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          updatedAt: expect.any(Number),
          policyId: assetInfo.policyId.toString(),
          files: [
            {
              mediaType: file.mediaType,
              src: file.src,
              additionalProperties: {
                'good-boy': 'yes',
                traits: {
                  rarity: 'legendary',
                  levels: ['1', '2'],
                },
              },
              name: file.name,
            },
          ],
        },
        decimals: 0,
        additionalProperties: {
          description: assetInfo.nftMetadata.description,
          caption: '[Invalid UTF-8: 4 bytes]',
        },
        image: assetInfo.nftMetadata.image,
        isNft: true,
        name: assetInfo.nftMetadata.name,
        ticker: undefined,
      });
    });
  });
});
