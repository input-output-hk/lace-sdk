import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { midnightIndexerTransportPlugin } from '../scripts/midnight-indexer-transport-plugin.mjs';

const root = path.resolve(__dirname, '../../../..');
const sdkRelativeSource =
  'node_modules/@midnightntwrk/wallet-sdk-indexer-client/dist/effect/DeflateWebSocket.js';
const sdkSource = path.join(root, sdkRelativeSource);
const original = readFileSync(sdkSource, 'utf8');
const standard = 'graphql-transport-ws';
const compressed = 'graphql-transport-ws+deflate';
const directory = mkdtempSync(path.join(tmpdir(), 'lace-vendor-indexer-'));

type DeflateWebSocket = {
  readonly protocol: string;
  readonly readyState: number;
  onmessage: ((event: MessageEvent) => void) | null;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
};

type MakeSocket = (base: typeof Peer) => new (url: string) => DeflateWebSocket;

const transport: { makeDeflateWebSocket?: MakeSocket } = {};

const makeSocket: MakeSocket = base => {
  if (!transport.makeDeflateWebSocket) {
    throw new Error('The transport bundle was not built');
  }
  return transport.makeDeflateWebSocket(base);
};

class Peer {
  public static selected: Peer;
  public static policy: 'compressed' | 'first' | 'standard' = 'first';
  public protocol: string;
  public readyState = 1;
  public binaryType = '';
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  public send = vi.fn();
  public close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = 3;
  });

  public constructor(readonly url: string, readonly protocols: string[]) {
    Peer.selected = this;
    this.protocol =
      Peer.policy === 'first'
        ? protocols[0]
        : protocols.find(
            value =>
              value === (Peer.policy === 'compressed' ? compressed : standard),
          )!;
  }
}

const buildCopy = async (version: string, source: string) => {
  const copy = path.join(
    mkdtempSync(path.join(directory, 'copy-')),
    sdkRelativeSource,
  );
  mkdirSync(path.dirname(copy), { recursive: true });
  writeFileSync(copy, source);
  writeFileSync(
    path.resolve(copy, '../../../package.json'),
    JSON.stringify({ version }),
  );
  return build({
    entryPoints: [copy],
    write: false,
    logLevel: 'silent',
    plugins: [midnightIndexerTransportPlugin()],
  });
};

beforeAll(async () => {
  const outfile = path.join(directory, 'transport.cjs');
  await build({
    entryPoints: [sdkSource],
    outfile,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    logLevel: 'silent',
    plugins: [midnightIndexerTransportPlugin()],
  });
  const load = createRequire(import.meta.url);
  transport.makeDeflateWebSocket = (
    load(outfile) as typeof transport
  ).makeDeflateWebSocket;
}, 30_000);

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('vendored Midnight indexer transport', () => {
  it('receives an ack and a subscription event when the peer selects the first offered protocol', () => {
    Peer.policy = 'first';
    const socket = new (makeSocket(Peer))(
      'wss://indexer.example/api/v0?project_id=test',
    );
    const peer = Peer.selected;
    expect(socket.protocol).toBe(standard);
    expect(peer.url).toBe('wss://indexer.example/api/v0?project_id=test');
    expect(peer.protocols).toEqual([standard, compressed]);
    const received: string[] = [];
    socket.onmessage = event => received.push(event.data as string);
    socket.send('{"type":"connection_init"}');
    expect(peer.send).toHaveBeenCalledWith('{"type":"connection_init"}');
    peer.onmessage?.(
      new MessageEvent('message', { data: '{"type":"connection_ack"}' }),
    );
    peer.onmessage?.(
      new MessageEvent('message', {
        data: '{"type":"next","id":"1","payload":{"data":{"dustLedgerEvents":{"id":1}}}}',
      }),
    );
    expect(
      received.map(data => (JSON.parse(data) as { type: string }).type),
    ).toEqual(['connection_ack', 'next']);
  });

  it('still inflates frames when the server prefers compression', () => {
    Peer.policy = 'compressed';
    const socket = new (makeSocket(Peer))('wss://indexer.example');
    expect(socket.protocol).toBe(compressed);
    expect(Peer.selected.binaryType).toBe('arraybuffer');
    const receive = vi.fn();
    socket.onmessage = receive;
    const text = JSON.stringify({
      type: 'next',
      payload: { data: 'x'.repeat(512) },
    });
    const bytes = Uint8Array.from(deflateSync(text));
    Peer.selected.onmessage?.(
      new MessageEvent('message', { data: bytes.buffer }),
    );
    expect((receive.mock.calls[0][0] as MessageEvent).data).toBe(text);
  });

  it('passes text through for a standard-only server and forwards lifecycle and cleanup', () => {
    Peer.policy = 'standard';
    const socket = new (makeSocket(Peer))('wss://indexer.example');
    expect(socket.protocol).toBe(standard);
    const receive = vi.fn();
    const open = vi.fn();
    const close = vi.fn();
    const error = vi.fn();
    socket.onmessage = receive;
    socket.onopen = open;
    socket.onclose = close;
    socket.onerror = error;
    const message = new MessageEvent('message', { data: '{"type":"ping"}' });
    Peer.selected.onmessage?.(message);
    Peer.selected.onopen?.();
    Peer.selected.onerror?.();
    Peer.selected.onclose?.();
    expect(receive).toHaveBeenCalledWith(message);
    expect(open).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    socket.close(1000, 'test complete');
    expect(Peer.selected.close).toHaveBeenCalledWith(1000, 'test complete');
    expect(socket.readyState).toBe(3);
    socket.onmessage = null;
    expect(Peer.selected.onmessage).toBeNull();
  });

  it('leaves a corrupt binary frame for graphql-ws to reject', () => {
    Peer.policy = 'compressed';
    const socket = new (makeSocket(Peer))('wss://indexer.example');
    const receive = vi.fn();
    socket.onmessage = receive;
    const event = new MessageEvent('message', {
      data: new Uint8Array([1, 2, 3]).buffer,
    });
    Peer.selected.onmessage?.(event);
    expect(receive).toHaveBeenCalledWith(event);
  });

  it('does not modify the installed SDK source', () => {
    expect(readFileSync(sdkSource, 'utf8')).toBe(original);
    expect(original).toContain(
      '[GRAPHQL_TRANSPORT_WS_DEFLATE, GRAPHQL_TRANSPORT_WS_PROTOCOL]',
    );
  });

  it('refuses a changed source of the reviewed version', async () => {
    await expect(buildCopy('2.0.1', `${original}\n`)).rejects.toThrow(
      'Requalify',
    );
  });

  it.each(['2.0.0-rc.2', '2.0.0', '2.0.2'])(
    'refuses SDK %s even when its source is identical',
    async version => {
      await expect(buildCopy(version, original)).rejects.toThrow('Requalify');
    },
  );

  it('accepts a copy of the reviewed version and source', async () => {
    const { outputFiles } = await buildCopy('2.0.1', original);
    expect(outputFiles[0].text).toContain(
      '[GRAPHQL_TRANSPORT_WS_PROTOCOL, GRAPHQL_TRANSPORT_WS_DEFLATE]',
    );
    expect(outputFiles[0].text).toContain('the standard + deflate pair');
    expect(outputFiles[0].text).not.toContain('the deflate + standard pair');
  });
});
