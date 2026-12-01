import { Cardano, Serialization } from '@lace-lib/vendor';

import { CIP30_EXTENSIONS } from './extensions';
import { selectCovering } from './utxo-selection';

export type Cip30WalletData = {
  usedAddresses: string[];
  unusedAddresses: string[];
  changeAddress: string;
  rewardAddress: string;
  rewardAddresses?: string[];
  utxos: Cardano.Utxo[];
};

export type Cip30Request = {
  id: string;
  type: string;
  args?: unknown[];
  origin: string;
  dapp?: { name?: string; iconUrl?: string };
};

export type Cip30Outcome =
  | { kind: 'enable' }
  | { kind: 'error'; code: number; info: string; maxSize?: number }
  | { kind: 'response'; result: unknown }
  | { kind: 'signData'; addrHex: string; payloadHex: string }
  | { kind: 'signTx'; txHex: string; partialSign: boolean }
  | { kind: 'submitTx'; signedTxCbor: string };

export const serializeAddress = (bech32: string): string =>
  Cardano.Address.fromBech32(bech32).toBytes();

const serializeUtxo = (utxo: Cardano.Utxo): string =>
  Serialization.TransactionUnspentOutput.fromCore(utxo).toCbor();

const totalValue = (utxos: Cardano.Utxo[]): Cardano.Value => {
  let coins = 0n;
  const assets = new Map<Cardano.AssetId, bigint>();
  for (const [, output] of utxos) {
    coins += output.value.coins;
    for (const [id, quantity] of output.value.assets ?? [])
      assets.set(id, (assets.get(id) ?? 0n) + quantity);
  }
  return { assets: assets.size > 0 ? assets : undefined, coins };
};

const parseValueArgument = (argument: unknown): Cardano.Value | undefined => {
  if (argument === undefined || argument === null || argument === '')
    return undefined;
  if (typeof argument !== 'string') throw new Error('could not parse Value');
  return Serialization.Value.fromCbor(Serialization.TxCBOR(argument)).toCore();
};

const response = (result: unknown): Cip30Outcome => ({
  kind: 'response',
  result,
});
const valueOf = ([, output]: Cardano.Utxo): Cardano.Value => output.value;

type Pagination = { page: number; limit: number };

const isPagination = (value: unknown): value is Pagination =>
  typeof value === 'object' &&
  value !== null &&
  'page' in value &&
  typeof value.page === 'number' &&
  Number.isSafeInteger(value.page) &&
  value.page >= 0 &&
  'limit' in value &&
  typeof value.limit === 'number' &&
  Number.isSafeInteger(value.limit) &&
  value.limit > 0 &&
  Number.isSafeInteger(value.page * value.limit);

/** Pagination follows amount selection. Page zero can read an empty set. */
const pageResponse = <T>(
  items: T[],
  pagination: unknown,
  {
    encode,
    reportBoundary,
  }: { encode: (item: T) => string; reportBoundary?: boolean },
): Cip30Outcome => {
  if (pagination === undefined || pagination === null)
    return response(items.map(encode));
  if (!isPagination(pagination))
    return { kind: 'error', code: -1, info: 'Invalid pagination' };
  const { page, limit } = pagination;
  if (page > 0 && page * limit >= items.length)
    return {
      kind: 'error',
      code: -1,
      info: 'Page outside available results',
      ...(reportBoundary ? { maxSize: items.length } : {}),
    };
  return response(items.slice(page * limit, (page + 1) * limit).map(encode));
};

/** Pure routing over a host-supplied snapshot. Grants, readiness and effects stay with the host. */
export const routeCip30Request = (
  request: Cip30Request,
  context: {
    isAuthorized: boolean;
    networkId: number;
    networkMagic: number;
    data: Cip30WalletData;
    cip95?: {
      dRepKeyHex: string;
      stakeKeyHex: string;
      isStakeKeyRegistered: boolean;
    };
  },
): Cip30Outcome => {
  const { type } = request;
  const args = request.args ?? [];
  const { isAuthorized, networkId, networkMagic, data, cip95 } = context;
  switch (type) {
    case 'isEnabled':
      return response(isAuthorized);
    case 'enable':
      return isAuthorized ? response(true) : { kind: 'enable' };
    case 'getNetworkId':
      return response(networkId);
    case 'getNetworkMagic':
      return response(networkMagic);
    case 'getExtensions':
      return response(CIP30_EXTENSIONS.map(extension => ({ ...extension })));
  }
  if (!isAuthorized)
    return { kind: 'error', code: -3, info: 'Authorization required' };
  switch (type) {
    case 'getBalance':
      return response(
        Serialization.Value.fromCore(totalValue(data.utxos)).toCbor(),
      );
    case 'getUtxos': {
      let required: Cardano.Value | undefined;
      try {
        required = parseValueArgument(args[0]);
      } catch {
        return { kind: 'error', code: -1, info: 'could not parse Value' };
      }
      const selected = required
        ? selectCovering(data.utxos, required, valueOf)
        : data.utxos;
      if (!selected) return response(null);
      return pageResponse(selected, args[1], {
        encode: serializeUtxo,
        reportBoundary: true,
      });
    }
    case 'getUsedAddresses':
      return pageResponse(data.usedAddresses, args[0], {
        encode: serializeAddress,
      });
    case 'getUnusedAddresses':
      return response(data.unusedAddresses.slice(0, 1).map(serializeAddress));
    case 'getChangeAddress':
      return response(serializeAddress(data.changeAddress));
    case 'getRewardAddresses':
      return response(
        (data.rewardAddresses ?? [data.rewardAddress]).map(serializeAddress),
      );
    case 'signTx':
      return {
        kind: 'signTx',
        partialSign: Boolean(args[1]),
        txHex: String(args[0]),
      };
    case 'signData':
      return {
        kind: 'signData',
        addrHex: String(args[0]),
        payloadHex: String(args[1]),
      };
    case 'submitTx':
      return { kind: 'submitTx', signedTxCbor: String(args[0]) };
    case 'getPubDRepKey':
      if (cip95) return response(cip95.dRepKeyHex);
      break;
    case 'getRegisteredPubStakeKeys':
      if (cip95)
        return response(cip95.isStakeKeyRegistered ? [cip95.stakeKeyHex] : []);
      break;
    case 'getUnregisteredPubStakeKeys':
      if (cip95)
        return response(cip95.isStakeKeyRegistered ? [] : [cip95.stakeKeyHex]);
      break;
  }
  return { kind: 'error', code: -2, info: `Unsupported method: ${type}` };
};
