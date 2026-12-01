import { Cardano } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

import { routeCip30Request } from '../src/dapp-connector/routing';

import { readCases, readFixture } from './support/read-cases';

describe('shared CIP-30 reads', () => {
  const context: Parameters<typeof routeCip30Request>[1] = {
    isAuthorized: true,
    networkId: 0,
    networkMagic: 1,
    data: {
      usedAddresses: [],
      unusedAddresses: [],
      changeAddress: readFixture.payment,
      rewardAddress: readFixture.reward,
      utxos: [],
    },
  };
  const request = (type: string, args?: unknown[]) => ({
    id: '',
    origin: '',
    type,
    args,
  });

  it.each([
    ['isEnabled', false],
    ['enable', undefined],
    ['getNetworkId', 0],
    ['getNetworkMagic', 1],
  ])('routes pre-authorization %s', (type, result) => {
    expect(
      routeCip30Request(request(String(type)), {
        ...context,
        isAuthorized: false,
      }),
    ).toEqual(
      type === 'enable' ? { kind: 'enable' } : { kind: 'response', result },
    );
  });

  it('routes authorization and effects without executing them', () => {
    expect(
      routeCip30Request(request('getBalance'), {
        ...context,
        isAuthorized: false,
      }),
    ).toEqual({ kind: 'error', code: -3, info: 'Authorization required' });
    expect(routeCip30Request(request('enable'), context)).toEqual({
      kind: 'response',
      result: true,
    });
    expect(
      routeCip30Request(request('signTx', ['abcd', true]), context),
    ).toEqual({ kind: 'signTx', txHex: 'abcd', partialSign: true });
    expect(
      routeCip30Request(request('signTx', ['abcd']), context),
    ).toMatchObject({ partialSign: false });
    expect(
      routeCip30Request(request('signData', ['aa', 'bb']), context),
    ).toEqual({ kind: 'signData', addrHex: 'aa', payloadHex: 'bb' });
    expect(routeCip30Request(request('submitTx', ['abcd']), context)).toEqual({
      kind: 'submitTx',
      signedTxCbor: 'abcd',
    });
  });

  it.each([false, true])(
    'routes governance keys with registration %s',
    isStakeKeyRegistered => {
      const keys = {
        ...context,
        cip95: { dRepKeyHex: 'aa', stakeKeyHex: 'bb', isStakeKeyRegistered },
      };
      expect(routeCip30Request(request('getPubDRepKey'), keys)).toEqual({
        kind: 'response',
        result: 'aa',
      });
      expect(
        routeCip30Request(request('getRegisteredPubStakeKeys'), keys),
      ).toEqual({
        kind: 'response',
        result: isStakeKeyRegistered ? ['bb'] : [],
      });
      expect(
        routeCip30Request(request('getUnregisteredPubStakeKeys'), keys),
      ).toEqual({
        kind: 'response',
        result: isStakeKeyRegistered ? [] : ['bb'],
      });
    },
  );

  it.each([
    'unknown',
    'getPubDRepKey',
    'getRegisteredPubStakeKeys',
    'getUnregisteredPubStakeKeys',
  ])('reports unavailable method %s', type => {
    expect(routeCip30Request(request(type), context)).toEqual({
      kind: 'error',
      code: -2,
      info: `Unsupported method: ${type}`,
    });
  });

  it('supports multiple reward accounts and does not mutate extension metadata', () => {
    expect(
      routeCip30Request(request('getRewardAddresses'), {
        ...context,
        data: { ...context.data, rewardAddresses: [] },
      }),
    ).toEqual({ kind: 'response', result: [] });
    const extensions = routeCip30Request(request('getExtensions'), context);
    if (extensions.kind !== 'response') throw new Error('Expected extensions');
    (extensions.result as { cip: number }[])[0].cip = 1;
    expect(routeCip30Request(request('getExtensions'), context)).toEqual({
      kind: 'response',
      result: [{ cip: 95 }, { cip: 142 }],
    });
  });

  it.each(readCases)('$name', ({ type, args, empty, expected }) => {
    const fixture = readFixture;
    expect(
      routeCip30Request(
        { id: '', origin: '', type, args },
        {
          isAuthorized: true,
          networkId: 0,
          networkMagic: 1,
          data: {
            changeAddress: fixture.payment,
            rewardAddress: fixture.reward,
            usedAddresses: empty ? [] : [fixture.payment, fixture.change],
            unusedAddresses: [fixture.unused, fixture.change],
            utxos: empty
              ? []
              : fixture.utxos.map(utxo => [
                  {
                    txId: Cardano.TransactionId(utxo.txId),
                    index: utxo.index,
                    address: Cardano.PaymentAddress(fixture.payment),
                  },
                  {
                    address: Cardano.PaymentAddress(fixture.payment),
                    value: {
                      coins: BigInt(utxo.lovelace),
                      ...(Object.keys(utxo.assets).length
                        ? {
                            assets: new Map([
                              [Cardano.AssetId(fixture.token), 3n],
                            ]),
                          }
                        : {}),
                    },
                  },
                ]),
          },
        },
      ),
    ).toEqual(expected);
  });
});
