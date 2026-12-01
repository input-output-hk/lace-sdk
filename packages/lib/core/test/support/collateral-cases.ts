type Output = { coins: string; hasTokens?: true };
type Case = {
  name: string;
  reserved: Output[];
  available: Output[];
  requested?: string;
  expected: { pool: 'available' | 'reserved'; indices: number[] } | null;
};

export const collateralCases: Case[] = [
  { name: 'empty pools', reserved: [], available: [], expected: null },
  {
    name: 'default fallback accepts an 8 ADA output',
    reserved: [],
    available: [{ coins: '8000000' }],
    expected: { pool: 'available', indices: [0] },
  },
  {
    name: '5 ADA request accepts reserved 8 ADA',
    requested: '5000000',
    reserved: [{ coins: '8000000' }],
    available: [{ coins: '9000000' }],
    expected: { pool: 'reserved', indices: [0] },
  },
  {
    name: 'a 10 ADA request can use exactly 30 ADA in aggregate',
    requested: '10000000',
    reserved: [],
    available: [{ coins: '4000000' }, { coins: '26000000' }],
    expected: { pool: 'available', indices: [0, 1] },
  },
  {
    name: 'skip an oversized output and drop a prefix that would exceed 30 ADA',
    requested: '10000000',
    reserved: [],
    available: [
      { coins: '30000001' },
      { coins: '9000000' },
      { coins: '30000000' },
    ],
    expected: { pool: 'available', indices: [2] },
  },
  {
    name: 'an available output one lovelace over the automatic cap is ineligible',
    reserved: [],
    available: [{ coins: '30000001' }],
    expected: null,
  },
  {
    name: 'an explicitly reserved output is not subject to the automatic cap',
    reserved: [{ coins: '30000001' }],
    available: [],
    expected: { pool: 'reserved', indices: [0] },
  },
  {
    name: 'cap plus one rejects despite sufficient funds',
    requested: '10000001',
    reserved: [{ coins: '11000000' }],
    available: [{ coins: '9000000' }],
    expected: null,
  },
  {
    name: 'insufficient reserve falls back read-only',
    requested: '5000000',
    reserved: [{ coins: '2000000' }],
    available: [{ coins: '8000000' }],
    expected: { pool: 'available', indices: [0] },
  },
  {
    name: 'reserved first fit combines outputs',
    reserved: [
      { coins: '2000000' },
      { coins: '3000000' },
      { coins: '8000000' },
    ],
    available: [{ coins: '8000000' }],
    expected: { pool: 'reserved', indices: [0, 1] },
  },
  {
    name: 'token-bearing reserve falls back',
    reserved: [{ coins: '8000000', hasTokens: true }],
    available: [{ coins: '8000000' }],
    expected: { pool: 'available', indices: [0] },
  },
  {
    name: 'token-bearing available outputs are skipped',
    reserved: [],
    available: [
      { coins: '8000000', hasTokens: true },
      { coins: '2000000' },
      { coins: '3000000' },
    ],
    expected: { pool: 'available', indices: [1, 2] },
  },
  {
    name: 'insufficient pools reject independently',
    reserved: [{ coins: '2000000' }],
    available: [{ coins: '3000000' }],
    expected: null,
  },
  {
    name: 'smaller explicit request uses available output',
    requested: '1000000',
    reserved: [],
    available: [{ coins: '2000000' }],
    expected: { pool: 'available', indices: [0] },
  },
  {
    name: 'default request requires 5 ADA',
    reserved: [{ coins: '2000000' }],
    available: [],
    expected: null,
  },
];

export const expectedCollateralError = (requested?: string) =>
  requested === '10000001'
    ? { code: -1, info: 'Collateral request exceeds 10 ADA' }
    : { code: -2, info: 'Insufficient eligible pure-ADA collateral' };
