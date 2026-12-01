const paymentHex = `60${'11'.repeat(28)}`;
const changeHex = `60${'22'.repeat(28)}`;
const rewardHex = `e0${'33'.repeat(28)}`;
const unusedHex = `60${'44'.repeat(28)}`;
const policy = 'bb'.repeat(28);
const token = `${policy}74657374`;
const firstValue = `821a004c4b40a1581c${policy}a1447465737403`;
const output = (txId: string, index: number, value: string) =>
  `82825820${txId}0${index}82581d${paymentHex}${value}`;
const first = output('aa'.repeat(32), 0, firstValue);
const second = output('cc'.repeat(32), 1, '1a001e8480');

export const readFixture = {
  payment: 'addr_test1vqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygxrcya6',
  change: 'addr_test1vq3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygswahgq5',
  reward: 'stake_test1uqenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvc9n6u70',
  unused: 'addr_test1vpzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3q5drxww',
  token,
  utxos: [
    {
      txId: 'aa'.repeat(32),
      index: 0,
      lovelace: '5000000',
      assets: { [token]: '3' },
    },
    { txId: 'cc'.repeat(32), index: 1, lovelace: '2000000', assets: {} },
  ],
};

// This catalogue crosses the shell's isolated dependency boundary, so it contains data only.
type ReadOutcome =
  | { kind: 'error'; code: number; info: string; maxSize?: number }
  | { kind: 'response'; result: unknown };

type ReadCase = {
  name: string;
  type: string;
  args?: unknown[];
  empty?: boolean;
  expected: ReadOutcome;
};
const response = (result: unknown): ReadOutcome => ({
  kind: 'response',
  result,
});
const pageError = (maxSize: number): ReadOutcome => ({
  kind: 'error',
  code: -1,
  info: 'Page outside available results',
  maxSize,
});

export const readCases: ReadCase[] = [
  {
    name: 'balance keeps coins and native assets',
    type: 'getBalance',
    expected: response(`821a006acfc0a1581c${policy}a1447465737403`),
  },
  {
    name: 'empty balance is a bare coin',
    type: 'getBalance',
    empty: true,
    expected: response('00'),
  },
  {
    name: 'outputs retain their wire bytes',
    type: 'getUtxos',
    expected: response([first, second]),
  },
  {
    name: 'an empty wallet returns an empty list',
    type: 'getUtxos',
    empty: true,
    expected: response([]),
  },
  {
    name: 'blank amount leaves outputs unfiltered',
    type: 'getUtxos',
    args: [''],
    expected: response([first, second]),
  },
  {
    name: 'amount stops at the covering prefix',
    type: 'getUtxos',
    args: ['1a002dc6c0'],
    expected: response([first]),
  },
  {
    name: 'unattainable amount returns null',
    type: 'getUtxos',
    args: ['1a01312d00'],
    expected: response(null),
  },
  {
    name: 'native assets participate in coverage',
    type: 'getUtxos',
    args: [`8200a1581c${policy}a1447465737404`],
    expected: response(null),
  },
  {
    name: 'amount filtering precedes pagination',
    type: 'getUtxos',
    args: ['1a002dc6c0', { page: 1, limit: 1 }],
    expected: pageError(1),
  },
  {
    name: 'second output page',
    type: 'getUtxos',
    args: [undefined, { page: 1, limit: 1 }],
    expected: response([second]),
  },
  {
    name: 'out of range output page',
    type: 'getUtxos',
    args: [undefined, { page: 2, limit: 1 }],
    expected: pageError(2),
  },
  {
    name: 'empty page zero',
    type: 'getUtxos',
    empty: true,
    args: [undefined, { page: 0, limit: 1 }],
    expected: response([]),
  },
  {
    name: 'empty page one',
    type: 'getUtxos',
    empty: true,
    args: [undefined, { page: 1, limit: 1 }],
    expected: pageError(0),
  },
  {
    name: 'used addresses include both roles',
    type: 'getUsedAddresses',
    expected: response([paymentHex, changeHex]),
  },
  {
    name: 'used history does not invent primary use',
    type: 'getUsedAddresses',
    empty: true,
    expected: response([]),
  },
  {
    name: 'used addresses paginate',
    type: 'getUsedAddresses',
    args: [{ page: 1, limit: 1 }],
    expected: response([changeHex]),
  },
  {
    name: 'unused addresses disclose one receive address',
    type: 'getUnusedAddresses',
    expected: response([unusedHex]),
  },
  {
    name: 'change address uses raw bytes',
    type: 'getChangeAddress',
    expected: response(paymentHex),
  },
  {
    name: 'reward addresses use raw bytes',
    type: 'getRewardAddresses',
    expected: response([rewardHex]),
  },
  { name: 'network id', type: 'getNetworkId', expected: response(0) },
  { name: 'network magic', type: 'getNetworkMagic', expected: response(1) },
  {
    name: 'implemented extensions',
    type: 'getExtensions',
    expected: response([{ cip: 95 }, { cip: 142 }]),
  },
  ...['not-cbor', 12, false, 'ff'].map(amount => ({
    name: `invalid amount ${String(amount)}`,
    type: 'getUtxos',
    args: [amount],
    expected: {
      kind: 'error' as const,
      code: -1,
      info: 'could not parse Value',
    },
  })),
  ...[
    { page: -1, limit: 1 },
    { page: 0.5, limit: 1 },
    { page: 0, limit: 0 },
    { page: 0, limit: -1 },
    { page: 0 },
    { page: 1, limit: Number.MAX_SAFE_INTEGER },
    { page: NaN, limit: 1 },
  ].map(pagination => ({
    name: `invalid pagination ${JSON.stringify(pagination)}`,
    type: 'getUsedAddresses',
    args: [pagination],
    expected: {
      kind: 'error' as const,
      code: -1,
      info:
        pagination.page === 1
          ? 'Page outside available results'
          : 'Invalid pagination',
    },
  })),
];

export const injectedReadCases: ReadCase[] = [
  ...readCases,
  {
    name: 'over-cap collateral explains the request limit',
    type: 'getCollateral',
    empty: true,
    args: [{ amount: '1a00989681' }],
    expected: {
      kind: 'error',
      code: -1,
      info: 'Collateral request exceeds 10 ADA',
    },
  },
  {
    name: 'unattainable collateral explains the shortfall',
    type: 'getCollateral',
    empty: true,
    args: [{ amount: '01' }],
    expected: {
      kind: 'error',
      code: -2,
      info: 'Insufficient eligible pure-ADA collateral',
    },
  },
];
