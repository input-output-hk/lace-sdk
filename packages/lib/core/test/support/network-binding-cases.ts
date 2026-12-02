import { Cardano, Serialization } from '@lace-lib/vendor';

const TESTNET_ADDRESS =
  'addr_test1qp6l79jg5ahsrkfyrprs9eaaek0g0tfg3m4tln0vkmq29m8gnpz7wtsycpytk4tn3fe85fqhw7enll66ud9ex6yeu4wqtc5sdg';

const INPUT = { txId: Cardano.TransactionId('00'.repeat(32)), index: 0 };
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

/** A balance interval asserted for the account behind `rewardAccount`. */
const intervalFor = (
  rewardAccount: Cardano.RewardAccount,
): Cardano.AccountBalanceIntervalEntry => ({
  rewardAccount,
  interval: { inclusiveLowerBound: 1n },
});

/**
 * Where a transaction body can name a reward account in a balance interval,
 * and whether a review can show the transaction. The subtransaction spends an
 * input no wallet can resolve, so its review is refused whatever it requires.
 */
const BALANCE_INTERVAL_FIELDS: [
  string,
  (rewardAccount: Cardano.RewardAccount) => Partial<Cardano.TxBody>,
  boolean,
][] = [
  [
    'account balance intervals (key 26)',
    rewardAccount => ({
      accountBalanceIntervals: [intervalFor(rewardAccount)],
    }),
    true,
  ],
  [
    'starting account balance intervals (key 27)',
    rewardAccount => ({
      startingAccountBalanceIntervals: [intervalFor(rewardAccount)],
    }),
    true,
  ],
  [
    "a sub transaction's account balance intervals (key 26)",
    rewardAccount => ({
      subTransactions: [
        {
          body: {
            inputs: [SUB_TRANSACTION_INPUT],
            outputs: [],
            accountBalanceIntervals: [intervalFor(rewardAccount)],
          },
          witness: { signatures: new Map() },
        },
      ],
    }),
    false,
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

const balanceIntervalCases = BALANCE_INTERVAL_FIELDS.flatMap(
  ([field, fields, reviewSupported]) =>
    [Cardano.NetworkId.Mainnet, Cardano.NetworkId.Testnet].map(networkId => ({
      name: `${field}, reward network ${networkId}`,
      txCbor: txCborWith(fields(rewardAccountOn(networkId))),
      walletNetworkId: Cardano.NetworkId.Testnet,
      reviewSupported,
      refusal:
        networkId === Cardano.NetworkId.Mainnet
          ? ('states-other-network' as const)
          : null,
      statedNetwork:
        networkId === Cardano.NetworkId.Mainnet ? ('mainnet' as const) : null,
    })),
);

export const networkBindingCases = [
  ...balanceIntervalCases,
  {
    name: 'same-network output reaches consent',
    txCbor: txCborWith({}),
    walletNetworkId: Cardano.NetworkId.Testnet,
    refusal: null,
    statedNetwork: null,
    reviewSupported: true,
  },
  {
    name: 'explicit same-network id reaches consent',
    txCbor: txCborWith({ networkId: Cardano.NetworkId.Testnet }),
    walletNetworkId: Cardano.NetworkId.Testnet,
    refusal: null,
    statedNetwork: null,
    reviewSupported: true,
  },
  {
    name: 'explicit mainnet id refuses a testnet output before consent',
    txCbor: txCborWith({ networkId: Cardano.NetworkId.Mainnet }),
    walletNetworkId: Cardano.NetworkId.Testnet,
    refusal: 'states-other-network' as const,
    statedNetwork: 'mainnet' as const,
    reviewSupported: true,
  },
];
