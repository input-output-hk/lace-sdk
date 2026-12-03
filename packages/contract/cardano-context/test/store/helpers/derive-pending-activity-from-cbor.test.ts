import { ActivityType } from '@lace-contract/activities';
import { TokenId } from '@lace-contract/tokens';
import { AccountId } from '@lace-contract/wallet-repo';
import { Cardano, Serialization } from '@lace-lib/cardano-core';
import { BigNumber, HexBytes } from '@lace-lib/util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { derivePendingActivityFromCbor } from '../../../src/store/helpers/derive-pending-activity-from-cbor';
import {
  CardanoPaymentAddress,
  CardanoRewardAccount,
} from '../../../src/types';
import {
  controlUtxo,
  custodyAddress,
  custodyGrant,
  custodyLovelaceScope,
  custodyStateNftId,
  custodyUtxo,
  grantUtxo,
} from '../../custody-mocks';

import type { CardanoCustodyActivityMetadata } from '../../../src/custody/pending-operation';

const OWN_ADDRESS = CardanoPaymentAddress(
  'addr_test1qphhr294v0w0rzgk7kz4ynsp8hwt82ha6nsp8yk6h04fhzsuryus5g7pm3lq85msee5pdtqlnv2crdc83kk2tvhsefcsu2snle',
);
const OWN_ADDRESS_2 = CardanoPaymentAddress(
  'addr_test1qpuzeec0zqcm6lrdygkkvvd8e6qactnsl5zzeujsdpkpc939l2f2vykk0ctwq4ys6w3jg8pm0kknmy8m5pml8f9cauzq2zuc95',
);
const FOREIGN_ADDRESS = CardanoPaymentAddress(
  'addr_test1qqt3r9kd56aq9ajynjkz8hdfw3kc0pcv3tpzug8azxls62tvvz7nw9gmznn65g4ksrrfvyzhz52knc3mqxdyya47gz2qmcjmcq',
);

const PREV_TX_ID = Cardano.TransactionId(
  '39a7a284c2a0948189dc45dec670211cd4d72f7b66c5726c08d9b3df11e44d58',
);
const OTHER_TX_ID = Cardano.TransactionId(
  '4c4e67bafa15e742c13c592b65c8f74c769cd7d9af04c848099672d1ba391b49',
);

const ASSET_ID_A = Cardano.AssetId(
  'b0d07d45fe9514f80213f4020e5a61241458be626841cde717cb38a76e75746f6b656e31',
);

const ACCOUNT_ID = AccountId('test-account');

const utxo = ({
  txId,
  index,
  address,
  value,
}: {
  txId: Cardano.TransactionId;
  index: number;
  address: Cardano.PaymentAddress;
  value: Cardano.Value;
}): Cardano.Utxo => [
  { txId, index, address },
  { address, value },
];

const buildTxCbor = (core: Cardano.Tx): HexBytes =>
  HexBytes(Serialization.Transaction.fromCore(core).toCbor());

const emptyWitness: Cardano.Witness = { signatures: new Map() };

const makeCoreTx = (body: Cardano.TxBody): Cardano.Tx => {
  const cbor = Serialization.Transaction.fromCore({
    body,
    id: '0'.repeat(64) as Cardano.TransactionId,
    witness: emptyWitness,
  }).toCbor();
  return Serialization.Transaction.fromCbor(
    Serialization.TxCBOR(cbor),
  ).toCore();
};

describe('derivePendingActivityFromCbor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-02T03:04:05Z'));
  });

  it('returns Pending activity with negative lovelace for a send-all tx (all inputs ours, no own outputs)', () => {
    const accountUtxo = utxo({
      txId: PREV_TX_ID,
      index: 0,
      address: Cardano.PaymentAddress(OWN_ADDRESS),
      value: { coins: 10_000_000n },
    });

    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(FOREIGN_ADDRESS),
          value: { coins: 9_800_000n },
        },
      ],
      fee: 200_000n,
    });
    const serializedTx = buildTxCbor(core);

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS],
      accountUtxos: [accountUtxo],
    });

    expect(activity).toBeDefined();
    expect(activity!.type).toBe(ActivityType.Pending);
    expect(activity!.accountId).toBe(ACCOUNT_ID);
    expect(activity!.activityId).toBe(
      String(
        Serialization.Transaction.fromCbor(
          Serialization.TxCBOR(serializedTx),
        ).getId(),
      ),
    );
    expect(activity!.timestamp).toBe(
      new Date('2024-01-02T03:04:05Z').getTime(),
    );
    expect(activity!.tokenBalanceChanges).toEqual([
      { tokenId: TokenId('lovelace'), amount: BigNumber(-10_000_000n) },
    ]);
  });

  it('returns Pending activity with positive lovelace for a receive-only tx', () => {
    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS),
          value: { coins: 5_000_000n },
        },
      ],
      fee: 200_000n,
    });
    const serializedTx = buildTxCbor(core);

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS],
      accountUtxos: [],
    });

    expect(activity).toBeDefined();
    expect(activity!.tokenBalanceChanges).toEqual([
      { tokenId: TokenId('lovelace'), amount: BigNumber(5_000_000n) },
    ]);
  });

  it('correctly computes mixed balance (own input + own change output) - net negative by spent + fee', () => {
    const accountUtxo = utxo({
      txId: PREV_TX_ID,
      index: 0,
      address: Cardano.PaymentAddress(OWN_ADDRESS),
      value: { coins: 10_000_000n },
    });

    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(FOREIGN_ADDRESS),
          value: { coins: 3_000_000n },
        },
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS_2),
          value: { coins: 6_800_000n },
        },
      ],
      fee: 200_000n,
    });
    const serializedTx = buildTxCbor(core);

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS, OWN_ADDRESS_2],
      accountUtxos: [accountUtxo],
    });

    expect(activity).toBeDefined();
    expect(activity!.tokenBalanceChanges).toEqual([
      { tokenId: TokenId('lovelace'), amount: BigNumber(-3_200_000n) },
    ]);
  });

  it('nets only the collateral a transaction flagged isValid false forfeits', () => {
    const bodyInput = utxo({
      txId: PREV_TX_ID,
      index: 0,
      address: Cardano.PaymentAddress(OWN_ADDRESS),
      value: { coins: 10_000_000n },
    });
    const collateral = utxo({
      txId: PREV_TX_ID,
      index: 1,
      address: Cardano.PaymentAddress(OWN_ADDRESS),
      value: { coins: 5_000_000n },
    });

    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(FOREIGN_ADDRESS),
          value: { coins: 3_000_000n },
        },
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS_2),
          value: { coins: 6_800_000n },
        },
      ],
      fee: 200_000n,
      collaterals: [{ txId: PREV_TX_ID, index: 1 }],
      collateralReturn: {
        address: Cardano.PaymentAddress(OWN_ADDRESS),
        value: { coins: 4_700_000n },
      },
    });

    const activity = derivePendingActivityFromCbor({
      serializedTx: buildTxCbor({ ...core, isValid: false }),
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS, OWN_ADDRESS_2],
      accountUtxos: [bodyInput, collateral],
    });

    // 5 ADA of collateral spent, 4.7 ADA returned; the body input stays.
    expect(activity!.tokenBalanceChanges).toEqual([
      { tokenId: TokenId('lovelace'), amount: BigNumber(-300_000n) },
    ]);
  });

  it('handles multi-asset values (native tokens) correctly', () => {
    const accountUtxo = utxo({
      txId: PREV_TX_ID,
      index: 0,
      address: Cardano.PaymentAddress(OWN_ADDRESS),
      value: {
        coins: 10_000_000n,
        assets: new Map([[ASSET_ID_A, 100n]]),
      },
    });

    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(FOREIGN_ADDRESS),
          value: {
            coins: 2_000_000n,
            assets: new Map([[ASSET_ID_A, 40n]]),
          },
        },
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS),
          value: {
            coins: 7_800_000n,
            assets: new Map([[ASSET_ID_A, 60n]]),
          },
        },
      ],
      fee: 200_000n,
    });
    const serializedTx = buildTxCbor(core);

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS],
      accountUtxos: [accountUtxo],
    });

    expect(activity).toBeDefined();
    const byToken = new Map(
      activity!.tokenBalanceChanges.map(c => [String(c.tokenId), c.amount]),
    );
    expect(byToken.get('lovelace')).toEqual(BigNumber(-2_200_000n));
    expect(byToken.get(ASSET_ID_A)).toEqual(BigNumber(-40n));
  });

  it('returns undefined when tx involves neither own inputs nor own outputs', () => {
    const core = makeCoreTx({
      inputs: [{ txId: OTHER_TX_ID, index: 2 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(FOREIGN_ADDRESS),
          value: { coins: 1_000_000n },
        },
      ],
      fee: 200_000n,
    });
    const serializedTx = buildTxCbor(core);

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS],
      accountUtxos: [],
    });

    expect(activity).toBeUndefined();
  });

  it('returns Activity with empty tokenBalanceChanges for a self-transfer that nets to zero', () => {
    const accountUtxo = utxo({
      txId: PREV_TX_ID,
      index: 0,
      address: Cardano.PaymentAddress(OWN_ADDRESS),
      value: { coins: 10_000_000n },
    });

    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS_2),
          value: { coins: 10_000_000n },
        },
      ],
      fee: 0n,
    });
    const serializedTx = buildTxCbor(core);

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS, OWN_ADDRESS_2],
      accountUtxos: [accountUtxo],
    });

    expect(activity).toBeDefined();
    expect(activity!.tokenBalanceChanges).toEqual([]);
    expect(activity!.type).toBe(ActivityType.Pending);
  });

  it('uses the txId returned by tx.getId() as the activityId', () => {
    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS),
          value: { coins: 5_000_000n },
        },
      ],
      fee: 200_000n,
    });
    const serializedTx = buildTxCbor(core);
    const expectedTxId = String(
      Serialization.Transaction.fromCbor(
        Serialization.TxCBOR(serializedTx),
      ).getId(),
    );

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS],
      accountUtxos: [],
    });

    expect(activity!.activityId).toBe(expectedTxId);
  });

  it('uses TokenId("lovelace") for ADA balance entries', () => {
    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS),
          value: { coins: 1_234n },
        },
      ],
      fee: 0n,
    });
    const serializedTx = buildTxCbor(core);

    const activity = derivePendingActivityFromCbor({
      serializedTx,
      accountId: ACCOUNT_ID,
      accountAddresses: [OWN_ADDRESS],
      accountUtxos: [],
    });

    expect(activity!.tokenBalanceChanges[0].tokenId).toBe(TokenId('lovelace'));
  });

  describe('blockchainSpecific', () => {
    // A bound, a withdrawal, inputs and outputs: none of them reaches the row.
    const core = makeCoreTx({
      inputs: [{ txId: PREV_TX_ID, index: 0 }],
      outputs: [
        {
          address: Cardano.PaymentAddress(OWN_ADDRESS),
          value: { coins: 6_800_000n },
        },
      ],
      fee: 200_000n,
      validityInterval: { invalidHereafter: Cardano.Slot(118_761_883) },
      withdrawals: [
        {
          stakeAddress: Cardano.RewardAccount(
            'stake_test1up7pvfq8zn4quy45r2g572290p9vf99mr9tn7r9xrgy2l2qdsf58d',
          ),
          quantity: 3_000_000n,
        },
      ],
    });
    const derive = (custody?: CardanoCustodyActivityMetadata) =>
      derivePendingActivityFromCbor({
        serializedTx: buildTxCbor(core),
        accountId: ACCOUNT_ID,
        accountAddresses: [OWN_ADDRESS],
        accountUtxos: [],
        ...(custody && { custody }),
      });

    it('a Pending row carries only feature metadata', () => {
      const custody: CardanoCustodyActivityMetadata = {
        invalidHereafter: Cardano.Slot(1234),
        operation: 'owner-spend',
        status: 'pending',
        reference: 'intent-1',
      };

      expect(derive(custody)?.blockchainSpecific).toEqual({
        Cardano: { custody },
      });
    });

    it('is absent when the row has no feature metadata', () => {
      expect(derive()).toBeDefined();
      expect(derive()).not.toHaveProperty('blockchainSpecific');
    });
  });

  describe('with the reward account of the account', () => {
    const OWN_REWARD_ACCOUNT = Cardano.RewardAccount(
      'stake_test1up7pvfq8zn4quy45r2g572290p9vf99mr9tn7r9xrgy2l2qdsf58d',
    );
    const FOREIGN_REWARD_ACCOUNT = Cardano.RewardAccount(
      'stake_test1upjghly04re6yrr3nh3ntp9en3p5flnxh2yf6camc3vfhwg6dhc5w',
    );
    const accountUtxo = utxo({
      txId: PREV_TX_ID,
      index: 0,
      address: Cardano.PaymentAddress(OWN_ADDRESS),
      value: { coins: 10_000_000n },
    });
    const lovelace = (amount: bigint) => [
      { tokenId: TokenId('lovelace'), amount: BigNumber(amount) },
    ];

    /** Spends the own input into own change of `change` lovelace. */
    const derive = (
      change: bigint,
      body: Partial<Cardano.TxBody>,
      rewardAccount?: Cardano.RewardAccount,
    ) =>
      derivePendingActivityFromCbor({
        serializedTx: buildTxCbor(
          makeCoreTx({
            inputs: [{ txId: PREV_TX_ID, index: 0 }],
            outputs: [
              {
                address: Cardano.PaymentAddress(OWN_ADDRESS),
                value: { coins: change },
              },
            ],
            fee: 200_000n,
            ...body,
          }),
        ),
        accountId: ACCOUNT_ID,
        accountAddresses: [OWN_ADDRESS],
        accountUtxos: [accountUtxo],
        ...(rewardAccount && {
          rewardAccount: CardanoRewardAccount(rewardAccount),
        }),
      })?.tokenBalanceChanges;

    const depositInto = (stakeAddress: Cardano.RewardAccount) => ({
      directDeposits: [{ stakeAddress, quantity: 2_000_000n }],
    });
    const withdrawalFrom = (stakeAddress: Cardano.RewardAccount) => ({
      withdrawals: [{ stakeAddress, quantity: 3_000_000n }],
    });

    it('shows only the fee for a deposit into the own reward account that own inputs fund', () => {
      expect(
        derive(7_800_000n, depositInto(OWN_REWARD_ACCOUNT), OWN_REWARD_ACCOUNT),
      ).toEqual(lovelace(-200_000n));
    });

    it('shows a deposit into a foreign reward account as leaving the account', () => {
      expect(
        derive(
          7_800_000n,
          depositInto(FOREIGN_REWARD_ACCOUNT),
          OWN_REWARD_ACCOUNT,
        ),
      ).toEqual(lovelace(-2_200_000n));
    });

    it('shows only the fee for a withdrawal from the own reward account', () => {
      expect(
        derive(
          12_800_000n,
          withdrawalFrom(OWN_REWARD_ACCOUNT),
          OWN_REWARD_ACCOUNT,
        ),
      ).toEqual(lovelace(-200_000n));
    });

    it('leaves the row as it is for a withdrawal from another reward account', () => {
      expect(
        derive(
          12_800_000n,
          withdrawalFrom(FOREIGN_REWARD_ACCOUNT),
          OWN_REWARD_ACCOUNT,
        ),
      ).toEqual(lovelace(2_800_000n));
    });

    it('counts neither a deposit nor a withdrawal without a reward account', () => {
      expect(derive(7_800_000n, depositInto(OWN_REWARD_ACCOUNT))).toEqual(
        lovelace(-2_200_000n),
      );
      expect(derive(12_800_000n, withdrawalFrom(OWN_REWARD_ACCOUNT))).toEqual(
        lovelace(2_800_000n),
      );
    });
  });

  it('throws when the CBOR is not a transaction', () => {
    expect(() =>
      derivePendingActivityFromCbor({
        serializedTx: HexBytes('deadbeef'),
        accountId: ACCOUNT_ID,
        accountAddresses: [OWN_ADDRESS],
        accountUtxos: [],
      }),
    ).toThrow();
  });

  describe('custody accounts', () => {
    it('leaves the state NFT a creation mints out of the balance changes', () => {
      const core = makeCoreTx({
        inputs: [{ txId: PREV_TX_ID, index: 0 }],
        outputs: [
          {
            address: custodyAddress,
            value: {
              coins: 1_500_000n,
              assets: new Map([[custodyStateNftId, 1n]]),
            },
          },
        ],
        mint: new Map([[custodyStateNftId, 1n]]),
        fee: 200_000n,
      });

      const activity = derivePendingActivityFromCbor({
        serializedTx: buildTxCbor(core),
        accountId: ACCOUNT_ID,
        accountAddresses: [CardanoPaymentAddress(custodyAddress)],
        accountUtxos: [],
      });

      expect(activity!.tokenBalanceChanges).toEqual([
        { tokenId: TokenId('lovelace'), amount: BigNumber(1_500_000n) },
      ]);
    });

    it('leaves the grant token an issue mints out of the balance changes', () => {
      const control = controlUtxo(1);
      const fund = custodyUtxo(2, { coins: 5_000_000n });
      const [, grantOutput] = grantUtxo(
        3,
        custodyGrant(0n, 'a1', custodyLovelaceScope(1_800_000_000_000n)),
      );
      const [grantToken] = grantOutput.value.assets!.keys();
      const core = makeCoreTx({
        inputs: [control[0], fund[0]].map(({ txId, index }) => ({
          txId,
          index,
        })),
        outputs: [
          control[1],
          grantOutput,
          { address: custodyAddress, value: { coins: 2_700_000n } },
        ],
        mint: new Map([[grantToken, 1n]]),
        fee: 300_000n,
      });

      const activity = derivePendingActivityFromCbor({
        serializedTx: buildTxCbor(core),
        accountId: ACCOUNT_ID,
        accountAddresses: [CardanoPaymentAddress(custodyAddress)],
        accountUtxos: [control, fund],
      });

      expect(activity!.tokenBalanceChanges).toEqual([
        { tokenId: TokenId('lovelace'), amount: BigNumber(-300_000n) },
      ]);
    });

    it('drops the spent control and fund UTxOs and reports only the account outflow', () => {
      const control = controlUtxo(1);
      const fund = custodyUtxo(2, { coins: 5_000_000n });
      const core = makeCoreTx({
        inputs: [control[0], fund[0]].map(({ txId, index }) => ({
          txId,
          index,
        })),
        outputs: [
          control[1],
          {
            address: Cardano.PaymentAddress(FOREIGN_ADDRESS),
            value: { coins: 3_000_000n },
          },
          { address: custodyAddress, value: { coins: 1_800_000n } },
        ],
        fee: 200_000n,
      });

      const activity = derivePendingActivityFromCbor({
        serializedTx: buildTxCbor(core),
        accountId: ACCOUNT_ID,
        accountAddresses: [CardanoPaymentAddress(custodyAddress)],
        accountUtxos: [control, fund],
      });

      expect(activity!.tokenBalanceChanges).toEqual([
        { tokenId: TokenId('lovelace'), amount: BigNumber(-3_200_000n) },
      ]);
    });

    it('reports an asset under the custody policy for a key account, which holds no control UTxO', () => {
      const core = makeCoreTx({
        inputs: [{ txId: PREV_TX_ID, index: 0 }],
        outputs: [
          {
            address: Cardano.PaymentAddress(OWN_ADDRESS),
            value: {
              coins: 2_000_000n,
              assets: new Map([[custodyStateNftId, 1n]]),
            },
          },
        ],
        fee: 200_000n,
      });

      const activity = derivePendingActivityFromCbor({
        serializedTx: buildTxCbor(core),
        accountId: ACCOUNT_ID,
        accountAddresses: [OWN_ADDRESS],
        accountUtxos: [],
      });

      expect(activity!.tokenBalanceChanges).toEqual(
        expect.arrayContaining([
          { tokenId: TokenId(custodyStateNftId), amount: BigNumber(1n) },
        ]),
      );
    });
  });
});
