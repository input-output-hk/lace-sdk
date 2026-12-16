// Types for scripts/midnight-indexer-transport-plugin.mjs, which
// scripts/build.mjs runs under plain node, so the TS tests that import it
// type-check.

import type { Plugin } from 'esbuild';

export const midnightIndexerTransportPlugin: () => Plugin;
