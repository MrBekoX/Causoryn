# @causoryn/mcp-server

MCP `stdio` server, Zod-validated 10-field envelope protocol layer, vertical tool slices, and explicit Composition Root wiring concrete adapters, storage, and workspace I/O into Ring 1 services.

## Agent Map

- **Onion Ring:** `Ring 3` — Delivery & Explicit Composition Root
- **Public Entrypoints:** `src/index.ts` (`@causoryn/mcp-server`); bundle entries `src/stdio.ts`, `src/cli-stdio.ts`, and `src/index-worker-entry.ts`
- **Allowed Dependencies:** Ring 0, Ring 1, and Ring 2 `@causoryn/*` packages, `@modelcontextprotocol/sdk`, `better-sqlite3`, and `zod`.
- **Forbidden Dependencies:** Concrete `@causoryn/adapter-*` imports are strictly forbidden everywhere outside `src/composition/**` and `src/index-worker-entry.ts`; deep `@causoryn/*/{src,dist}/**` imports are forbidden everywhere.
- **Test Command:** `npx vitest run packages/mcp-server/test`

### Key Modules

- `src/composition/`, `src/index-worker-entry.ts` — Explicit Composition Root wiring all 5 language adapters, `GitReader`, `SourceRevisionReader`, `WikiArtifactWriter`, and worker-thread entry.
- `src/tools/{status,discover,preflight,verify,contracts,export,history,wiki}/` + `src/tools/shared/` — 8 vertical tool slices (11 `core` profile tools, 32 `full` profile tools) consuming application interfaces only.
- `src/server.ts`, `src/server-registrations-{core,workflow}.ts`, `src/tool-profile.ts`, `src/envelope.ts`, `src/errors.ts`, `src/schemas.ts`, `src/cursor.ts` — Tool registration, profile selection, 10-field envelope, 15 error codes, and pagination cursors.
- `src/tools/preflight/coverage-input.ts` — Server-side reader of the coverage reports a host names through `coverageReports` (`causoryn_derive_test_plan` and the full-profile `causoryn_preflight_change`): workspace-relative paths only, read through the workspace access policy and the descriptor-based bounded reader, absolute paths inside a report map under the canonical root or under a configured allow-root spelling that `authorizeRoot` resolves to exactly that root (`rootAliases`; nothing else is added), 8 MiB per report and a 16 MiB / 4,000,000-entry aggregate cap per call (one fixed warning when it truncates), existing error codes only, cancellation checked before each report. The pure `@causoryn/preflight` core parses the text; this module is the only place that touches the files. Details: `docs/en/tool-contracts.md` (Adding Coverage Reports to the Test Plan).
- `src/server-instructions.ts`, `src/call-limiter.ts`, `src/call-budgets.ts`, `src/call-scope.ts`, `src/tools/shared/{param-guard,cross-mode-guards,language-filter}.ts` — MCP `instructions` (profile-aware, deterministic), the server-wide call limiter (`CAUSORYN_MAX_CONCURRENT_CALLS`, `CAUSORYN_MAX_QUEUED_CALLS`, `CAUSORYN_QUEUE_WAIT_MS`, `CAUSORYN_CALL_BUDGET_MS`; saturation and budget expiry answer `LIMIT_EXCEEDED`), the per-tool call budgets (`src/call-budgets.ts`: the history tools get at least their own request time plus margin, wiki build and export get the hard maximum), the per-call `AbortSignal` scope that carries client cancellation to long operations, rejection of parameters that belong to another mode (`INVALID_ARGUMENT`), and the `UNSUPPORTED_LANGUAGE` filter check.
- `src/runtime/`, `src/runtime-cli.ts`, `src/context/`, `src/context.ts`, `src/stdio.ts`, `src/cli-stdio.ts` — Zero-config `--allow-cwd` / MCP `roots/list` binding, root safety, deferred indexing, `stdio` startup, call-limit settings (`src/runtime/call-limit-settings.ts`), `--watch` / `CAUSORYN_WATCH` settings (`src/runtime/live-watch-settings.ts`), and the opt-in live file watcher (`src/context/live-watch.ts`; it starts after the first snapshot is published and is reported as `liveWatch` in `causoryn_status`).
- `src/history/`, `src/ignore/`, `src/preflight-store.ts`, `src/trusted-history.ts`, `src/windows-data-acl.ts` — Git commit history analysis, ignore discovery, in-memory preflight store, and data-dir ACL checks.
