import { cborNetworkBindingRefusal } from '@lace-lib/core/dapp-connector/network-binding';
import { Cardano, Serialization } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

const TESTNET_ADDRESS =
  'addr_test1qp6l79jg5ahsrkfyrprs9eaaek0g0tfg3m4tln0vkmq29m8gnpz7wtsycpytk4tn3fe85fqhw7enll66ud9ex6yeu4wqtc5sdg';

const INPUT = { txId: Cardano.TransactionId('11'.repeat(32)), index: 0 };
const SUB_TRANSACTION_INPUT = {
  txId: Cardano.TransactionId('22'.repeat(32)),
  index: 0,
};

/** The stake credential of `TESTNET_ADDRESS`, as a reward account on `networkId`. */
const rewardAccountOn = (networkId: Cardano.NetworkId): Cardano.RewardAccount =>
  Cardano.RewardAddress.fromCredentials(
    networkId,
    Cardano.Address.fromBech32(TESTNET_ADDRESS).asBase()!.getStakeCredential(),
  )
    .toAddress()
    .toBech32() as Cardano.RewardAccount;

/** A sub transaction whose body carries `fields`. */
const subTransactionWith = (
  fields: Partial<Cardano.SubTransactionBody>,
): Partial<Cardano.TxBody> => ({
  subTransactions: [
    {
      body: { inputs: [SUB_TRANSACTION_INPUT], outputs: [], ...fields },
      witness: { signatures: new Map() },
    },
  ],
});

/** Where a transaction body can name the reward account of a coin amount. */
const ACCOUNT_AMOUNT_FIELDS: [
  string,
  (rewardAccount: Cardano.RewardAccount) => Partial<Cardano.TxBody>,
][] = [
  [
    'withdrawals (key 5)',
    stakeAddress => ({ withdrawals: [{ stakeAddress, quantity: 1n }] }),
  ],
  [
    'direct deposits (key 25)',
    stakeAddress => ({ directDeposits: [{ stakeAddress, quantity: 1n }] }),
  ],
  [
    "a sub transaction's withdrawals (key 5)",
    stakeAddress =>
      subTransactionWith({ withdrawals: [{ stakeAddress, quantity: 1n }] }),
  ],
  [
    "a sub transaction's direct deposits (key 25)",
    stakeAddress =>
      subTransactionWith({ directDeposits: [{ stakeAddress, quantity: 1n }] }),
  ],
];

/** A transaction paying `TESTNET_ADDRESS` that also carries `fields`. */
const txCborWith = (fields: Partial<Cardano.TxBody>): string =>
  Serialization.Transaction.fromCore({
    id: Cardano.TransactionId('0'.repeat(64)),
    body: {
      inputs: [INPUT],
      outputs: [
        {
          address: Cardano.PaymentAddress(TESTNET_ADDRESS),
          value: { coins: 1_000_000n },
        },
      ],
      fee: 200_000n,
      ...fields,
    },
    witness: { signatures: new Map() },
  }).toCbor();

describe('withdrawals and direct deposits bind a transaction to a network', () => {
  it.each(ACCOUNT_AMOUNT_FIELDS)(
    'refuses a mainnet reward account in %s while the wallet is on testnet',
    (_field, fields) => {
      expect(
        cborNetworkBindingRefusal(
          txCborWith(fields(rewardAccountOn(Cardano.NetworkId.Mainnet))),
          Cardano.NetworkId.Testnet,
        ),
      ).toBe('states-other-network');
    },
  );

  it.each(ACCOUNT_AMOUNT_FIELDS)(
    'accepts a testnet reward account in %s while the wallet is on testnet',
    (_field, fields) => {
      expect(
        cborNetworkBindingRefusal(
          txCborWith(fields(rewardAccountOn(Cardano.NetworkId.Testnet))),
          Cardano.NetworkId.Testnet,
        ),
      ).toBeNull();
    },
  );
});
