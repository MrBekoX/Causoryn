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
