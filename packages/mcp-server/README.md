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
- `src/runtime/`, `src/runtime-cli.ts`, `src/context/`, `src/context.ts`, `src/stdio.ts`, `src/cli-stdio.ts` — Zero-config `--allow-cwd` / MCP `roots/list` binding, root safety, deferred indexing, and `stdio` startup.
- `src/history/`, `src/ignore/`, `src/preflight-store.ts`, `src/trusted-history.ts`, `src/windows-data-acl.ts` — Git commit history analysis, ignore discovery, in-memory preflight store, and data-dir ACL checks.
- `scripts/build-bundle.mjs` — Bare bundle build (`dist/mcp-server.mjs`, `dist/index-worker.mjs`, vendored `better-sqlite3`, 36-entry manifest, staged Antigravity copy) plus `dist/typescript-lib/` (default `lib*.d.ts`, shared `scripts/lib/stage-typescript-lib.mjs`) so the bundle reaches `state: "ready"` outside the monorepo; covered by `test/bundle.test.ts`.
