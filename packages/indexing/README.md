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
- `src/module-layer.ts`, `src/module-layer-assembly.ts`, `src/package-manifests.ts`, `src/layer-paths.ts` — Language-neutral derived Package/Module layer (`layer-paths.ts` holds the shared path and ordering helpers): manifest detection from the inventory, `Package → Module → File` `CONTAINS`, and `Module → Module` `DEPENDS_ON` (weakest label, capped evidence, plus a source-less derivation record naming the folded kinds) folded from adapter `IMPORTS`/`CALLS`, with value-ordered caps (including at most 20 listed manifest paths per package); a directory whose name is only whitespace is left out and reported as a truncation, and the layer is derived before the run's write transaction opens. `IndexServiceOptions.moduleLayer: false` (internal; the history analysis of a commit sets it) builds a run without the layer, so the layer's own limits cannot change that run's state or warnings; an adapter node of a layer kind without a source file is refused (`graph-assembly.ts`).
- `src/inventory.ts`, `src/inventory-planner.ts`, `src/ts-context.ts`, `src/fingerprint.ts` — Async file inventory, config/change planning, and `fp4` analyzer fingerprinting (including the `derive=modules1` derived-layer segment).
- `src/file-facts.ts`, `src/incremental-{async,ts}.ts`, `src/interface-hash.ts`, `src/brace-tokenizer.ts` — Per-file `file_facts` caching, early-cutoff invalidation, and linear interface hashing.
- `src/job-manager.ts`, `src/job-{model,worker-runner}.ts`, `src/index-worker*.ts` — Background `worker_threads` execution, cancellation, and sidecar process cleanup.
- `src/build-lease.ts`, `src/build-lease-registry.ts`, `src/build-publisher.ts`, `src/watcher.ts` — Single-writer lease heartbeats, atomic snapshot publication, and debounced watcher.
