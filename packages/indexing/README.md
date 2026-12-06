# @causoryn/indexing

Adapter-free 5-language indexing coordinator handling workspace inventory, per-file `file_facts` early-cutoff incremental builds, `worker_threads` job management, build leases, and atomic snapshot publication.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core (Indexing Orchestration)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/indexing`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/domain/ports`, `@causoryn/graph`, `@causoryn/workspace`, `@causoryn/sidecar-ipc`, and Node.js worker/fs built-ins.
- **Forbidden Dependencies:** Concrete `@causoryn/adapter-*` packages (injected via `IndexingAdaptersPort`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run packages/indexing/test`

### Key Modules

- `src/index-service.ts`, `src/full-pipeline-{async,sync}.ts`, `src/adapter-dispatch.ts`, `src/graph-assembly.ts` — Multi-language pipeline execution and snapshot assembly over `IndexingAdaptersPort`.
- `src/contract-layer.ts` — Index-time contract layer (WP7b): after the language adapters it passes the inventory text of the spec files (`isContractSpecPath` from `@causoryn/domain/ports`) and of the language sources to the injected `ContractIndexingPort` and joins the returned contract nodes and `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` edges to the graph like another adapter's output. Diagnostics make the run `partial` (pathless ones are charged to the "contracts" language so the file-facts cache survives), notes become one warning line, raw detail goes to a bounded stderr logger. Wired into all four pipelines (sync/async full, async/TS incremental). `src/empty-language-run.ts` is the shared publish path of a workspace without any analyzable language source (its spec files still contribute contracts).
- `src/inventory.ts`, `src/inventory-planner.ts`, `src/ts-context.ts`, `src/fingerprint.ts` — Async file inventory (spec extensions count as index-relevant), config/change planning, and `fp4` analyzer fingerprinting (a sorted `derive=` segment, currently `contracts1`, is compared by `isFingerprintCurrent`).
- `src/file-facts.ts`, `src/incremental-{async,ts}.ts`, `src/interface-hash.ts`, `src/brace-tokenizer.ts` — Per-file `file_facts` caching, early-cutoff invalidation, and linear interface hashing.
- `src/job-manager.ts`, `src/job-{model,worker-runner}.ts`, `src/index-worker*.ts` — Background `worker_threads` execution, cancellation, and sidecar process cleanup.
- `src/build-lease.ts`, `src/build-lease-registry.ts`, `src/build-publisher.ts`, `src/watcher.ts` — Single-writer lease heartbeats, atomic snapshot publication, and debounced watcher.
