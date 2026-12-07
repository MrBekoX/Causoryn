# @causoryn/adapter-jvm-php

Java, Kotlin and PHP language adapters. All three share one host-side runner over a local, deterministic tree-sitter WebAssembly worker (`native/tree-sitter-worker`, code in `src/worker/**`). The runner starts the worker as a fresh Node child process per request, validates its answer and maps it to the snapshot input contract. It never creates ids or edges of its own.

## What the host side does

- **Entry points:** `analyzeJavaWorkspace`, `analyzeKotlinWorkspace`, `analyzePhpWorkspace` and `createTreeSitterAdapters()`, which returns the three `TreeSitterAdapterPort` objects the composition root hands to the indexing service.
- **Command line:** `process.execPath` (absolute, and only when `process.release.name` is `node`), then the V8 flags of the language (every language: `--max-semi-space-size`, 8 for Java and PHP and 4 for Kotlin; Kotlin also `--liftoff-only`), `--max-old-space-size=1024`, `--optimize-for-size` (every language), `--permission`, one `--allow-fs-read=<directory of the worker bundle>`, the bundle path and `--language <lang>`. The working directory is the bundle directory, `shell` is `false`, and the environment is an allowlist without `NODE_OPTIONS`. Source text and paths travel only over stdin.
- **Worker location:** an explicit `options.workerPath` wins; otherwise the packaged `tree-sitter-worker.mjs` next to the adapter code; otherwise the development build `native/tree-sitter-worker/dist/worker.mjs`. The assets directory is always `<bundle directory>/tree-sitter/`: the worker reads its runtime and grammar files from there and from nowhere else, so an `options.assetsDir` that is a different directory makes the worker unavailable instead of being ignored.
- **Fallback:** when the worker is unavailable (not found, not startable, crashed, timed out, protocol violation, grammar integrity failure) the result keeps one L0 `File` node per file with `attributes.sourceHash`, `state: "partial"`, `coverageRatio: 0`, `workerAvailable: false` and an explicit warning in `warnings` and on stderr.
- **Per-file rules:** the host applies the worker's file rules before it builds the request, because the worker rejects the whole request when one file breaks one. A file whose path has control, format, line-separator or paragraph-separator characters, a path over 4,096 UTF-8 bytes, or content over 2,000,000 bytes is not sent: it keeps its L0 `File` node and gets one warning (invisible characters escaped, the path cut at 200 characters, at most 20 path lines plus one line that counts the rest), the run is `partial` and the other files are analyzed. `src/request-rules.ts` holds the copies of the rules; a test keeps them equal to the worker's.
- **Abort recovery:** when the worker answers `partial` with `abortedPath` (a wasm memory abort), the whole request is re-sent to a fresh process with that file in `skipPaths`, at most 3 times.
- **Request time:** `requestTimeoutMs(totalSourceBytes)` is `max(30 s, 20 s + bytes / 64 KiB per second)`. A configured value other than the port default is used as given.
- **Request deadline:** every request carries `deadlineMs`, `requestDeadlineMs(requestTimeout)`: the request time minus a reserve for serializing and sending the response (the larger of 5 s and 20 % of it, but the worker always keeps at least half of the request time). The worker uses it to answer `partial` before the host's kill: files it could not finish carry `REQUEST_DEADLINE_EXCEEDED`. A file whose parse outlasts its own time budget (5 s plus 1 ms per 64 bytes) carries `PARSE_TIME_EXCEEDED`. Neither code starts a restart; both reach the result as `partial` with the diagnostics, which the indexing service turns into warnings. These are the only two places where the output depends on the clock; the tick budget stays the clock-free guard.
- **Response mapping:** node and edge kinds, resolutions and edge endpoints are checked against the catalog, ids are never copied, and everything that is dropped is reported once in `warnings`.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter (Sidecar)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-jvm-php`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/sidecar-ipc`, `web-tree-sitter` (worker code only), and Node.js process/path built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`. The worker code under `src/worker/**` imports no `@causoryn/*` package at all.
- **Test Command:** `npx vitest run adapters/jvm-php/test`

The wire protocol between the host and the worker is documented in `native/tree-sitter-worker/PROTOCOL.md`.
