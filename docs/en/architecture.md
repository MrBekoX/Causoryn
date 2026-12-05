# Causoryn Architecture Overview (Code-Facing)

> **Language:** [Türkçe](../architecture.md) | **English** · [Documentation Hub](README.md)
>
> **Status:** reflects Causoryn 0.5.3 (pre-1.0; default `core` tool profile, one shared `graph.sqlite` per workspace, `worker_threads` indexing). Status columns follow the project honesty rule — nothing that does not work is called Done — and are cross-checked against [Implementation Status](implementation-status.md).
>
> **Scope:** the monorepo has **18 npm workspace packages** (`12 packages/*` + `5 adapters/*` + `1 integrations/zcode/causoryn`; **19 `package.json` manifests** including the monorepo root), the standalone `apps/visualizer`, 4 `native/*` language sidecars, root 4-host plugin marketplace manifests, 5 GitHub Actions workflows (`.github/workflows/{ci,release,security,codeql,scorecard}.yml`), `.github/dependabot.yml`, and `integrations/antigravity/causoryn`. The historical `v0.1.0` tag stays frozen at `4c9c188f`.

This page maps the packages in this repository to the architecture they implement: which package owns what, which way dependencies may point, how data flows from a workspace to an MCP response, and which build, determinism, and packaging contracts hold.

## End-to-End Pipeline

```text
Workspace Gateway (UNC/device pre-check + allowRoots + root-safety checks)
  -> File Inventory (collectInventoryAsync, ignore rules, size/binary filters)
  -> Language/Framework Adapters (TS/JS in-process; C#/Python/Go/Rust sidecars)
  -> Normalization & Symbol / Hierarchy (CHA) / Contract Resolution
  -> Unified Evidence Graph -> Immutable Snapshot (streaming SHA-256 ID)
  -> Published in the shared graph.sqlite (single writer via build_leases)
  -> Domain Queries & Verification -> MCP structuredContent (11-tool core profile)
  -> Host-selected model (external MCP client)
```

All analysis runs locally inside Causoryn with no LLM, embedding, or model dependency. The host coding agent is an external MCP client that reads the structured output ([No-LLM decision record](adr/ADR-002-no-llm.md)).

## Data Flow

1. **Startup and root authorization.** `causoryn mcp` (or the host plugin launcher) starts the stdio server. `--root <path>`, `--allow-cwd`, or MCP `roots/list` supply candidate roots; every root passes the Workspace Gateway, which rejects UNC/device paths lexically before any filesystem call. For `--allow-cwd` and `roots/list` candidates, `inspectProjectRootSafety` (`packages/mcp-server/src/runtime-cli.ts`) also rejects filesystem roots, `$HOME` and its ancestors, Causoryn data and plugin install directories, sensitive user directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.claude`, `~/.codex`, `~/.zcode`), and OS system directories.
2. **Storage selection.** With `--auto-data-dir` or `--data-dir` (both registered by `causoryn setup`), `buildWorkspaceAutoConfig` places one SQLite file per workspace at `<base>/workspaces/<slug>-<hash12>/graph.sqlite` plus an `exports/` directory, and sets both `storage.dataDbPath` and `wiki.dataDbPath` to that file. The base directory is `--data-dir` > `~/.causoryn` for every host; `ZCODE_PLUGIN_DATA` is used only as a fallback when `~/.causoryn` cannot be created or written. Directories are created with mode `0700` and must lie strictly outside the authorized roots. If an existing `graph.sqlite` was stamped by a newer schema than this build supports, it is never written; the server uses `graph.schema-<N>.sqlite` (N = this build's schema version) instead. When `graph.sqlite` does not exist yet, the newest valid legacy `graph-<client>.sqlite` from a release before 0.3.0 is copied into it once (read-only `quick_check` + online backup); the legacy files stay in place and `causoryn doctor` lists them. Without a declared `storage.dataDbPath`, the server uses the process-local `InMemoryGraphRepository`.
3. **Non-blocking first index.** The stdio entry point defers the first index (`deferAutoIndex`): `initialize` and `tools/list` answer immediately, and a background full index starts unless a published snapshot already exists. On a warm start (a published snapshot exists) tools answer from that snapshot immediately and a background incremental refresh picks up files edited while the server was not running. When the graph store is a SQLite file, `IndexJobManager` (`packages/indexing/src/job-manager.ts`) runs the job in a `worker_threads` worker (`index-worker-core.ts`, bundled as `dist/index-worker.mjs`); with the in-memory repository, or if the worker entry cannot be used, it runs the same pipeline in-process and asynchronously. Clients that send `_meta.progressToken` receive `notifications/progress`.
4. **Inventory and analysis.** `collectInventoryAsync` yields to the event loop every 64 entries. TypeScript/JavaScript run in-process; `.cs`, `.py`, `.go`, and `.rs` files are routed to their sidecar adapters, and all outputs merge into one snapshot. Shared pathless external or virtual nodes (for example `UnknownExternal`) are merged across analyzers; identity collisions between file-bound nodes are rejected.
5. **Incremental re-index.** `causoryn_status` with `action: "refresh"` (`mode: "incremental" | "full"`) queues a job. Incremental runs read per-file facts from `file_facts` (content hash, analyzer fingerprint, public-interface hash, imported paths, serialized nodes/edges/evidence). Only changed files, and their direct reverse dependents when the public interface changed, are re-analyzed (early cutoff); TypeScript reuses the previous `ts.Program` (`oldProgram`). When the invalidation cascade does not converge or cached facts are inconsistent, the run falls back to a full build. `tests/incremental-early-cutoff.test.ts` asserts that incremental snapshot IDs equal a clean full build.
6. **Publish.** A build starts as a `building` row that no reader can see, then transitions to `ready` or `partial` in one SQLite transaction. Publishing requires the workspace's `build_leases` row (`lease_id`, `owner_pid`, `host_label`, `hostname`, `owner_instance`, `heartbeat_at`, `expires_at`; default TTL 120 s, which only decides cross-host liveness because the same host is PID-primary and the build write phase can hold the SQLite write lock for tens of seconds), so two processes cannot publish to the same workspace concurrently. The heartbeat is renewed every 10 s from the main thread (also while the indexing worker thread is busy) and at every phase boundary. Liveness of a holder: on the same host, PID liveness is primary and the TTL secondary; a heartbeat older than the hard staleness ceiling (10 min, `CAUSORYN_LEASE_STALE_CEILING_MS`) always counts as dead, which also covers PID reuse; a holder on another host is judged by its TTL only. Async runs claim the lease before analysis; when a live peer holds it they wait (progress phase `waiting_for_peer`, up to `CAUSORYN_PEER_WAIT_TIMEOUT_MS`, default 15 min) and then reuse the peer's snapshot without re-analysis when the inputs match. The publish transaction takes the SQLite write lock up front (`BEGIN IMMEDIATE`). Job records report `status` (`queued`, `running`, `done`, `reused`, `failed`), `outcome` (`published`, `unchanged`, `reused_peer`, `peer_busy`, `failed`) and `published`; only a run that published a new snapshot is `done`. `recoverOrphanBuilds` marks `building` rows that are not owned by a live lease as `failed` (`orphan-build-recovered`) and deletes the stale lease. After a publish, `pruneOldSnapshots` keeps the newest 2 published snapshots (and the last 2 failed builds), deletes orphaned `symbol_fts` rows, and runs a best-effort WAL checkpoint.
7. **Query.** Tools other than `causoryn_status` wait up to `CAUSORYN_INDEX_WAIT_MS` (default 15000 ms; `0` means do not wait) for the first index. If it is still running they return `status: "partial"` with `data.status: "indexing"`, `jobId`, `progress`, and `retryAfterMs`. While a re-index runs, responses carry a `stale=true` warning and serve the latest published snapshot. Warm startup reads `getLatestSnapshotMeta` instead of hydrating the full graph.
8. **Respond.** Each tool returns the 10-field envelope (`schemaVersion: "2.0"`) as MCP `structuredContent`, including `coverage.tier` and per-language `coverage.byLanguage`. Errors use the fixed catalog of 15 codes (`packages/mcp-server/src/errors.ts`). See [MCP Tool Contracts](tool-contracts.md).
9. **Export.** `causoryn_export_documentation` writes only into authorized output directories (`output.allowedOutputDirs`, or the auto-configured `exports/` directory) through `OutputAccessPolicy.publishFile`: a temp file with a random name that the export creates exclusively itself (its identity checked against the descriptor before writing and before the rename), an atomic rename, and a target directory whose identity is re-checked up to the rename. Only that temp file is ever removed.

### MCP Surface: Tool Profiles and `outputSchema`

- **Profiles** (`packages/mcp-server/src/version.ts`): the default `core` profile registers 11 tools (`causoryn_status`, `causoryn_map_system`, `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_trace`, `causoryn_get_agent_context`, `causoryn_preflight_change`, `causoryn_verify_change`, `causoryn_contracts`, `causoryn_get_evidence`, `causoryn_export_documentation`). `wiki` adds the 7 `causoryn_wiki_*` tools; `history` adds `causoryn_compare_architecture` and `causoryn_architecture_timeline`; profiles combine with commas (`--tool-profile wiki,history`). `full` registers the 29 legacy tool names plus `causoryn_status`, `causoryn_trace`, and `causoryn_contracts` (32 tools); in `full`, superseded legacy tools carry `(Deprecated: use <replacement>)` in their description and a deprecation warning in the envelope.
- **Selection:** `--tool-profile <list>` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core`. Every supplied value is validated, including one that a higher-precedence source overrides; an invalid name stops the server at startup. The bare bundle entry (`dist/mcp-server.mjs`, `src/stdio.ts`) and `causoryn mcp` resolve these settings (and `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE`, `CAUSORYN_INDEX_WAIT_MS`) through the same resolver.
- **`outputSchema`** is omitted from `tools/list` by default (`--output-schema omit|full`, alias `--output-schema-profile`; env `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE`). In `omit` mode the server still parses every response envelope with the tool's Zod output schema before returning it. The core `tools/list` payload stays within a 15,000-character budget (`tests/mcp-tool-surface-budget.test.ts`).
- **Tool annotations:** every tool carries MCP `annotations` (`readOnlyHint`, `destructiveHint`).
- **`--client <id>`** is only a diagnostic label stored in `build_leases.host_label`; all hosts that open the same workspace share one `graph.sqlite` (earlier releases used per-host `graph-<client>.sqlite` files, which are migrated once as described in step 2).

### Visual Architecture Portals

`packages/graph` produces offline architecture artifacts through adaptive module projection, Tarjan SCC, and Sugiyama-style SVG layout. `view="architecture"` writes zero-JS `causoryn-architecture.html` (`default-src 'none'`); `view="interactive"` writes `causoryn-architecture-interactive.html` with a `script-src 'sha256-...'` CSP computed from the embedded script (no `'unsafe-inline'` script permission). Optional host-written `annotations` are validated against the schema, size budgets, and graph/projection IDs (`moduleId`, `nodeId`, `evidenceId`, `keyFiles`), collecting up to 25 errors per call under `INVALID_ARGUMENT` (`packages/graph/src/architecture-annotations.ts`). See [Prompting & Architecture Portals](prompting-and-architecture-portals.md).

## 4-Ring Onion Dependency & Distribution Diagram

```mermaid
flowchart TD
    subgraph R0["Ring 0 — Pure Domain & Port Contracts (zero Node.js I/O)"]
        DOM["packages/domain<br/>@causoryn/domain + @causoryn/domain/ports<br/>Zod schemas, branded types, port interfaces, streaming SHA-256 IDs"]
    end

    subgraph R1["Ring 1 — Pure Core: Query, Verification, Contracts, Wiki & Orchestration"]
        CON["packages/contracts<br/>OpenAPI / AsyncAPI / SQL / JSON Schema / Protobuf discovery & drift"]
        GR["packages/graph<br/>Traversal, impact, guard, GitReader port timeline, agent context, portals"]
        PRE["packages/preflight<br/>candidateOnly manifest + derive_test_plan"]
        VER["packages/verification<br/>verify_change core (4 checks, host_asserted tests)"]
        WIK["packages/wiki<br/>Living Wiki projection, 11 link kinds, WikiArtifactWriter port"]
        IDX["packages/indexing<br/>IndexService (IndexingAdaptersPort), IndexJobManager (worker_threads), file_facts, fp3"]
    end

    subgraph R2["Ring 2 — OS, IPC, Storage & Language Adapters"]
        WS["packages/workspace<br/>path-safety, WorkspaceAccessPolicy, OutputAccessPolicy<br/>@causoryn/workspace/{exec,security,git,io} single-source subpaths"]
        IPC["packages/sidecar-ipc<br/>NDJSON framing, executeSidecarAnalyze, shell:false, @causoryn/workspace/exec only"]
        SQL["packages/storage-sqlite<br/>SQLite WAL schema v6 (@causoryn/domain/ports only; zero graph dependency)"]
        TSA["adapters/typescript<br/>In-process TS/JS/CJS + workspaces + CHA INHERITS/IMPLEMENTS + Test"]
        CSA["adapters/csharp-roslyn<br/>↔ native/roslyn-worker (.NET 10 DLL, CHA, read-only NuGet)"]
        PYA["adapters/python<br/>↔ native/python-worker (python -I -B -X utf8, stdlib ast)"]
        GOA["adapters/go<br/>↔ native/go-worker (GOTOOLCHAIN=local, directory + go.mod keying)"]
        RSA["adapters/rust<br/>↔ native/rust-worker (syn 3, trusted Cargo cwd + SHA-256 pin)"]
    end

    subgraph R3["Ring 3 — Composition Root, MCP Protocol, CLI & 4-Host Distribution"]
        MCP["packages/mcp-server<br/>src/tools/* vertical slices + src/composition/ & src/index-worker-entry.ts (composition root)<br/>stdio transport, tool profiles (11 core / 32 full), 10-field envelope"]
        CLI["packages/causoryn<br/>self-contained bundled dist/index.js (dependencies: {})<br/>causoryn setup | doctor | mcp + plugin-mcp-launcher.mjs"]
        VIS["apps/visualizer<br/>Offline HTML+SVG viewer generator (strict CSP)"]
        HOSTS["4 Host Environments<br/>Antigravity · Claude Code · Codex · ZCode (GLM)"]
    end

    DOM --> CON & GR & PRE & VER & WIK & IDX & WS & SQL & TSA & CSA & PYA & GOA & RSA & VIS
    WS --> IPC
    IPC --> CSA & PYA & GOA & RSA & IDX
    WS --> IDX & MCP
    CON --> GR & PRE & VER & MCP
    GR --> PRE & VER & WIK & IDX & MCP
    SQL & TSA & CSA & PYA & GOA & RSA & IDX & PRE & VER & WIK --> MCP
    MCP --> CLI --> HOSTS
```

## Dependency Rules (Enforced Onion Boundaries)

These 4-ring Onion boundaries and zero-exemption gates (Waves 0–4 complete) are mechanically enforced by `eslint.config.js` (`no-restricted-imports`, `max-lines: 500` with `0` TS exemptions), `scripts/check-file-size.mjs` (`0` native exemptions across 37 production files in 4 native workers, `WAVE_3_ALLOWLIST = []`), and `.causoryn/architecture.rules.yaml` (`no-module-cycles` + ring rules, `0` baseline suppressions `suppressions: []` in `.causoryn/architecture.baseline.yaml`; the policy reports `0` findings on the repository's real import graph), permanently locked by `tests/architecture-guardrails.test.ts` and `tests/repo-architecture-policy.test.ts`:

1. **Ring 0 (`packages/domain`)** never imports any `@causoryn/*` package or Node.js built-in (`node:*`); it depends only on its own modules and `zod`, and publishes Ring 0 ports (`GraphRepository`, `SymbolSearchStore`, `GraphRepositoryError`, `GitReader`, `SourceRevisionReader`, `WikiArtifactWriter`, `ExecutableResolver`, `IndexingAdaptersPort`) and 4 branded types (`CanonicalRootPath`, `RelativePath`, `SnapshotId`, `WorkspaceId`) under `@causoryn/domain/ports`.
2. **Ring 1 pure core packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`)** never import `node:fs`, `node:fs/promises`, `node:child_process`, storage, or adapters, and never use dynamic `import()`/`require()`; OS/I/O capabilities are injected via Ring 0 ports. Ring 2 is reachable only through a closed list of exceptions: `graph/src/export.ts` and `contracts/src/discover.ts` → the `@causoryn/workspace` package root; `packages/indexing` → `@causoryn/workspace` and `@causoryn/sidecar-ipc`. `preflight`, `verification`, and `wiki` import no Ring 2 package. `packages/indexing` never imports concrete `@causoryn/adapter-*` packages directly (it consumes `IndexingAdaptersPort`).
3. **Ring 2 storage & infrastructure boundaries:** `packages/storage-sqlite` never imports `@causoryn/graph` (it implements `@causoryn/domain/ports` directly); `packages/sidecar-ipc` may only import `@causoryn/workspace/exec` among `@causoryn/*` packages; executable resolution, Windows ACL inspection, hardened read-only Git, and bounded I/O helpers are single-sourced under `@causoryn/workspace/{exec,security,git,io}`.
4. **Language adapters** implement fixed input/output snapshot contracts. If an adapter or sidecar crashes, times out, or its toolchain is missing, the engine keeps running and degrades that language to L0/L1 file provenance (`partial` + explicit `warnings` + `coverage.byLanguage`).
5. **Ring 3 Composition Root & Vertical Slices (`packages/mcp-server`):** concrete language adapters (`@causoryn/adapter-*`) are wired solely inside `packages/mcp-server/src/composition/**` and `packages/mcp-server/src/index-worker-entry.ts`; the `packages/mcp-server/src/tools/*` vertical slices (`contracts`, `discover`, `export`, `history`, `preflight`, `status`, `verify`, `wiki` + `shared`) and all non-composition modules consume application-level service interfaces only.
6. Visualization renders published graph JSON as-is and never invents edges or evidence.
7. Plugin skills (`skills/*/SKILL.md`) guide the host-selected model's workflow; they never select, route, or call models.
8. Workspaces are read-only: Causoryn writes only to its own data directory and to explicitly authorized export directories. Git access is read-only (`cat-file`, `ls-tree`, constrained `rev-parse`); `checkout`, `reset`, and `clean` cannot be reached.
9. `stdout` carries only MCP JSON-RPC frames; all logs go to `stderr`.
10. **500-line production file cap & Agent Maps:** TypeScript production sources (`packages/*/src/**/*.ts`, `adapters/*/src/**/*.ts`) and native sidecar sources (`native/{roslyn,python,go,rust}-worker`, 37 files) stay at `<= 500` non-blank, non-comment code lines (`0` TS `max-lines` exemptions, `0` native `check-file-size` exemptions; tests exempt). Every one of the 12 `packages/*` and 5 `adapters/*` directories (17 packages/adapters) ships a standardized Agent Map `README.md` documenting its ring, public entrypoints, key modules, dependency rules, and test command.

## Package & Directory Responsibility Map

| Package / Directory | Role | Status |
|---|---|---|
| `packages/domain` | Ring 0 pure core (zero Node.js I/O): graph and evidence contracts, Zod schemas, canonical JSON, deterministic SHA-256 IDs, streaming snapshot hash (`computeStreamingSnapshotId`), deep-frozen snapshots; 27 node kinds and 20 edge kinds (`graph-kinds.ts`) plus `@causoryn/domain/ports` port & branded-type contracts (`CanonicalRootPath`, `RelativePath`, `SnapshotId`, `WorkspaceId`; `GraphRepository`, `SymbolSearchStore`, `GraphRepositoryError`, `GitReader`, `SourceRevisionReader`, `WikiArtifactWriter`, `ExecutableResolver`, `IndexingAdaptersPort`) | Done |
| `packages/sidecar-ipc` | Ring 2 shared sidecar IPC core (imports only `@causoryn/workspace/exec`, zero external npm dependencies): line-delimited NDJSON framing, shared `executeSidecarAnalyze` worker lifecycle runner, per-request timeout, `responseMaxChars`/`stderrMaxChars` budgets (64 MiB each by default), `stdin` EPIPE suppression, `shell: false` + `windowsHide: true` on every spawn, rejection of an empty or NUL-containing `cwd`, `buildAllowlistedWorkerEnv`, `resolveCausorynAssetRoot`, and a per-thread registry of running sidecar processes (`registerSidecarProcess`, `terminateSidecarProcesses`) that `packages/indexing` uses to stop the sidecars of the history analysis worker and of index job workers with them | Done |
| `packages/workspace` | Ring 2 Workspace Gateway and single-source OS/I/O adapters: lexical `assertNotUncOrDevicePath` (`path-safety.ts`), trusted `allowRoots`, file inventory filters, zero-RegExp polynomial-time `ignore-matcher.ts`, symlink-escape rejection, binary/size filters (`DEFAULT_MAX_FILE_BYTES = 2_000_000`), `OutputAccessPolicy`; plus consolidated subpaths `@causoryn/workspace/exec` (absolute executable resolution), `@causoryn/workspace/security` (Windows DACL/SDDL policy), `@causoryn/workspace/git` (read-only `git-read.ts`, `git-repository-layout.ts`, `createGitReader`), and `@causoryn/workspace/io` (`source-revision.ts`, `wiki-artifact-writer.ts`, `safe-file-read.ts`) | Done |
| `packages/indexing` | Ring 1 adapter-free 5-language pipeline orchestration (`IndexingAdaptersPort` + `buildIndexedAdapters`, zero direct `@causoryn/adapter-*` imports), `collectInventoryAsync`, `IndexJobManager` with `worker_threads` execution and in-process fallback (sidecar processes a closed, crashed or finished worker still reports are killed from the main thread; `IndexJobManagerOptions.onWorkerReleased` reports the thread exit and the killed PIDs; `close()` sets a job's shared cancel flag, `IndexWorkerTaskInput.cancelFlag`, before it releases the build lease, and `IndexService` (`isCancelled` option) checks it inside the `BEGIN IMMEDIATE` write transactions of the file facts and of the publish, so a cancelled job writes no file facts and publishes nothing; such a job syncs the `files` table only inside the publish transaction, so one that does not publish leaves it unchanged), `file_facts` incremental planner with early cutoff (a worker diagnostic without a path, such as `RESPONSE_TRUNCATED`, keeps that adapter language's files out of the cache, the whole run's when it cannot be attributed; its comment-stripping tokenizer walks each regex-literal scan state at most once, so it stays linear), build-lease acquisition/heartbeat and orphan recovery, `fp3` analyzer fingerprint (`refpack=` records pack, version and target framework directory name, not an absolute path), `tsconfig`/`jsconfig`/`go.mod`/workspace `package.json` change detection, `symbol_fts` population | Partial: the in-process `WorkspaceWatcher` exists but is not exposed as an MCP tool; re-indexing is triggered through `causoryn_status` `action: "refresh"` |
| `packages/graph` | Ring 1 pure query and projection core (zero `node:fs`/`node:child_process`): snapshot queries, bounded traversal and cursor pagination, reverse-BFS impact (excludes `CONTAINS` by default, includes `INHERITS`/`IMPLEMENTS`), architecture guard (YAML policy DSL parsed with the linear duplicate-key check `parseYamlDocument` from `@causoryn/contracts`, Tarjan SCC), compare/timeline via injected `GitReader` port (`HEAD~N`/`HEAD^`), agent context with identifier/path tokenization over FTS5, evidence chains, multi-format export (`json`/`markdown`/`mermaid`/`html`/`snapshot`; `view: architecture\|interactive\|full`) | Done |
| `packages/storage-sqlite` | Ring 2 SQLite WAL + FTS5 persistence (decoupled from `@causoryn/graph`; implements `@causoryn/domain/ports`): `SqliteGraphRepository` (schema `user_version = 6`; `build_leases` with host/instance liveness, `file_facts`, `symbol_fts` ranked with `bm25`), `PRAGMA data_version`-guarded published-snapshot cache (`MAX_PUBLISHED_CACHE_ENTRIES = 1`), `getLatestSnapshotMeta`, `pruneOldSnapshots`, O(1) position counters for batched writes, and `SqliteWikiStore` (`wiki_*` tables, `wiki_fts`, annotation CAS) | Done |
| `packages/contracts` | Read-only contract discovery (OpenAPI, AsyncAPI, SQL DDL, JSON Schema, Protobuf) with parser quotas (1 MiB, depth, YAML alias cap), a projection work budget per spec document (`MAX_PROJECTION_WORK_UNITS`, linear duplicate-key YAML parsing) and static compatibility/drift classification | Partial: OpenAPI response schemas are discovered but response-schema drift is not classified; event-version rules are open |
| `packages/preflight` | Candidate-only Preflight Manifest (`candidateOnly: true`, never edits sources) + `derive_test_plan` (`direct` / `call-site` / `naming` signals; `preflightId` lookup) | Done for TS/JS `TESTS` edges; sidecar `TESTS` edges are not extracted yet |
| `packages/verification` | Pure `verify_change` engine: 4 checks (`architecture`, `graph-diff`, `test-plan`, optional `contracts`), 8-rule deterministic verdict chain, architecture rules read from the trusted Git `baseRef` (default `HEAD`; working-tree fallback emits `trustWarning`), caller-supplied test results recorded as `state: "host_asserted"` with `engineVerified: false` | Done (a `passed` test status relies on the caller's assertion, not on Causoryn running tests) |
| `packages/wiki` | Ring 1 Living Wiki projection (zero `node:fs`; exports via `WikiArtifactWriter` port): 11-kind typed link resolution, FTS5 search, incremental invalidation, CAS annotation overlay, offline Markdown + HTML export | Done; incremental publish still rebuilds link/FTS indexes from the full graph |
| `packages/mcp-server` | Ring 3 delivery, `src/tools/*` Vertical Slices (`contracts`, `discover`, `export`, `history`, `preflight`, `shared`, `status`, `verify`, `wiki`), and explicit Composition Root (`src/composition/` + `src/index-worker-entry.ts` wiring all 5 adapters, SQLite, and workspace I/O ports): `stdio` transport, Zod input validation with `.describe()` guidance, workspace authorization, deferred non-blocking startup, `--allow-cwd` + MCP `roots/list` + `--auto-data-dir`, persistent `storage.dataDbPath` or default `InMemoryGraphRepository`, tool profiles, `outputSchema` profile, `notifications/progress`, 10-field envelope + 15 error codes, bundle entry (`src/stdio.ts`) and worker entry (`src/index-worker-entry.ts`) | Done (`@modelcontextprotocol/sdk` 1.32.2, v1.x line) |
| `packages/causoryn` | Publishable CLI and plugin package (`causoryn`, `MIT`, `"dependencies": {}`): self-contained bundled CLI `dist/index.js` (zero `@causoryn/*` runtime imports), `causoryn mcp\|setup\|doctor`, `plugin-mcp-launcher.mjs`, staged `dist/mcp-server.mjs` + `dist/index-worker.mjs` + `mcp-server.mjs.LEGAL.txt` + vendored `better-sqlite3` + `dist/typescript-lib/lib*.d.ts` + 4 `native/` workers + 5 `skills/` (`architecture-blueprint`, `causoryn`, `map-system`, `preflight-change`, `verify-change`) + host manifests + `THIRD-PARTY-NOTICES.md` | Done |
| `adapters/typescript` | In-process TypeScript Compiler API + `TypeChecker`: TS and JS/CJS (`require`/`exports`/`module.exports`), in-root monorepo workspace package resolution, confined `tsconfig.json`/`jsconfig.json` loader, CHA `INHERITS`/`IMPLEMENTS`, `oldProgram` reuse, Express/Next.js L3 routes, BDD `Test`/`TESTS` | Done (cross-file Express receivers emit generic routes without the framework label) |
| `adapters/csharp-roslyn` + `native/roslyn-worker` | `dotnet exec` sidecar (worker `cwd`, `DOTNET_STARTUP_HOOKS=""`; 11 modular `<= 500`-line `.cs` sources): Roslyn `SemanticModel`, CHA `INHERITS`/`IMPLEMENTS`, bounded read-only NuGet reference discovery from `obj/project.assets.json`, ASP.NET Core controller and Minimal API routes; deterministic Release DLL with no `.pdb` or `.resources.dll` files | Done; missing .NET runtime degrades to L0/L1 |
| `adapters/python` + `native/python-worker` | `python -I -B -X utf8 worker.py` sidecar (pure stdlib `ast`, zero pip packages; `worker.py` + `causoryn_pyworker/` package, 8 modular `<= 500`-line files), decorator L3 routes | Done; same-module calls `verified`, imported symbols `heuristic` |
| `adapters/go` + `native/go-worker` | Go stdlib `go/parser` + `go/ast` sidecar (`GOTOOLCHAIN=local`, `GOWORK=off`, `GOPROXY=off`; packages keyed by directory, imports resolved through the `go.mod` module path; `cmd/worker` + `internal/analyze/`, 9 modular `<= 500`-line production files), `net/http` + gin/echo/chi L3 routes; `go run ./cmd/worker` or a prebuilt `CAUSORYN_GO_WORKER_BIN` | Done; `symbolResolution: false` (no `go/types`) |
| `adapters/rust` + `native/rust-worker` | `syn` 3 + `serde_json` sidecar (9 modular `<= 500`-line files including `src/analyzer/` submodules): `cargo build --locked` into `~/.causoryn/cache/rust-worker-target` (or `CAUSORYN_RUST_TARGET_DIR`) from a trusted `cwd` with `CARGO_BUILD_RUSTC_WRAPPER=""`, binary pinned by a `.sha256.json` side file, attribute-macro L3 routes | Done; `heuristic-heavy` (qualified-path matches are `heuristic`) |
| `apps/visualizer` | Zero-dependency offline HTML+SVG graph viewer generator (inline CSS/JS, strict CSP, resolution color coding, selection-to-evidence panel) | Partial: verified by DOM-level Vitest and static inspection; a real headless-browser run has not been executed |
| `integrations/zcode/causoryn` | ZCode developer plugin package: `.zcode-plugin/plugin.json` (`mcpServers` + `userConfig`), skills, dev marketplace (`.claude-plugin/marketplace.json`) | Partial: manifests validated by tests; a live ZCode GUI install has not been executed |
| `integrations/antigravity/causoryn` | Antigravity plugin directory: `plugin.json`, `mcp_config.json` (primary local loader config), `mcp.json` (portable manifest), `README.md`, and `build:bundle`-staged `scripts/mcp-server.mjs` + `scripts/index-worker.mjs` + vendored `better-sqlite3` | Partial: direct `stdio` handshake verified; `agy` CLI install/smoke NOT RUN |
| `scripts/` | `scripts/check-file-size.mjs` (500-line gate across 37 production files in 4 native workers, `0` exemptions), `scripts/secret-scan.mjs` (every tracked and untracked-not-ignored file; shared scanner `scripts/lib/leak-scan.mjs`), `scripts/generate-sbom.mjs` (CycloneDX 1.5 SBOM + `SHA256SUMS.txt`), `scripts/build-zcode-plugin.mjs` (ZCode release zip + ZCode marketplace manifest from the packed npm tarball), `scripts/export-public-tree.mjs` (clean public tree export with leak verification) | Done |
| `examples/fixture-*` (8 directories) | Deterministic fixtures: `ts-orders`, `ts-express`, `ts-nextjs`, `csharp-orders`, `contract-drift`, `python-app`, `go-app`, `rust-app` | Done |
| `tests/` | Integration, smoke, architecture guardrail and policy regression locks (`architecture-guardrails.test.ts`, `repo-architecture-policy.test.ts`), packaged-bundle security, toolchain isolation, benchmark, secret-scan, public export, SBOM/release workflow, distribution, and bilingual doc-parity suites | Done (`tests/bench-release` is excluded from the default run) |

Root distribution manifests: `marketplace.json`, `.claude-plugin/marketplace.json`, `.agents/plugins/marketplace.json`, `plugin.json` + `mcp_config.json`, `mcp.json`, `server.json`, and `skills/`.

Per-package Agent Maps: all 12 `packages/*/README.md` and 5 `adapters/*/README.md` files (17 total) summarize each package's Onion ring, public entrypoints, key module map, allowed/forbidden dependency rules, and focused Vitest command in a standardized format.

### Graph Insight Engines: Dead Code, Manifest vs Usage, Rename / Safe-Delete Preview

`packages/graph` contains three pure, I/O-free insight engines (library level; the MCP/CLI surface lands in a later work package): `findDeadCode` (`insights-dead-code*.ts`), `analyzeDependencyUsage` (`insights-dependencies.ts`, `insights-manifest-parse.ts`, `insights-dependency-names.ts`, `insights-toml.ts`) and `previewRename` / `previewSafeDelete` (`insights-refactor-*.ts`). Shared contract:

- **Linear and bounded:** one pass over edges with Map/Set indexes; options are validated by strict Zod schemas (default + hard ceiling: `maxResults` 100/500, `maxFindings` 200/1000, `maxSites` 500/2000); results carry `truncated` / `truncatedBy` / `limits` and are deterministic through explicit sort keys.
- **Honest confidence:** every candidate carries a `high`/`medium`/`low` confidence and a reason list. Language depth (TS/JS/C# semantic; Python lexical → at most `medium`; Go/Rust → `low`), missing `IMPORTS` edges, unknown package entry points, re-export reachability and unresolved dynamic call names lower it. Absence of an edge is evidence, not proof: known blind spots (type/JSX/value references, dynamic `import()` and computed `require()`, named imports) cap the confidence, and every candidate is clamped to its language's coverage row.
- **Dead code:** symbols and files with zero incoming usage edges (`CALLS`, `REFERENCES`, `IMPORTS`, `INHERITS`, `IMPLEMENTS`, `ROUTES_TO`, ...); package entry points (`package.json` `main`/`exports`/`bin`/`scripts`), route handlers, test code, `main`/`init`/dunder names and framework registrations are excluded. Items used only from tests are reported separately in `testOnly`.
- **Manifest vs usage:** manifests (`package.json`, `*.csproj`, `pyproject.toml`, `requirements*.txt`, `go.mod`, `Cargo.toml`) are passed in as text the caller already read (the graph package reads no files). Unused declarations, undeclared imports and unprovable mappings (`unknown`) are reported.
- **Preview:** rename / safe-delete are read-only; every reference site (file, line range, resolution label, confidence) is grouped per file, and name-only candidates are listed separately.
- **Hostile-input resilience (fix round 1):** manifest readers are linear scans (no regex backtracking; `insights-csproj.ts` for `*.csproj`); dependencies per manifest (5000), tag length, warnings and wildcard entry matches are capped. Every informational list is capped at 200 items and comes with its total (`rationaleCount`, `entryPoints.totals`, `candidateCount`, ...) plus `truncatedBy: "maxListedItems"`. Result truncation (`maxResults`/`maxFindings`/`maxSites`) never depends on edge-array order: collect and sort first, then slice. A wildcard entry-matching budget hit shows up as `truncatedBy: "wildcardBudget"` plus a rationale.
- **Reference blindness:** the real TypeScript adapter emits no `REFERENCES` edges, so when the graph has none, TS/JS dead-code confidence is capped at `medium` (with a reason and a coverage note). A PyPI distribution missing from the distribution-to-import-name table becomes `unknown`/`low` instead of `unused-declared`. `previewSafeDelete` answers `unsure` instead of `safe` when the declaring file is imported by other files or the language has weak analysis (Python, Go, Rust, unknown); `previewRename` reports the new `conflicting` status when the new name clashes in the same file or in importing files (the preview itself stays complete; `summary.conflicts` counts them).

## Unified Evidence & Knowledge Graph Contract

- **Node kinds (27):** `Workspace`, `Repository`, `Project`, `Module`, `Package`, `File`, `Namespace`, `Class`, `Interface`, `Type`, `Function`, `Method`, `Endpoint`, `Handler`, `Event`, `Topic`, `Queue`, `Database`, `Table`, `Column`, `ApiContract`, `EventContract`, `SchemaContract`, `ContractVersion`, `Test`, `Config`, `UnknownExternal` (`packages/domain/src/graph-kinds.ts`).
- **Edge kinds (20):** `CONTAINS`, `IMPORTS`, `DECLARES`, `CALLS`, `REFERENCES`, `IMPLEMENTS`, `INHERITS`, `INJECTS`, `ROUTES_TO`, `READS`, `WRITES`, `PUBLISHES`, `SUBSCRIBES`, `HANDLES`, `PRODUCES_CONTRACT`, `CONSUMES_CONTRACT`, `VALIDATES`, `TESTS`, `DEPENDS_ON`, `CONFIGURES`.
- **Resolution levels:** `verified | heuristic | unresolved`. `verified` means a static compiler/AST binding, never a runtime execution guarantee (see [5-Language Analyzers](language-analyzers.md)).
- **Evidence records** carry `relativePath`, `startLine`/`endLine`, `sourceHash`, `analyzerId`, `analyzerVersion`, and `rationale`; every `verified` edge needs at least one evidence item.
- **Invariants:** no dangling edges (unresolved targets become explicit `UnknownExternal` nodes; the SQLite schema enforces edge→node foreign keys); deep-frozen immutable snapshots; identical inputs give byte-identical graph JSON.

## Determinism Rules

1. **IDs are content-derived.** Node, edge, evidence, and snapshot IDs are SHA-256 over canonical JSON; wall-clock time never enters an ID. The snapshot ID is `snapshot:` + SHA-256 of `[workspaceId, revision.id, revision.sequence, configHash, analyzerFingerprint, contentHash]`.
2. **Streaming hash, same bytes.** `computeStreamingSnapshotId` feeds the canonical JSON of sorted edges, evidence, and nodes into an incremental SHA-256 one record at a time; the digest equals hashing the full canonical string, so IDs did not change when streaming was introduced.
3. **Incremental equals full.** An early-cutoff incremental build must produce the same snapshot ID as a clean full build of the same inputs (`tests/incremental-early-cutoff.test.ts`, `packages/indexing/test/job-manager.test.ts`).
4. **Stable ordering and cursors.** Results are sorted canonically; pagination cursors are opaque base64url records `{v:1,o:<int>}` (`packages/mcp-server/src/cursor.ts`).
5. **Analyzer and toolchain state are inputs.** The `fp3` `analyzerFingerprint` encodes adapter versions, loaded .NET reference packs, worker run status, and option hashes, so installing a missing toolchain produces a new snapshot. Internal analyzer versions stay at `0.1.0` while extraction semantics are unchanged, independent of the package version.
6. **Artifacts.** The same renderer, snapshot (including metadata), format, view, options, and validated annotations produce byte-identical architecture artifacts. New builds can change metadata such as `createdAt`, publication time, and revision; `requestId`, job progress, and latency are runtime state.
7. **Bundle.** Two `build:bundle` runs over the same sources produce the same `bundle-manifest.json`.

## Storage & Read-Only Workspace Isolation

SQLite + FTS5 via `better-sqlite3` 13.2.0 (bundled SQLite 3.54.1). Connection settings (`packages/storage-sqlite/src/sqlite-repository.ts`): `busy_timeout = 5000`, `journal_mode = WAL`, `foreign_keys = ON`, `synchronous = NORMAL`, `temp_store = MEMORY`, `cache_size = -16000`; new databases get `page_size = 4096` (SQLite's default page size) before the first table is created. Schema `user_version = 6` (`schema.ts`).

- **Graph tables:** `workspaces`, `files`, `file_facts`, `snapshots`, `build_leases`, `nodes`, `edges`, `evidence`, and the FTS5 table `symbol_fts` (`symbol`, `search_text`, `node_id`, `snapshot_sid`; default `detail=full`). Edge→evidence links are stored in `edges.evidence_ids_json` and checked at publish.
- **Wiki tables:** `wiki_snapshots`, `wiki_pages`, `wiki_page_sections`, `wiki_links`, `wiki_page_versions`, `wiki_annotations`, `wiki_aliases`, and FTS5 `wiki_fts` (`wiki-schema.ts`).
- **Indexes** cover `(snapshot_sid, kind)`, `(snapshot_sid, from_id)`, `(snapshot_sid, to_id)`, and `(snapshot_sid, relative_path)`; a partial unique index allows only one `building` row per workspace revision.
- **Migrations:** v1–v5 databases upgrade to v6 in one transaction (`symbol_fts` is rebuilt with the path + identifier tokenization; v5 added the nullable `build_leases.hostname` and `owner_instance` columns, and lease rows written by older builds are judged by their TTL only; v6 adds `workspaces.root_canonical`, and rows written before it are resolved once and then marked). A database with a newer `user_version` is refused (`storage/schema-too-new`) and never written.
- **Write boundaries:** Causoryn never writes into the analyzed workspace. Persistent graph and wiki database paths are validated outside authorized roots; automatic configuration also places `exports/` outside the workspace. An explicitly configured `output.allowedOutputDirs` is governed by its own allowlist. See [CLI & Configuration](cli-and-configuration.md).
- **SQL safety:** all external inputs are bound as prepared-statement parameters (`?`); DDL is static literal text.

## Packaging & Bundle Layout

`packages/mcp-server/scripts/build-bundle.mjs` uses `esbuild` with `better-sqlite3` kept external, because native `.node` addons cannot be inlined into an ESM file. The bundle is therefore a multi-file artifact, recorded in a **36-entry** `dist/bundle-manifest.json` that maps each file to its SHA-256:

```text
packages/mcp-server/dist/
  mcp-server.mjs                 # stdio server (entry: src/stdio.ts)
  index-worker.mjs               # worker_threads indexing entry (src/index-worker-entry.ts)
  mcp-server.mjs.LEGAL.txt       # third-party license notices extracted by esbuild
  bundle-manifest.json           # { files: { <path>: <sha256> } }, sorted keys
  node_modules/better-sqlite3/   # 33 files: LICENSE, package.json, lib/** (23 files),
                                 # prebuilds/{darwin,linux,linuxmusl,win32}-{arm64,x64}.node (8 files)
```

The same outputs are staged atomically into `integrations/antigravity/causoryn/scripts/`.

`packages/causoryn/scripts/build-package.mjs` assembles the npm package. It first checks that `SERVER_VERSION` and every manifest version agree, bundles `packages/causoryn/src/index.ts` into a self-contained `dist/index.js` with zero `@causoryn/*` runtime imports (preserving `"dependencies": {}`), stages the bare bundle artifacts (`index-worker.mjs`, `bundle-manifest.json`, vendored `better-sqlite3`), and then re-bundles `dist/mcp-server.mjs` from the zero-config CLI entry `src/cli-stdio.ts` (the bare bundle's `src/stdio.ts` entry expects a `CAUSORYN_CONFIG` JSON instead). It also stages TypeScript default library declarations (`dist/typescript-lib/lib*.d.ts`), the portable Release Roslyn runtime files (`native/roslyn-worker/`), Python/Go/Rust sidecar sources, the 5 `skills/`, host plugin manifests, `LICENSE`, `licenses/`, and a generated `THIRD-PARTY-NOTICES.md`. `verify-package-ready.mjs` (run before `npm pack`) checks that every staged manifest entry matches its SHA-256, that license notices are present, that published entry scripts are LF-only, and that the Roslyn binaries are clean (no user-profile paths, `.pdb` references, or `.resources.dll` files). The Rust worker ships as source only and is built locally on first use.

## CI/CD & Supply-Chain Workflows

Every GitHub Action is pinned to a 40-character commit SHA, and every Linux job runs `step-security/harden-runner` with `egress-policy: audit` (and `disable-sudo-and-containers: true` everywhere except the Scorecard job, whose Docker-based action needs the container runtime):

- **`.github/workflows/ci.yml`:** 3-OS merge gate (`ubuntu-latest`, `windows-latest`, Intel `macos-26-intel`; the nightly run and manual dispatch add an Apple Silicon `macos-26` leg) that installs all 5 language toolchains and runs `npm ci --ignore-scripts`, `npm audit --audit-level=high`, a locked deterministic Roslyn build (`-p:RestoreLockedMode=true`), `cargo build --locked`, typecheck, build, bundle, package build + `verify-package-ready.mjs`, lint, `npm run check:file-size`, `npm run secret-scan`, `node scripts/export-public-tree.mjs --verify-temp --ref HEAD`, and `npm test`.
- **`.github/workflows/release.yml`:** three jobs. `verify-and-test` (`contents: read`) checks the tag format, the tag/package version match, and `origin/main` ancestry, then runs the same build, lint, secret-scan, export, and test gates. `build-and-pack` (no tests) builds from a clean checkout, runs `verify-package-ready.mjs`, packs the tarball, builds the ZCode plugin zip and ZCode marketplace manifest from it (`scripts/build-zcode-plugin.mjs`), writes `SHA256SUMS.txt` and the CycloneDX 1.5 SBOM, and smoke-tests the packed tarball in an isolated prefix (CLI `--version`, `doctor --json`, MCP `initialize`). `publish` (`environment: release`, `id-token: write`, `attestations: write`) requires the downloaded `SHA256SUMS.txt` to be byte-for-byte identical (`cmp -s`) to the four-record list (tarball, SBOM, ZCode zip, ZCode marketplace) it rebuilds from the `build-and-pack` digest outputs and runs `sha256sum --strict -c` only on that locally generated list, attests build provenance, publishes with npm OIDC Trusted Publishing (`npm publish --provenance --access public`, `--tag next` for prereleases), and uploads the GitHub Release assets.
- **`.github/workflows/security.yml`:** `zizmor` workflow audit, PR `dependency-review` (high+ advisories and a copyleft license denylist), and a dependency audit (`npm audit --audit-level=high` + a fail-closed NuGet audit with `dotnet restore --locked-mode`).
- **`.github/workflows/codeql.yml`:** CodeQL for `javascript-typescript`, `python`, `csharp`, `actions`, and `go` (manual build of `native/go-worker`) with `security-extended` queries.
- **`.github/workflows/scorecard.yml`:** OpenSSF Scorecard with SARIF upload to code scanning.
- **`.github/dependabot.yml`:** weekly grouped updates for npm (root workspace), Cargo (`/native/rust-worker`), NuGet (`/native/roslyn-worker`), and GitHub Actions, with a 7-day cooldown (`semver-major-days: 14` on package ecosystems). The Python and Go workers use only their standard libraries.

## Technology Stack (Locked Versions)

| Domain | Choice | Locked in repository |
|---|---|---|
| Core runtime | TypeScript strict, Node.js | TypeScript `5.9.3`, Node.js `>= 24` |
| MCP protocol | Official `@modelcontextprotocol/sdk` | `^1.32.2` (v1.x line, `packages/mcp-server`) |
| Bundling | Multi-file deterministic ESM bundle | `esbuild` `^0.28.2` (`better-sqlite3` external) |
| Validation | Zod + JSON Schema | `zod` `^4` |
| TypeScript analysis | In-process TypeScript Compiler API | `adapters/typescript` + bundled `dist/typescript-lib/lib*.d.ts` |
| Sidecars | C# Roslyn, Python `ast`, Go `go/parser`, Rust `syn` 3 | `native/{roslyn,python,go,rust}-worker` + `adapters/*` + `packages/sidecar-ipc`; Roslyn `Microsoft.CodeAnalysis.CSharp` `5.12.0` on `net10.0` |
| Graph & wiki store | SQLite + FTS5, WAL | `better-sqlite3` `^13.2.0` (SQLite 3.54.1) |
| Git | Read-only CLI | `packages/workspace/src/git/git-read.ts` (`execFile`, `shell: false`, absolute `git` path, allowlist `cat-file`/`ls-tree`/constrained `rev-parse`, plus internal `--version` and read-only `config` probes) |
| Testing | Vitest + golden fixtures + MCP stdio integration | `vitest` `5.1.0` |
| Linting | `typescript-eslint` recommended | `eslint` `^10.15.0` + `typescript-eslint` `^8.73.0` |

TypeScript `5.9.3` is pinned because `typescript-eslint` requires `typescript >=4.8.4 <6.1.0`.

## Build, Typecheck, Test & Security Gate Contract

- `npm run test` -> Vitest across `packages/*/test`, `adapters/*/test`, `integrations/**`, and `tests/**`, **excluding `tests/bench-release/**`** (wall-clock latency measurements, not a correctness gate).
- `npm run bench` -> runs `tests/bench-release/` only (`vitest.bench.config.ts`); `CAUSORYN_BENCH_WRITE_DOCS=1 npm run bench` refreshes the benchmark docs.
- `npm run build` -> `tsc -b` over the root `tsconfig.json`, which has **17** direct project references: 12 packages (`domain`, `sidecar-ipc`, `workspace`, `contracts`, `graph`, `preflight`, `verification`, `indexing`, `storage-sqlite`, `mcp-server`, `causoryn`, `wiki`) and 5 adapters (`typescript`, `csharp-roslyn`, `rust`, `python`, `go`).
- `npm run build:bundle --workspace packages/mcp-server` -> `dist/mcp-server.mjs`, `dist/index-worker.mjs`, `dist/mcp-server.mjs.LEGAL.txt`, vendored `better-sqlite3`, `dist/bundle-manifest.json`, and the staged Antigravity `scripts/` copy.
- `npm run build:package` (`--workspace packages/causoryn`) + `node packages/causoryn/scripts/verify-package-ready.mjs` -> stage and verify the publishable package.
- `npm run typecheck` -> `tsc -p tsconfig.typecheck.json` (`noEmit` over `packages/*` and `adapters/*` sources and tests, `tests/**`, `integrations/*/causoryn/test`, `apps/*/src`, and the Vitest configs).
- `npm run lint` -> ESLint flat config (`typescript-eslint` recommended, 4-ring `no-restricted-imports`, deep-import ban, and `max-lines: 500` with `0` TS exemptions; no `"max-lines": "off"` overrides).
- `npm run check:file-size` -> `node scripts/check-file-size.mjs` checks all 37 production files across the 4 native workers against the 500-code-line limit with `0` exemptions (`WAVE_3_ALLOWLIST = []`); locked together with `.causoryn/architecture.rules.yaml` and `.causoryn/architecture.baseline.yaml` (`suppressions: []`, `0` suppressions) by `tests/architecture-guardrails.test.ts` and `tests/repo-architecture-policy.test.ts`.
- `npm run secret-scan` -> `node scripts/secret-scan.mjs` scans every tracked and untracked-not-ignored file (at least the 13 directory roots and 13 root text files) for credentials, API tokens, personal emails, and local user-profile paths; it exits `1` on any match or missing root.
- Module resolution is `NodeNext`: relative TypeScript imports use explicit `.js` specifiers.

## Related Documentation

- [5-Minute Quickstart Tutorial](tutorial-5-minutes.md) · [Documentation Hub](README.md) · [Bilingual Project Overview (TR · EN)](../project-overview.tr-en.md)
- [Prompting & Architecture Portals Guide](prompting-and-architecture-portals.md)
- [CLI & Configuration Reference](cli-and-configuration.md) · [5-Language Analyzers & Sidecar Protocol](language-analyzers.md)
- [MCP Tool Contracts](tool-contracts.md) · [Living Wiki Specification](wiki-spec.md)
- [Host Compatibility Matrix](compatibility-matrix.md) · [Security Audit](security-pass.md) · [Benchmarks](benchmarks.md)
- [Implementation Status](implementation-status.md) · [No-LLM decision record](adr/ADR-002-no-llm.md)
