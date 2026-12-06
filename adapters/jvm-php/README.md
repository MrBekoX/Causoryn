# @causoryn/adapter-jvm-php

Java, Kotlin and PHP language adapters. All three share one host-side runner over a local, deterministic tree-sitter WebAssembly worker (`native/tree-sitter-worker`, code in `src/worker/**`). The runner starts the worker as a fresh Node child process per request, validates its answer and maps it to the snapshot input contract. It never creates ids or edges of its own.

## What the host side does

- **Entry points:** `analyzeJavaWorkspace`, `analyzeKotlinWorkspace`, `analyzePhpWorkspace` and `createTreeSitterAdapters()`, which returns the three `TreeSitterAdapterPort` objects the composition root hands to the indexing service.
- **Command line:** `process.execPath` (absolute, and only when `process.release.name` is `node`), then the V8 flags of the language (every language: `--max-semi-space-size`, 8 for Java and PHP and 4 for Kotlin; Kotlin also `--liftoff-only`), `--max-old-space-size=1024`, `--permission`, one `--allow-fs-read=<directory of the worker bundle>`, the bundle path and `--language <lang>`. The working directory is the bundle directory, `shell` is `false`, and the environment is an allowlist without `NODE_OPTIONS`. Source text and paths travel only over stdin.
- **Worker location:** an explicit `options.workerPath` wins; otherwise the packaged `tree-sitter-worker.mjs` next to the adapter code; otherwise the development build `native/tree-sitter-worker/dist/worker.mjs`. The assets directory is always `<bundle directory>/tree-sitter/`: the worker reads its runtime and grammar files from there and from nowhere else, so an `options.assetsDir` that is a different directory makes the worker unavailable instead of being ignored.
- **Fallback:** when the worker is unavailable (not found, not startable, crashed, timed out, protocol violation, grammar integrity failure) the result keeps one L0 `File` node per file with `attributes.sourceHash`, `state: "partial"`, `coverageRatio: 0`, `workerAvailable: false` and an explicit warning in `warnings` and on stderr.
- **Abort recovery:** when the worker answers `partial` with `abortedPath` (a wasm memory abort), the whole request is re-sent to a fresh process with that file in `skipPaths`, at most 3 times.
- **Request time:** `requestTimeoutMs(totalSourceBytes)` is `max(30 s, 20 s + bytes / 64 KiB per second)`. A configured value other than the port default is used as given.
- **Response mapping:** node and edge kinds, resolutions and edge endpoints are checked against the catalog, ids are never copied, and everything that is dropped is reported once in `warnings`.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter (Sidecar)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-jvm-php`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/sidecar-ipc`, `web-tree-sitter` (worker code only), and Node.js process/path built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`. The worker code under `src/worker/**` imports no `@causoryn/*` package at all.
- **Test Command:** `npx vitest run adapters/jvm-php/test`

The wire protocol between the host and the worker is documented in `native/tree-sitter-worker/PROTOCOL.md`.
