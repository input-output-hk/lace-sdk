import { ActivityType } from '@lace-contract/activities';
import { AccountId } from '@lace-contract/wallet-repo';
import { Cardano, Serialization } from '@lace-lib/cardano-core';
import * as Crypto from '@lace-lib/cardano-crypto';
import {
  ACCOUNT_VALIDATOR_HASH,
  custodyGrantAssetId,
} from '@lace-lib/cardano-custody';
import { HexBlob } from '@lace-lib/cardano-util';
import { Timestamp } from '@lace-lib/util';
import { firstValueFrom, of, throwError } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { inputOutputTransformer } from '../../../src/store/helpers/input-output-transform';
import {
  cardanoMetadatumToObject,
  transactionMetadataTransformer,
  type MapActivityToActivityDetailsParams,
  mapTransactionToActivityDetails,
} from '../../../src/store/helpers/map-transaction-to-activity-details';
import {
  createTransactionInspector,
  fetchAssetsMetadata,
} from '../../../src/store/helpers/transaction-inspectors';
import { CardanoRewardAccount } from '../../../src/types';
import {
  custodyAddress,
  custodyRewardAccount,
  custodyStakeScriptHash as stakeScriptHash,
  custodyStateNftId,
} from '../../custody-mocks';

import type { BuildCardanoTransactionParams } from '../../../src/store/helpers/map-transaction-to-activity-details';
import type {
  CardanoTokenMetadata,
  ExtendedTxDetails,
  RequiredProtocolParameters,
  TxOutputInput,
} from '../../../src/types';
import type { Activity } from '@lace-contract/activities';
import type { TokenMetadata } from '@lace-contract/tokens';
import type {
  AssetInfoWithAmount,
  MetadataInspection,
  TransactionSummaryInspection,
} from '@lace-lib/cardano-core';

vi.mock(import('../../../src/store/helpers/transaction-inspectors'));
vi.mock(import('../../../src/store/helpers/input-output-transform'));

describe('cardanoMetadatumToObject', () => {
  it('should return string as-is', () => {
    const result = cardanoMetadatumToObject('test string');
    expect(result).toBe('test string');
  });

  it('should convert bigint to string', () => {
    const result = cardanoMetadatumToObject(123456789n);
    expect(result).toBe('123456789');
  });

  it('should convert Map to array of objects', () => {
    const map = new Map<string, Cardano.Metadatum>([
      ['key1', 'value1'],
      ['key2', 42n],
    ]);
    const result = cardanoMetadatumToObject(map);
    expect(result).toEqual([{ key1: 'value1' }, { key2: '42' }]);
  });

  it('should convert array recursively', () => {
    const array = ['string', 123n, new Map([['nested', 'value']])];
    const result = cardanoMetadatumToObject(array);
    expect(result).toEqual(['string', '123', [{ nested: 'value' }]]);
  });

  it('should convert Buffer to decoded string', () => {
    const buffer = Buffer.from('hello world', 'utf8');
    const result = cardanoMetadatumToObject(buffer);
    expect(result).toBe('hello world');
  });

  it('should handle invalid UTF-8 byte sequences gracefully', () => {
    // Create a buffer with invalid UTF-8 sequence (0xFF 0xFE is not valid UTF-8)
    const invalidUtf8Buffer = Buffer.from([0xff, 0xfe, 0x00, 0x01]);
    const result = cardanoMetadatumToObject(invalidUtf8Buffer);
    expect(result).toBe('[Invalid UTF-8: 4 bytes]');
  });

  it('should handle empty buffer with invalid UTF-8', () => {
    const emptyBuffer = Buffer.from([]);
    const result = cardanoMetadatumToObject(emptyBuffer);
    expect(result).toBe(''); // Empty buffer should decode to empty string
  });

  it('should handle partial UTF-8 sequence', () => {
    // Create a buffer with incomplete UTF-8 sequence (0xC2 without following byte)
    const partialUtf8Buffer = Buffer.from([0xc2]);
    const result = cardanoMetadatumToObject(partialUtf8Buffer);
    expect(result).toBe('[Invalid UTF-8: 1 bytes]');
  });

  it('should handle nested Map with object keys', () => {
    const nestedMap = new Map([[new Map([['inner', 'key']]), 'value']]);
    const result = cardanoMetadatumToObject(nestedMap);
    expect(result).toEqual([{ '[Map]': 'value' }]);
  });
});

describe('transactionMetadataTransformer', () => {
  it('should transform metadata Map to array of key-value objects', () => {
    const metadata = new Map<bigint, Cardano.Metadatum>([
      [1n, 'string value'],
      [2n, 123n],
      [3n, new Map([['nested', 'value']])],
    ]);
    const result = transactionMetadataTransformer(metadata);
    expect(result).toEqual([
      { key: '1', value: 'string value' },
      { key: '2', value: '123' },
      { key: '3', value: [{ nested: 'value' }] },
    ]);
  });

  it('should handle empty metadata Map', () => {
    const metadata = new Map<bigint, Cardano.Metadatum>();
    const result = transactionMetadataTransformer(metadata);
    expect(result).toEqual([]);
  });
});

describe('mapTransactionToActivityDetails', () => {
  let mapParams: MapActivityToActivityDetailsParams;

  beforeEach(() => {
    vi.clearAllMocks();
    mapParams = {} as MapActivityToActivityDetailsParams;
  });

  it('Returns error result if fetchAssetsMetadata throws', async () => {
    mapParams = {
      rewardAccount: CardanoRewardAccount(custodyRewardAccount),
    } as MapActivityToActivityDetailsParams;
    vi.mocked(createTransactionInspector).mockReturnValue(async () =>
      Promise.resolve({
        summary: { assets: new Map() } as TransactionSummaryInspection,
        metadata: {} as MetadataInspection,
        tokenTransfer: { fromAddress: new Map(), toAddress: new Map() },
      }),
    );

    vi.mocked(fetchAssetsMetadata).mockReturnValue(
      throwError(() => new Error('test error')),
    );

    const result = await firstValueFrom(
      mapTransactionToActivityDetails(mapParams),
    );

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe('test error');
    }
  });

  describe('when mapping transaction to activity details', () => {
    let mockTxDetailsProviderResponse: BuildCardanoTransactionParams['txDetails'];
    let mockTxDetailsProviderResponseWithCertificates: BuildCardanoTransactionParams['txDetails'];
    let mockActivity: Activity;
    let mockTransformedInputOutput: TxOutputInput;
    let mockSummaryInspection: TransactionSummaryInspection;

    const mockRewardAccount = CardanoRewardAccount(
      'stake_test1uqrw9tjymlm8wrwq7jk68n6v7fs9qz8z0tkdkve26dylmfc2ux2hj',
    );
    const mockProtocolParameters = {
      poolDeposit: 500_000_000,
      stakeKeyDeposit: 2_000_000,
    } as RequiredProtocolParameters;

    /**
     * The net change is recomputed from the body, so a summary reporting a gain
     * needs an own output that accounts for it.
     */
    const withOwnOutput = (address: Cardano.PaymentAddress, coins: bigint) =>
      ({
        ...mockTxDetailsProviderResponse,
        body: {
          ...mockTxDetailsProviderResponse.body,
          outputs: [{ address, value: { coins } }] as Cardano.TxOut[],
        },
      } as ExtendedTxDetails);

    beforeEach(() => {
      // Tx details fetched by the provider that will be mapped directly to the result
      mockTxDetailsProviderResponse = {
        id: Cardano.TransactionId('1'.repeat(64)),
        inputSource: Cardano.InputSource.inputs,
        auxiliaryData: {
          blob: new Map<bigint, Cardano.Metadatum>([
            [1n, 'string value'],
            [2n, 123n],
            [3n, new Map([['nested', 'value']])],
          ]),
        },
        body: {
          inputs: [],
          fee: 1000000n,
          outputs: ['test-output'] as unknown as Cardano.TxOut[],
          certificates: [
            'test-certificate',
          ] as unknown as Cardano.HydratedCertificate[],
          proposalProcedures: [
            'test-proposal-procedure',
          ] as unknown as Cardano.ProposalProcedure[],
          votingProcedures: [
            'test-voting-procedure',
          ] as unknown as Cardano.VotingProcedures,
        },
        witness: { signatures: new Map() },
      };

      mockTxDetailsProviderResponseWithCertificates = {
        ...mockTxDetailsProviderResponse,
        body: {
          ...mockTxDetailsProviderResponse.body,
          certificates: [
            {
              __typename: Cardano.CertificateType.StakeDeregistration,
              stakeCredential: {
                hash: Crypto.Hash28ByteBase16(
                  '55c7aee5fda2f45de0d4148d4ade76cb53fc711d56b36983c4f70b79',
                ),
                type: 0,
              },
            },
          ],
        },
      };

      mapParams = {
        ...mapParams,
        rewardAccount: mockRewardAccount,
        protocolParameters: mockProtocolParameters,
        enabledExtensionActivities: { nightDesignation: false, hydra: false },
      } as MapActivityToActivityDetailsParams;

      // Summary activity used to fetch the details
      mockActivity = {
        accountId: AccountId('account1'),
        activityId: 'test-activity-id',
        timestamp: Timestamp(1719859200000),
        tokenBalanceChanges: [],
        type: ActivityType.Send,
      };

      // Mocked return value for inputOutputTransformer
      mockTransformedInputOutput = {
        addr: 'test-address',
        amount: 1000000n,
        assetList: [],
      };

      // Mocked return value for summary inspector
      mockSummaryInspection = {
        assets: new Map<Cardano.AssetId, AssetInfoWithAmount>(),
        coins: 0n,
        fee: 1000000n,
        deposit: 1000000n,
        returnedDeposit: 2000000n,
        collateral: 0n,
        // resolvedInputs only needs a value so that the mocked inputOutputTransformer is called
        resolvedInputs: [
          'test-input',
        ] as unknown as TransactionSummaryInspection['resolvedInputs'],
        unresolved: {
          inputs: [] satisfies Cardano.TxIn[],
          value: { coins: 0n },
        },
      };

      // inputOutputTransformer is called by buildCardanoTransaction
      // mocking it so I can only check that the returned value is part of the mapped result
      vi.mocked(inputOutputTransformer).mockReturnValue(
        mockTransformedInputOutput,
      );

      vi.mocked(createTransactionInspector).mockReturnValue(async () =>
        Promise.resolve({
          summary: mockSummaryInspection,
          metadata: '',
          tokenTransfer: { fromAddress: new Map(), toAddress: new Map() },
        }),
      );

      // fetchAssetMetadata returns assetInfo for the inputs and outputs.
      // The discovered assetInfos are used by inputOutputTransformer.
      // Since the inputOutputTransformer is mocked entirely, this can be mocked to any valid value because it will be ignored
      vi.mocked(fetchAssetsMetadata).mockReturnValue(
        of(new Map<Cardano.AssetId, TokenMetadata<CardanoTokenMetadata>>()),
      );
    });

    it('returns input activity hydrated with inspector results and fetched metadata', async () => {
      mapParams = {
        ...mapParams,
        activity: mockActivity,
        txDetails: mockTxDetailsProviderResponse as ExtendedTxDetails,
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);

      if (result.isOk()) {
        // All activity properties are part of the mapped result
        const {
          accountId,
          activityId,
          timestamp,
          tokenBalanceChanges,
          type,
          fee,
        } = result.value;
        expect({
          accountId,
          activityId,
          timestamp,
          tokenBalanceChanges,
          type,
          fee,
        }).toEqual({
          ...mockActivity,
          fee: mockSummaryInspection.fee.toString(),
        });

        // Has all cardano properties
        expect(result.value.blockchainSpecific).toEqual({
          // Tx details fetched by the provider that are part of the result
          votingProcedures: mockTxDetailsProviderResponse.body.votingProcedures,
          proposalProcedures:
            mockTxDetailsProviderResponse.body.proposalProcedures,
          certificates: mockTxDetailsProviderResponse.body.certificates,
          addrOutputs: [mockTransformedInputOutput],
          // Summary inspection properties that are mapped to the result
          addrInputs: [mockTransformedInputOutput],
          deposit: mockSummaryInspection.deposit,
          returnedDeposit: mockSummaryInspection.returnedDeposit,
          collateral: mockSummaryInspection.collateral,
          metadata: [
            {
              key: '1',
              value: 'string value',
            },
            {
              key: '2',
              value: '123',
            },
            {
              key: '3',
              value: [
                {
                  nested: 'value',
                },
              ],
            },
          ],
          txSummary: undefined,
        });
      }
    });

    it('maps a non-zero treasury donation from the transaction body', async () => {
      mapParams = {
        ...mapParams,
        activity: mockActivity,
        txDetails: {
          ...mockTxDetailsProviderResponse,
          body: {
            ...mockTxDetailsProviderResponse.body,
            donation: 5000000n,
          },
        } as ExtendedTxDetails,
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.blockchainSpecific?.donation).toBe(5000000n);
      }
    });

    it('leaves donation undefined when the transaction body has none', async () => {
      mapParams = {
        ...mapParams,
        activity: mockActivity,
        txDetails: mockTxDetailsProviderResponse as ExtendedTxDetails,
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.blockchainSpecific?.donation).toBeUndefined();
      }
    });

    it('derives address from first foreign recipient for outgoing transaction', async () => {
      const ownAddr = Cardano.PaymentAddress(
        'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp',
      );
      const foreignAddr = Cardano.PaymentAddress(
        'addr_test1qrr7pflnkppvp49sl2hjs9v255ydycp8zxuxzfjw03vev9ns6cdlwymh7v9kr8cd8cy5vx8l7h6v9da84ml2cjd90fusnjsh8d',
      );
      const sdkValue = (coins: bigint) => ({
        coins,
        assets: new Map<Cardano.AssetId, AssetInfoWithAmount>(),
      });

      vi.mocked(createTransactionInspector).mockReturnValue(async () =>
        Promise.resolve({
          summary: { ...mockSummaryInspection, coins: -1_000_000n },
          metadata: '',
          tokenTransfer: {
            fromAddress: new Map([[ownAddr, sdkValue(-5_000_000n)]]),
            toAddress: new Map([
              [foreignAddr, sdkValue(3_000_000n)],
              [ownAddr, sdkValue(1_000_000n)],
            ]),
          },
        }),
      );

      mapParams = {
        ...mapParams,
        activity: mockActivity,
        txDetails: mockTxDetailsProviderResponse as ExtendedTxDetails,
        accountAddresses: [ownAddr],
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.address).toBe(foreignAddr);
      }
    });

    it('derives address from first foreign sender for incoming transaction', async () => {
      const ownAddr = Cardano.PaymentAddress(
        'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp',
      );
      const foreignAddr = Cardano.PaymentAddress(
        'addr_test1qrr7pflnkppvp49sl2hjs9v255ydycp8zxuxzfjw03vev9ns6cdlwymh7v9kr8cd8cy5vx8l7h6v9da84ml2cjd90fusnjsh8d',
      );
      const sdkValue = (coins: bigint) => ({
        coins,
        assets: new Map<Cardano.AssetId, AssetInfoWithAmount>(),
      });

      vi.mocked(createTransactionInspector).mockReturnValue(async () =>
        Promise.resolve({
          summary: { ...mockSummaryInspection, coins: 5_000_000n },
          metadata: '',
          tokenTransfer: {
            fromAddress: new Map([[foreignAddr, sdkValue(-10_000_000n)]]),
            toAddress: new Map([[ownAddr, sdkValue(5_000_000n)]]),
          },
        }),
      );

      mapParams = {
        ...mapParams,
        activity: mockActivity,
        txDetails: withOwnOutput(ownAddr, 5_000_000n),
        accountAddresses: [ownAddr],
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.address).toBe(foreignAddr);
        expect(result.value.blockchainSpecific?.txSummary).toHaveLength(1);
        expect(result.value.blockchainSpecific?.txSummary?.[0]?.addr).toEqual([
          foreignAddr,
        ]);
        expect(result.value.blockchainSpecific?.txSummary?.[0]?.type).toBe(
          ActivityType.Receive,
        );
      }
    });

    // The per-address rows are picked by the same net change, so a wrong net
    // change puts the wrong address in them.
    it('credits the foreign recipient, not the foreign sender, once the net change is recomputed', async () => {
      const ownAddr = Cardano.PaymentAddress(
        'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp',
      );
      const foreignAddr = Cardano.PaymentAddress(
        'addr_test1qrr7pflnkppvp49sl2hjs9v255ydycp8zxuxzfjw03vev9ns6cdlwymh7v9kr8cd8cy5vx8l7h6v9da84ml2cjd90fusnjsh8d',
      );
      const sdkValue = (coins: bigint) => ({
        coins,
        assets: new Map<Cardano.AssetId, AssetInfoWithAmount>(),
      });
      const ownInput = {
        txId: Cardano.TransactionId(
          '4444444444444444444444444444444444444444444444444444444444444444',
        ),
        index: 0,
        address: ownAddr,
      };

      vi.mocked(createTransactionInspector).mockReturnValue(async () =>
        Promise.resolve({
          summary: {
            ...mockSummaryInspection,
            coins: 399_000_000n,
            resolvedInputs: [],
            returnedDeposit: 0n,
            unresolved: {
              inputs: [{ txId: ownInput.txId, index: ownInput.index }],
              value: { coins: 500_000_000n } as Cardano.Value,
            },
          },
          metadata: '',
          tokenTransfer: {
            fromAddress: new Map([[foreignAddr, sdkValue(-50_000_000n)]]),
            toAddress: new Map([
              [ownAddr, sdkValue(399_000_000n)],
              [foreignAddr, sdkValue(100_000_000n)],
            ]),
          },
        }),
      );

      mapParams = {
        ...mapParams,
        activity: mockActivity,
        txDetails: {
          ...mockTxDetailsProviderResponse,
          body: {
            ...mockTxDetailsProviderResponse.body,
            inputs: [ownInput],
            outputs: [
              { address: ownAddr, value: { coins: 399_000_000n } },
              { address: foreignAddr, value: { coins: 100_000_000n } },
            ] as Cardano.TxOut[],
          },
        } as ExtendedTxDetails,
        accountAddresses: [ownAddr],
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.blockchainSpecific?.txSummary).toEqual([
          {
            addr: [foreignAddr],
            amount: 100_000_000n,
            type: ActivityType.Send,
          },
        ]);
      }
    });

    it('shows foreign recipient as Send when net positive due to reward withdrawal', async () => {
      const ownAddr = Cardano.PaymentAddress(
        'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp',
      );
      const foreignAddr = Cardano.PaymentAddress(
        'addr_test1qrr7pflnkppvp49sl2hjs9v255ydycp8zxuxzfjw03vev9ns6cdlwymh7v9kr8cd8cy5vx8l7h6v9da84ml2cjd90fusnjsh8d',
      );
      const sdkValue = (coins: bigint) => ({
        coins,
        assets: new Map<Cardano.AssetId, AssetInfoWithAmount>(),
      });

      vi.mocked(createTransactionInspector).mockReturnValue(async () =>
        Promise.resolve({
          summary: { ...mockSummaryInspection, coins: 5_000_000n },
          metadata: '',
          tokenTransfer: {
            fromAddress: new Map([[ownAddr, sdkValue(-5_000_000n)]]),
            toAddress: new Map([
              [foreignAddr, sdkValue(3_000_000n)],
              [ownAddr, sdkValue(7_000_000n)],
            ]),
          },
        }),
      );

      mapParams = {
        ...mapParams,
        activity: mockActivity,
        // A 5 ADA withdrawal into a 10 ADA own output: withdrawn rewards move
        // between the account's own buckets, so the net gain is 5 ADA.
        txDetails: {
          ...withOwnOutput(ownAddr, 10_000_000n),
          body: {
            ...withOwnOutput(ownAddr, 10_000_000n).body,
            withdrawals: [
              {
                stakeAddress: Cardano.RewardAccount(mockRewardAccount),
                quantity: 5_000_000n,
              },
            ],
          },
        } as ExtendedTxDetails,
        accountAddresses: [ownAddr],
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.address).toBe(foreignAddr);
        expect(result.value.blockchainSpecific?.txSummary).toHaveLength(1);
        expect(result.value.blockchainSpecific?.txSummary?.[0]?.addr).toEqual([
          foreignAddr,
        ]);
        expect(result.value.blockchainSpecific?.txSummary?.[0]?.type).toBe(
          ActivityType.Send,
        );
      }
    });

    it('does not list the change of the sender as a Send when the account only receives a direct deposit', async () => {
      const ownAddr = Cardano.PaymentAddress(
        'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp',
      );
      const foreignAddr = Cardano.PaymentAddress(
        'addr_test1qrr7pflnkppvp49sl2hjs9v255ydycp8zxuxzfjw03vev9ns6cdlwymh7v9kr8cd8cy5vx8l7h6v9da84ml2cjd90fusnjsh8d',
      );
      const foreignChangeAddr = Cardano.PaymentAddress(
        'addr_test1wpnlxv2xv9a9ucvnvzqakwepzl9ltx7jzgm53av2e9ncv4sysemm8',
      );
      const sdkValue = (coins: bigint) => ({
        coins,
        assets: new Map<Cardano.AssetId, AssetInfoWithAmount>(),
      });

      vi.mocked(createTransactionInspector).mockReturnValue(async () =>
        Promise.resolve({
          summary: { ...mockSummaryInspection, coins: 5_000_000n },
          metadata: '',
          tokenTransfer: {
            fromAddress: new Map([[foreignAddr, sdkValue(-500_000_000n)]]),
            toAddress: new Map([[foreignChangeAddr, sdkValue(494_000_000n)]]),
          },
        }),
      );

      mapParams = {
        ...mapParams,
        activity: mockActivity,
        txDetails: {
          ...mockTxDetailsProviderResponse,
          body: {
            ...mockTxDetailsProviderResponse.body,
            outputs: [
              { address: foreignChangeAddr, value: { coins: 494_000_000n } },
            ] as Cardano.TxOut[],
            directDeposits: [
              {
                stakeAddress: Cardano.RewardAccount(mockRewardAccount),
                quantity: 5_000_000n,
              },
            ],
          },
        } as ExtendedTxDetails,
        accountAddresses: [ownAddr],
      };

      const result = await firstValueFrom(
        mapTransactionToActivityDetails(mapParams),
      );

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.blockchainSpecific?.txSummary).toBeUndefined();
        expect(result.value.address).toBe('');
      }
    });

    describe('custody account tokens', () => {
      const TOKEN_ID = Cardano.AssetId(`${'99'.repeat(28)}746f6b656e`);
      const grantTokenId = custodyGrantAssetId(
        { accountValidatorHash: ACCOUNT_VALIDATOR_HASH, stakeScriptHash },
        7n,
      );
      const assetInfo = (assetId: Cardano.AssetId) =>
        ({ amount: 1n, assetInfo: { assetId } } as AssetInfoWithAmount);
      const controlValue: Cardano.Value = {
        coins: 1_500_000n,
        assets: new Map([
          [custodyStateNftId, 1n],
          [TOKEN_ID, 5n],
        ]),
      };
      const controlInput = {
        txId: Cardano.TransactionId('11'.repeat(32)),
        index: 0,
        address: custodyAddress,
        value: controlValue,
      };
      const controlOutput: Cardano.TxOut = {
        address: custodyAddress,
        value: controlValue,
      };
      const grantOutput: Cardano.TxOut = {
        address: custodyAddress,
        value: { coins: 2_000_000n, assets: new Map([[grantTokenId, 1n]]) },
      };
      const tokenOnly = {
        coins: 1_500_000n,
        assets: new Map([[TOKEN_ID, 5n]]),
      };

      const mapCustodyTransaction = async (
        rewardAccount: CardanoRewardAccount,
        subTransactions?: Cardano.HydratedSubTransaction[],
      ) => {
        vi.mocked(createTransactionInspector).mockReturnValue(async () =>
          Promise.resolve({
            summary: {
              ...mockSummaryInspection,
              assets: new Map([
                [custodyStateNftId, assetInfo(custodyStateNftId)],
                [grantTokenId, assetInfo(grantTokenId)],
                [TOKEN_ID, assetInfo(TOKEN_ID)],
              ]),
              resolvedInputs: [controlInput],
            },
            metadata: '',
            tokenTransfer: { fromAddress: new Map(), toAddress: new Map() },
          }),
        );
        return firstValueFrom(
          mapTransactionToActivityDetails({
            ...mapParams,
            activity: mockActivity,
            txDetails: {
              ...mockTxDetailsProviderResponse,
              body: {
                ...mockTxDetailsProviderResponse.body,
                outputs: [controlOutput, grantOutput],
                subTransactions,
              },
            } as ExtendedTxDetails,
            rewardAccount,
            accountAddresses: [custodyAddress],
          }),
        );
      };

      it('are never looked up for the custody account that owns them', async () => {
        const result = await mapCustodyTransaction(
          CardanoRewardAccount(custodyRewardAccount),
        );

        expect(result.isOk()).toBe(true);
        expect(fetchAssetsMetadata).toHaveBeenCalledWith(
          { assets: new Map([[TOKEN_ID, assetInfo(TOKEN_ID)]]) },
          mapParams.getTokenMetadata,
        );
      });

      it('are left out of the inputs and outputs of the custody account that owns them', async () => {
        await mapCustodyTransaction(CardanoRewardAccount(custodyRewardAccount));

        expect(vi.mocked(inputOutputTransformer).mock.calls).toEqual([
          [{ ...controlInput, value: tokenOnly }, expect.any(Map)],
          [{ ...controlOutput, value: tokenOnly }, expect.any(Map)],
          [
            {
              ...grantOutput,
              value: { coins: 2_000_000n, assets: new Map() },
            },
            expect.any(Map),
          ],
        ]);
      });

      it('are left out of the outputs of a sub transaction', async () => {
        await mapCustodyTransaction(
          CardanoRewardAccount(custodyRewardAccount),
          [
            {
              id: Cardano.TransactionId('22'.repeat(32)),
              body: { inputs: [], outputs: [controlOutput] },
              witness: { signatures: new Map() },
            },
          ],
        );

        expect(vi.mocked(inputOutputTransformer).mock.calls.at(-1)).toEqual([
          { ...controlOutput, value: tokenOnly },
          expect.any(Map),
        ]);
        expect(vi.mocked(inputOutputTransformer)).toHaveBeenCalledTimes(4);
      });

      it('stay ordinary assets for a key account', async () => {
        await mapCustodyTransaction(mockRewardAccount);

        expect(fetchAssetsMetadata).toHaveBeenCalledWith(
          {
            assets: new Map([
              [custodyStateNftId, assetInfo(custodyStateNftId)],
              [grantTokenId, assetInfo(grantTokenId)],
              [TOKEN_ID, assetInfo(TOKEN_ID)],
            ]),
          },
          mapParams.getTokenMetadata,
        );
        expect(vi.mocked(inputOutputTransformer).mock.calls).toEqual([
          [controlInput, expect.any(Map)],
          [controlOutput, expect.any(Map)],
          [grantOutput, expect.any(Map)],
        ]);
      });
    });

    describe('Hydra Head transactions', () => {
      const headId = '324c8b8198c4c9db7526d6dccb79e992c4863b24b56453bb16995bdc';
      const depositAddress = Cardano.PaymentAddress(
        'addr_test1wrrcaryjq4epavl0gsg08kuuv95l5md5jlpyvswjnss998qyu7lhm',
      );
      const depositDatum =
        'd8799f581c324c8b8198c4c9db7526d6dccb79e992c4863b24b56453bb16995bdc1b000001a05d17b3df9fd8799fd8799f5820e2f094efbbf8e363b9d02c7b5c61f89abdd6b839161d3a01638a882356ef96b101ff5f5840d8799fd8799fd8799f581cba1e067abfb07ecd833cec7005a8aa89cbdf09e10d6c87bb73da9e35ffd8799fd8799fd8799f581cac246d63642cf5fba32b6b605158236b8abf4d4e926fa42750db18341406ffffffffa140a1401a004699f3d87980d87a80ffffffffff';
      const ownInput = {
        txId: Cardano.TransactionId(
          'c1a8300f3d89c7feca5a91561329d205574170d5886e7bfb384558b5b89759a7',
        ),
        index: 0,
        address: Cardano.PaymentAddress(
          'addr_test1qrml5hwl9s7ydm2djyup95ud6s74skkl4zzf8zk657s8thgm78sn3uhch64ujc7ffnpga68dfdqhg3sp7tk6759jrm7spy03k9',
        ),
      } as Cardano.HydratedTxIn;
      const depositOutput = {
        address: depositAddress,
        value: { coins: 4_626_931n },
        datum: Serialization.PlutusData.fromCbor(
          HexBlob(depositDatum),
        ).toCore(),
      } as Cardano.TxOut;

      const depositInput = {
        txId: Cardano.TransactionId(
          'a2918d2e5f7b4c6d8e9f00112233445566778899aabbccddeeff001122334455',
        ),
        index: 0,
        address: depositAddress,
      } as Cardano.HydratedTxIn;

      const hydraTxDetails = (
        tag?: string,
        outputs = [depositOutput],
        inputs = [ownInput],
      ) =>
        ({
          ...mockTxDetailsProviderResponse,
          id: ownInput.txId,
          auxiliaryData: tag ? { blob: new Map([[55_555n, tag]]) } : undefined,
          body: {
            ...mockTxDetailsProviderResponse.body,
            inputs,
            outputs,
          },
        } as ExtendedTxDetails);

      const mapWith = async (
        txDetails: ExtendedTxDetails,
        enabledExtensionActivities: MapActivityToActivityDetailsParams['enabledExtensionActivities'],
      ) => {
        const result = await firstValueFrom(
          mapTransactionToActivityDetails({
            ...mapParams,
            activity: mockActivity,
            txDetails,
            enabledExtensionActivities,
          }),
        );
        if (result.isErr()) throw result.error;
        return result.value.blockchainSpecific;
      };

      const hydraOn = { nightDesignation: false, hydra: true };

      it('adds the head id and deadline of a tagged deposit when the flag is on', async () => {
        const cardano = await mapWith(
          hydraTxDetails('HydraV2/DepositTx'),
          hydraOn,
        );

        expect(cardano?.hydra).toEqual({
          protocol: 'HydraV2',
          txName: 'DepositTx',
          headId,
          depositDeadline: '2026-09-01T13:10:29.599Z',
        });
      });

      it('names a tagged recover without a head id', async () => {
        const cardano = await mapWith(
          hydraTxDetails('HydraV2/RecoverTx', [], [depositInput]),
          hydraOn,
        );

        expect(cardano?.hydra).toEqual({
          protocol: 'HydraV2',
          txName: 'RecoverTx',
        });
      });

      it('recognises an untagged deposit by its script address', async () => {
        const cardano = await mapWith(hydraTxDetails(), hydraOn);

        expect(cardano?.hydra).toMatchObject({
          txName: 'DepositTx',
          headId,
        });
      });

      it('carries no Hydra metadata when the flag is off', async () => {
        const cardano = await mapWith(
          hydraTxDetails('HydraV2/DepositTx'),
          mapParams.enabledExtensionActivities,
        );

        expect(cardano).not.toHaveProperty('hydra');
      });

      it('carries no Hydra metadata for a transaction that is not a Hydra step', async () => {
        const cardano = await mapWith(
          hydraTxDetails(undefined, [
            {
              address: ownInput.address,
              value: { coins: 1n },
            } as Cardano.TxOut,
          ]),
          hydraOn,
        );

        expect(cardano).not.toHaveProperty('hydra');
      });
    });

    it('does not compute tx summary when transaction has stake deregistration certificate', async () => {
      const mapParamsWithDeregCertificate = {
        ...mapParams,
        activity: mockActivity,
        txDetails:
          mockTxDetailsProviderResponseWithCertificates as ExtendedTxDetails,
      };

      const resultWithCertificates = await firstValueFrom(
        mapTransactionToActivityDetails(mapParamsWithDeregCertificate),
      );

      expect(resultWithCertificates.isOk()).toBe(true);
      if (resultWithCertificates.isOk()) {
        const cardano = resultWithCertificates.value.blockchainSpecific;
        expect(cardano).toBeDefined();
        if (cardano) {
          expect(cardano.txSummary).toBeUndefined();
        }
      }
    });

    describe('batches', () => {
      const ownAddr = Cardano.PaymentAddress(
        'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp',
      );
      const foreignAddr = Cardano.PaymentAddress(
        'addr_test1qrr7pflnkppvp49sl2hjs9v255ydycp8zxuxzfjw03vev9ns6cdlwymh7v9kr8cd8cy5vx8l7h6v9da84ml2cjd90fusnjsh8d',
      );
      const topLevelOutput: Cardano.TxOut = {
        address: ownAddr,
        value: { coins: 1_000_000n },
      };
      const firstSubOutput: Cardano.TxOut = {
        address: foreignAddr,
        value: { coins: 2_000_000n },
      };
      const secondSubOutput: Cardano.TxOut = {
        address: ownAddr,
        value: { coins: 3_000_000n },
      };
      const stakeRegistration = {
        __typename: Cardano.CertificateType.StakeRegistration,
        stakeCredential: {
          hash: Crypto.Hash28ByteBase16(
            '55c7aee5fda2f45de0d4148d4ade76cb53fc711d56b36983c4f70b79',
          ),
          type: 0,
        },
      } as Cardano.HydratedCertificate;

      const subTransaction = (
        id: string,
        body: Partial<Cardano.HydratedSubTransactionBody>,
      ): Cardano.HydratedSubTransaction => ({
        id: Cardano.TransactionId(id.repeat(32)),
        body: { inputs: [], outputs: [], ...body },
        witness: { signatures: new Map() },
      });

      const batchTxDetails = (
        subTransactions: Cardano.HydratedSubTransaction[],
        body: Partial<Cardano.HydratedTxBody> = {},
      ) =>
        ({
          ...mockTxDetailsProviderResponse,
          body: {
            ...mockTxDetailsProviderResponse.body,
            outputs: [topLevelOutput],
            certificates: undefined,
            proposalProcedures: undefined,
            ...body,
            subTransactions,
          },
        } as ExtendedTxDetails);

      const mapBatch = async (txDetails: ExtendedTxDetails) => {
        const result = await firstValueFrom(
          mapTransactionToActivityDetails({
            ...mapParams,
            activity: mockActivity,
            txDetails,
            accountAddresses: [ownAddr],
          }),
        );
        if (result.isErr()) throw result.error;
        return result.value.blockchainSpecific;
      };

      const mockSendToForeignAddress = () => {
        const sdkValue = (coins: bigint) => ({
          coins,
          assets: new Map<Cardano.AssetId, AssetInfoWithAmount>(),
        });
        vi.mocked(createTransactionInspector).mockReturnValue(async () =>
          Promise.resolve({
            summary: { ...mockSummaryInspection, coins: -2_000_000n },
            metadata: '',
            tokenTransfer: {
              fromAddress: new Map([[ownAddr, sdkValue(-6_000_000n)]]),
              toAddress: new Map([
                [foreignAddr, sdkValue(2_000_000n)],
                [ownAddr, sdkValue(4_000_000n)],
              ]),
            },
          }),
        );
      };

      it('lists the outputs of the top level and of every sub transaction in level order', async () => {
        const cardano = await mapBatch(
          batchTxDetails([
            subTransaction('aa', { outputs: [firstSubOutput] }),
            subTransaction('bb', { outputs: [secondSubOutput] }),
          ]),
        );

        expect(cardano?.addrOutputs).toHaveLength(3);
        expect(vi.mocked(inputOutputTransformer).mock.calls).toEqual([
          ['test-input', expect.any(Map)],
          [topLevelOutput, expect.any(Map)],
          [firstSubOutput, expect.any(Map)],
          [secondSubOutput, expect.any(Map)],
        ]);
      });

      it('lists the certificates and proposal procedures of every level', async () => {
        const subProposalProcedure =
          'sub-proposal-procedure' as unknown as Cardano.ProposalProcedure;
        const cardano = await mapBatch(
          batchTxDetails(
            [
              subTransaction('aa', { certificates: [stakeRegistration] }),
              subTransaction('bb', {
                proposalProcedures: [subProposalProcedure],
              }),
            ],
            {
              certificates:
                mockTxDetailsProviderResponseWithCertificates.body.certificates,
              proposalProcedures:
                mockTxDetailsProviderResponse.body.proposalProcedures,
            },
          ),
        );

        expect(cardano?.certificates).toEqual([
          ...(mockTxDetailsProviderResponseWithCertificates.body.certificates ??
            []),
          stakeRegistration,
        ]);
        expect(cardano?.proposalProcedures).toEqual([
          ...(mockTxDetailsProviderResponse.body.proposalProcedures ?? []),
          subProposalProcedure,
        ]);
      });

      it('sums the treasury donations of every level', async () => {
        const cardano = await mapBatch(
          batchTxDetails(
            [
              subTransaction('aa', { donation: 2_000_000n }),
              subTransaction('bb', {}),
              subTransaction('cc', { donation: 3_000_000n }),
            ],
            { donation: 5_000_000n },
          ),
        );

        expect(cardano?.donation).toBe(10_000_000n);
      });

      it('lists the voting procedures of the top level and of every sub transaction in level order', async () => {
        const [firstSubVoter, secondSubVoter] = [
          'first-sub-voting-procedure',
          'second-sub-voting-procedure',
        ] as unknown as Cardano.VotingProcedures;
        const cardano = await mapBatch(
          batchTxDetails([
            subTransaction('aa', { votingProcedures: [firstSubVoter] }),
            subTransaction('bb', {}),
            subTransaction('cc', { votingProcedures: [secondSubVoter] }),
          ]),
        );

        expect(cardano?.votingProcedures).toEqual([
          ...(mockTxDetailsProviderResponse.body.votingProcedures ?? []),
          firstSubVoter,
          secondSubVoter,
        ]);
      });

      it('lists the voting procedures that only a sub transaction carries', async () => {
        const [subVoter] = [
          'sub-voting-procedure',
        ] as unknown as Cardano.VotingProcedures;
        const cardano = await mapBatch(
          batchTxDetails(
            [subTransaction('aa', { votingProcedures: [subVoter] })],
            { votingProcedures: undefined },
          ),
        );

        expect(cardano?.votingProcedures).toEqual([subVoter]);
      });

      it('carries no voting procedures when no level votes', async () => {
        const cardano = await mapBatch(
          batchTxDetails([subTransaction('aa', {}), subTransaction('bb', {})], {
            votingProcedures: undefined,
          }),
        );

        expect(cardano?.votingProcedures).toBeUndefined();
      });

      it('lists the metadata of the top level and of every sub transaction in level order, keeping repeated labels', async () => {
        const cardano = await mapBatch(
          batchTxDetails([
            {
              ...subTransaction('aa', {}),
              auxiliaryData: {
                blob: new Map<bigint, Cardano.Metadatum>([
                  [1n, 'first sub value'],
                  [674n, 'first sub message'],
                ]),
              },
            },
            subTransaction('bb', {}),
            {
              ...subTransaction('cc', {}),
              auxiliaryData: {
                blob: new Map<bigint, Cardano.Metadatum>([
                  [674n, 'second sub message'],
                ]),
              },
            },
          ]),
        );

        expect(cardano?.metadata).toEqual([
          { key: '1', value: 'string value' },
          { key: '2', value: '123' },
          { key: '3', value: [{ nested: 'value' }] },
          { key: '1', value: 'first sub value' },
          { key: '674', value: 'first sub message' },
          { key: '674', value: 'second sub message' },
        ]);
      });

      it('lists the metadata that only a sub transaction carries', async () => {
        const cardano = await mapBatch({
          ...batchTxDetails([
            {
              ...subTransaction('aa', {}),
              auxiliaryData: {
                blob: new Map<bigint, Cardano.Metadatum>([
                  [674n, 'sub message'],
                ]),
              },
            },
          ]),
          auxiliaryData: undefined,
        });

        expect(cardano?.metadata).toEqual([
          { key: '674', value: 'sub message' },
        ]);
      });

      it('carries no metadata when no level carries any', async () => {
        const cardano = await mapBatch({
          ...batchTxDetails([
            subTransaction('aa', {}),
            { ...subTransaction('bb', {}), auxiliaryData: { blob: new Map() } },
          ]),
          auxiliaryData: { blob: new Map() },
        });

        expect(cardano?.metadata).toBeUndefined();
      });

      it('keeps the voting procedures and metadata of an ordinary transaction', async () => {
        const cardano = await mapBatch(
          mockTxDetailsProviderResponse as ExtendedTxDetails,
        );

        expect(cardano?.votingProcedures).toBe(
          mockTxDetailsProviderResponse.body.votingProcedures,
        );
        expect(cardano?.metadata).toEqual([
          { key: '1', value: 'string value' },
          { key: '2', value: '123' },
          { key: '3', value: [{ nested: 'value' }] },
        ]);
      });

      it('computes tx summary for a batch without a registration certificate', async () => {
        mockSendToForeignAddress();

        const cardano = await mapBatch(
          batchTxDetails([subTransaction('aa', { outputs: [firstSubOutput] })]),
        );

        expect(cardano?.txSummary).toEqual([
          { addr: [foreignAddr], amount: 2_000_000n, type: ActivityType.Send },
        ]);
      });

      it('does not compute tx summary when a sub transaction has a stake registration certificate', async () => {
        mockSendToForeignAddress();

        const cardano = await mapBatch(
          batchTxDetails([
            subTransaction('aa', {
              outputs: [firstSubOutput],
              certificates: [stakeRegistration],
            }),
          ]),
        );

        expect(cardano?.txSummary).toBeUndefined();
      });

      it('counts the sub transactions of a batch', async () => {
        const cardano = await mapBatch(
          batchTxDetails([subTransaction('aa', {}), subTransaction('bb', {})]),
        );

        expect(cardano?.subTransactionCount).toBe(2);
      });

      it('carries no sub transaction count for an ordinary transaction', async () => {
        const cardano = await mapBatch(
          mockTxDetailsProviderResponse as ExtendedTxDetails,
        );

        expect(cardano).not.toHaveProperty('subTransactionCount');
      });

      describe('fee paid by another party', () => {
        const input = (
          id: string,
          address: Cardano.PaymentAddress,
        ): Cardano.HydratedTxIn => ({
          txId: Cardano.TransactionId(id.repeat(32)),
          index: 0,
          address,
        });
        const foreignTopLevelInput = input('c1', foreignAddr);
        const secondForeignTopLevelInput = input('c2', foreignAddr);
        const ownTopLevelInput = input('c3', ownAddr);
        const ownSubInput = input('c4', ownAddr);

        const mockResolvedInputs = (inputs: Cardano.HydratedTxIn[]) => {
          vi.mocked(createTransactionInspector).mockReturnValue(async () =>
            Promise.resolve({
              summary: {
                ...mockSummaryInspection,
                resolvedInputs: inputs.map(resolved => ({
                  ...resolved,
                  value: { coins: 5_000_000n },
                })),
              },
              metadata: '',
              tokenTransfer: { fromAddress: new Map(), toAddress: new Map() },
            }),
          );
        };

        const ownSubTransaction = subTransaction('aa', {
          inputs: [ownSubInput],
          outputs: [firstSubOutput],
        });

        it('is set for a batch whose top level inputs are all resolved, none is own and they cover what it pays out', async () => {
          mockResolvedInputs([
            foreignTopLevelInput,
            secondForeignTopLevelInput,
            ownSubInput,
          ]);

          const cardano = await mapBatch(
            batchTxDetails([ownSubTransaction], {
              inputs: [foreignTopLevelInput, secondForeignTopLevelInput],
            }),
          );

          expect(cardano?.isFeePaidByAnotherParty).toBe(true);
        });

        describe('when the top level inputs are all resolved and none is own', () => {
          const recipientOutput: Cardano.TxOut = {
            address: foreignAddr,
            value: { coins: 9_800_000n },
          };
          const foreignOutput = (coins: bigint): Cardano.TxOut => ({
            address: foreignAddr,
            value: { coins },
          });
          const payingSubTransaction = subTransaction('aa', {
            inputs: [ownSubInput],
            outputs: [recipientOutput],
          });
          const mapSponsoredBatch = async (
            body: Partial<Cardano.HydratedTxBody>,
          ) => {
            mockResolvedInputs([foreignTopLevelInput, ownSubInput]);
            return mapBatch(
              batchTxDetails([payingSubTransaction], {
                inputs: [foreignTopLevelInput],
                fee: 200_000n,
                ...body,
              }),
            );
          };

          it('is set when the top level inputs cover its outputs and the fee', async () => {
            const cardano = await mapSponsoredBatch({
              outputs: [foreignOutput(4_800_000n)],
            });

            expect(cardano?.isFeePaidByAnotherParty).toBe(true);
          });

          it('is not set when the top level returns its inputs in full and a sub transaction of the account funds the fee', async () => {
            const cardano = await mapSponsoredBatch({
              outputs: [foreignOutput(5_000_000n)],
            });

            expect(cardano).not.toHaveProperty('isFeePaidByAnotherParty');
          });

          it.each([
            [
              'a direct deposit',
              {
                directDeposits: [
                  {
                    stakeAddress: Cardano.RewardAccount(mockRewardAccount),
                    quantity: 100_000n,
                  },
                ],
              },
            ],
            ['a donation', { donation: 100_000n }],
            ['a certificate deposit', { certificates: [stakeRegistration] }],
          ])(
            'is not set when %s of the top level leaves its inputs short of the fee',
            async (_, body) => {
              const cardano = await mapSponsoredBatch({
                outputs: [foreignOutput(4_800_000n)],
                ...body,
              });

              expect(cardano).not.toHaveProperty('isFeePaidByAnotherParty');
            },
          );
        });

        it('is not set for a batch with an own top level input', async () => {
          mockResolvedInputs([
            foreignTopLevelInput,
            ownTopLevelInput,
            ownSubInput,
          ]);

          const cardano = await mapBatch(
            batchTxDetails([ownSubTransaction], {
              inputs: [foreignTopLevelInput, ownTopLevelInput],
            }),
          );

          expect(cardano).not.toHaveProperty('isFeePaidByAnotherParty');
        });

        it('is not set for a batch with an unresolved top level input', async () => {
          mockResolvedInputs([foreignTopLevelInput, ownSubInput]);

          const cardano = await mapBatch(
            batchTxDetails([ownSubTransaction], {
              inputs: [foreignTopLevelInput, secondForeignTopLevelInput],
            }),
          );

          expect(cardano).not.toHaveProperty('isFeePaidByAnotherParty');
        });

        it('is not set for a batch whose top level has no inputs', async () => {
          mockResolvedInputs([ownSubInput]);

          const cardano = await mapBatch(
            batchTxDetails([ownSubTransaction], { inputs: [] }),
          );

          expect(cardano).not.toHaveProperty('isFeePaidByAnotherParty');
        });

        it('is never set for an ordinary transaction, whose details stay the same whatever its inputs', async () => {
          const ordinaryTxDetails = (inputs: Cardano.HydratedTxIn[]) =>
            ({
              ...mockTxDetailsProviderResponse,
              body: { ...mockTxDetailsProviderResponse.body, inputs },
            } as ExtendedTxDetails);

          mockResolvedInputs([foreignTopLevelInput]);
          const withForeignInputs = await mapBatch(
            ordinaryTxDetails([foreignTopLevelInput]),
          );
          mockResolvedInputs([ownTopLevelInput]);
          const withOwnInputs = await mapBatch(
            ordinaryTxDetails([ownTopLevelInput]),
          );

          expect(withForeignInputs).not.toHaveProperty(
            'isFeePaidByAnotherParty',
          );
          expect(withOwnInputs).not.toHaveProperty('isFeePaidByAnotherParty');
          expect(withForeignInputs).toEqual(withOwnInputs);
        });
      });
    });

    describe('direct deposits and withdrawals', () => {
      const ownRewardAccount = Cardano.RewardAccount(mockRewardAccount);
      const foreignRewardAccount = Cardano.RewardAccount(
        'stake_test1uqwyd92lw8zf5mycwyzpgh26rq253ql4rjzxcy4x5qku6cq729ece',
      );

      const mapWithBody = async (body: Partial<Cardano.HydratedTxBody>) => {
        const result = await firstValueFrom(
          mapTransactionToActivityDetails({
            ...mapParams,
            activity: mockActivity,
            txDetails: {
              ...mockTxDetailsProviderResponse,
              body: { ...mockTxDetailsProviderResponse.body, ...body },
            } as ExtendedTxDetails,
            accountAddresses: [],
          }),
        );
        if (result.isErr()) throw result.error;
        return result.value.blockchainSpecific;
      };

      const subTransaction = (
        id: string,
        body: Partial<Cardano.HydratedSubTransactionBody>,
      ): Cardano.HydratedSubTransaction => ({
        id: Cardano.TransactionId(id.repeat(32)),
        body: { inputs: [], outputs: [], ...body },
        witness: { signatures: new Map() },
      });

      it('marks a direct deposit into the own staking account as own and one into another account as not own', async () => {
        const cardano = await mapWithBody({
          directDeposits: [
            { stakeAddress: ownRewardAccount, quantity: 5_000_000n },
            { stakeAddress: foreignRewardAccount, quantity: 2_000_000n },
          ],
        });

        expect(cardano?.directDeposits).toEqual([
          { rewardAccount: ownRewardAccount, amount: 5_000_000n, isOwn: true },
          {
            rewardAccount: foreignRewardAccount,
            amount: 2_000_000n,
            isOwn: false,
          },
        ]);
        expect(cardano).not.toHaveProperty('withdrawals');
      });

      it('marks a withdrawal from the own staking account as own and one from another account as not own', async () => {
        const cardano = await mapWithBody({
          withdrawals: [
            { stakeAddress: foreignRewardAccount, quantity: 3_000_000n },
            { stakeAddress: ownRewardAccount, quantity: 1_500_000n },
          ],
        });

        expect(cardano?.withdrawals).toEqual([
          {
            rewardAccount: foreignRewardAccount,
            amount: 3_000_000n,
            isOwn: false,
          },
          { rewardAccount: ownRewardAccount, amount: 1_500_000n, isOwn: true },
        ]);
        expect(cardano).not.toHaveProperty('directDeposits');
      });

      it('lists the direct deposits and withdrawals of the top level and of every sub transaction in level order', async () => {
        const cardano = await mapWithBody({
          directDeposits: [
            { stakeAddress: foreignRewardAccount, quantity: 1_000_000n },
          ],
          withdrawals: [
            { stakeAddress: ownRewardAccount, quantity: 4_000_000n },
          ],
          subTransactions: [
            subTransaction('aa', {
              directDeposits: [
                { stakeAddress: ownRewardAccount, quantity: 2_000_000n },
              ],
            }),
            subTransaction('bb', {
              directDeposits: [
                { stakeAddress: ownRewardAccount, quantity: 3_000_000n },
              ],
              withdrawals: [
                { stakeAddress: foreignRewardAccount, quantity: 6_000_000n },
              ],
            }),
          ],
        });

        expect(cardano?.directDeposits).toEqual([
          {
            rewardAccount: foreignRewardAccount,
            amount: 1_000_000n,
            isOwn: false,
          },
          { rewardAccount: ownRewardAccount, amount: 2_000_000n, isOwn: true },
          { rewardAccount: ownRewardAccount, amount: 3_000_000n, isOwn: true },
        ]);
        expect(cardano?.withdrawals).toEqual([
          { rewardAccount: ownRewardAccount, amount: 4_000_000n, isOwn: true },
          {
            rewardAccount: foreignRewardAccount,
            amount: 6_000_000n,
            isOwn: false,
          },
        ]);
      });

      it('lists the direct deposits and withdrawals that only a sub transaction carries', async () => {
        const cardano = await mapWithBody({
          subTransactions: [
            subTransaction('aa', {
              directDeposits: [
                { stakeAddress: ownRewardAccount, quantity: 2_000_000n },
              ],
              withdrawals: [
                { stakeAddress: ownRewardAccount, quantity: 7_000_000n },
              ],
            }),
          ],
        });

        expect(cardano?.directDeposits).toEqual([
          { rewardAccount: ownRewardAccount, amount: 2_000_000n, isOwn: true },
        ]);
        expect(cardano?.withdrawals).toEqual([
          { rewardAccount: ownRewardAccount, amount: 7_000_000n, isOwn: true },
        ]);
      });

      it('carries neither field for a transaction without direct deposits and withdrawals', async () => {
        const cardano = await mapWithBody({});

        expect(cardano).not.toHaveProperty('directDeposits');
        expect(cardano).not.toHaveProperty('withdrawals');
      });

      it('carries neither field when the lists are empty', async () => {
        const cardano = await mapWithBody({
          directDeposits: [],
          withdrawals: [],
        });

        expect(cardano).not.toHaveProperty('directDeposits');
        expect(cardano).not.toHaveProperty('withdrawals');
      });
    });
  });
});
