# @causoryn/adapter-jvm-php

Java, Kotlin and PHP language adapters. All three share one host-side runner over a local tree-sitter WebAssembly worker (`native/tree-sitter-worker`). The runner is not part of this skeleton yet; for now the package only carries the analyzer ids and the version.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter (Sidecar)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-jvm-php`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/sidecar-ipc`, `web-tree-sitter` (worker code only), and Node.js process/path built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`. The worker code under `src/worker/**` imports no `@causoryn/*` package at all.
- **Test Command:** `npx vitest run adapters/jvm-php/test`

The wire protocol between the host and the worker is documented in `native/tree-sitter-worker/PROTOCOL.md`.
