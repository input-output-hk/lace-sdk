// esbuild plugin that makes the Midnight indexer client offer the standard
// `graphql-transport-ws` subprotocol before `graphql-transport-ws+deflate`,
// and makes the SDK comment that names the order match it.
// Blockfrost accepts the compressed protocol but closes the subscription
// before it acknowledges, while the standard protocol works. A server that
// prefers compression can still select it from the second place, and the
// client still inflates its frames.
//
// The rewrite is reviewed against one SDK build only: another package version
// or a changed source fails the build until the order is requalified. The
// standalone extension applies the same rewrite behind the same guard in
// apps/lace-extension/webpack/midnight-indexer-transport-loader.js.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const REVIEWED_VERSION = '2.0.1';
const REVIEWED_SOURCE_SHA256 =
  '00ea9d9235cfc36ed01f72cf67befbdf6b0df0b952fac0463312c8fa6253c54d';
const DEFLATE_FIRST =
  '[GRAPHQL_TRANSPORT_WS_DEFLATE, GRAPHQL_TRANSPORT_WS_PROTOCOL]';
const STANDARD_FIRST =
  '[GRAPHQL_TRANSPORT_WS_PROTOCOL, GRAPHQL_TRANSPORT_WS_DEFLATE]';
const DEFLATE_FIRST_NOTE = 'replaced with the deflate + standard pair.';
const STANDARD_FIRST_NOTE = 'replaced with the standard + deflate pair.';

export const midnightIndexerTransportPlugin = () => ({
  name: 'midnight-indexer-transport',
  setup(build) {
    build.onLoad(
      {
        filter:
          /[\\/]@midnightntwrk[\\/]wallet-sdk-indexer-client[\\/]dist[\\/]effect[\\/]DeflateWebSocket\.js$/,
      },
      async ({ path }) => {
        const manifest = resolve(path, '../../../package.json');
        const [source, manifestText] = await Promise.all([
          readFile(path, 'utf8'),
          readFile(manifest, 'utf8'),
        ]);
        const { version } = JSON.parse(manifestText);
        const hash = createHash('sha256').update(source).digest('hex');
        if (version !== REVIEWED_VERSION || hash !== REVIEWED_SOURCE_SHA256) {
          throw new Error(
            'Requalify the Midnight indexer transport protocol order: ' +
              `@midnightntwrk/wallet-sdk-indexer-client ${version} with ` +
              `DeflateWebSocket.js sha256 ${hash} is not the reviewed ` +
              `${REVIEWED_VERSION} build.`,
          );
        }
        return {
          contents: source
            .replace(DEFLATE_FIRST, STANDARD_FIRST)
            .replace(DEFLATE_FIRST_NOTE, STANDARD_FIRST_NOTE),
          loader: 'js',
          watchFiles: [manifest],
        };
      },
    );
  },
});
