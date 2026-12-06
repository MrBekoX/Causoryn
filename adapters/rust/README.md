# @causoryn/adapter-rust

Rust language adapter managing the `native/rust-worker` (`syn` 3) sidecar via locked Cargo builds, SHA-256 binary pinning, and NDJSON IPC with graceful L0/L1 fallback.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter (Sidecar)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-rust`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/sidecar-ipc`, and Node.js process/fs/crypto built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run adapters/rust/test`

### Key Modules

- `src/analyzer.ts`, `src/response-mapper.ts`, `src/node-span.ts`, `src/types.ts` — `analyzeRustWorkspace` orchestration, `createSnapshot` input mapping (no ID generation), and L0/L1 fallback.
- `src/worker-process.ts`, `src/worker-binary.ts` — Per-request `causoryn-rust-worker` execution over `@causoryn/sidecar-ipc` with 30s default timeout and 64 MiB response budget.
- `src/cargo.ts`, `src/cargo-{build,env,staged-build}.ts` — Isolated `cargo build --locked` from a trusted `cwd` (`CARGO_BUILD_RUSTC_WRAPPER=""`) into `~/.causoryn/cache/rust-worker-target` (or `CAUSORYN_RUST_TARGET_DIR`).
- `src/worker-integrity.ts`, `src/file-integrity.ts` — `.sha256.json` binary integrity pinning and verification before worker execution.
- Graph facts produced by `native/rust-worker` and mapped unchanged by `src/response-mapper.ts` (`capabilities.importEdges` is `true`; see `native/rust-worker/PROTOCOL.md`): `Test` nodes + `TESTS` edges for `#[test]`-style functions (the `Test` node replaces the function's `Function` node and is the only caller of its body; the `TESTS` edge keeps the resolution of the call), `IMPORTS` edges for `mod x;` and `use` paths, `IMPLEMENTS` (`impl Trait for Type`) and `INHERITS` (supertraits). Trait-dispatch resolution is not implemented, so most Rust `CALLS` and `TESTS` edges are `heuristic`; the import and hierarchy facts are emitted after `CALLS`/`ROUTES_TO`/`TESTS` and are dropped first, with a diagnostic, when the response budget is reached.
- Cyclomatic complexity (WP9c): every `Function`, `Method` and `Test` node with a body carries `attributes.cyclomatic` (integer `1 + decision points`, capped at 100000; a trait method without a default body has no key). Closures and `async` blocks are not nodes, so their decision points count toward the enclosing node. The adapter passes the attribute through unchanged; the analyzer version (and so the fingerprint segment `rust-worker@<version>`) is `0.2.0`. Rules: `native/rust-worker/PROTOCOL.md`, "Cyclomatic complexity".
