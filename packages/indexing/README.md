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
- `src/inventory.ts`, `src/inventory-planner.ts`, `src/ts-context.ts`, `src/fingerprint.ts` — Async file inventory, config/change planning, and `fp3` analyzer fingerprinting.
- `src/build-inputs.ts` — Opt-in `buildInputs` of a commit analysis (project/build files of the analyzed commit routed to the C# and TypeScript adapters instead of the working tree) and the `build inputs:` note channel of the inventory-analysis result.
- `src/file-facts.ts`, `src/incremental-{async,ts}.ts`, `src/interface-hash.ts`, `src/brace-tokenizer.ts` — Per-file `file_facts` caching, early-cutoff invalidation, and linear interface hashing.
- `src/job-manager.ts`, `src/job-{model,worker-runner}.ts`, `src/index-worker*.ts` — Background `worker_threads` execution, cancellation, and sidecar process cleanup.
- `src/build-lease.ts`, `src/build-lease-registry.ts`, `src/build-publisher.ts`, `src/watcher.ts` — Single-writer lease heartbeats, atomic snapshot publication, and debounced watcher.
