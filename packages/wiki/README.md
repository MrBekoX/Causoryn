# @causoryn/wiki

Pure Living Wiki projection engine transforming `GraphSnapshot` data into deterministic 12-category wiki snapshots, typed links, FTS5 search queries, incremental diffs, and offline exports.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/wiki`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/domain/ports`, `@causoryn/contracts`, `zod`, and `node:buffer`.
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, `@causoryn/workspace`, `@causoryn/sidecar-ipc`, deep `@causoryn/*/{src,dist}/**`, direct `node:fs` / `node:child_process` / `node:module`, dynamic `import()`, and `require()`.
- **Test Command:** `npx vitest run packages/wiki/test`

### Key Modules

- `src/projection.ts`, `src/projection-{context,plan,sections}.ts`, `src/taxonomy.ts` — Deterministic graph-to-wiki projection across 12 root categories and canonical content hashing (`src/content-hash.ts`).
- `src/projection-contract-sections.ts` — The Events & Integrations, Data & Schemas and Contracts & Policies root lists and child-page sections built from indexed contract nodes and `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` edges (rows and contract pages capped, heuristic rows labelled, nothing invented for a graph without contracts).
- `src/links.ts`, `src/overlay.ts` — 11-kind typed link resolution, backlink/broken-link diagnostics, and CAS annotation overlays.
- `src/incremental.ts`, `src/incremental-{diff,integrity}.ts`, `src/coverage-delta.ts`, `src/contract-changes.ts` — Incremental graph diffing, coverage deltas, and contract change tracking.
- `src/search-{query,ranking,cursor,schema,store,filters}.ts` — Escaped multi-field FTS5 query compilation, ranking, paginated search store interface, and the `kinds` / `scope` / `resolution` / page-id result filters (section evidence paths are read once per snapshot).
- `src/extras.ts`, `src/extras-sections.ts` — Host-supplied projection extras (business flows, onboarding, timeline, policy pages) validated by Zod with fixed size limits, a text sanitiser, and a digest that becomes part of the WikiSnapshot id; the section renderers for those pages.
- `src/rename-detection.ts` — Deterministic page rename candidates between two snapshots (stored as heuristic aliases, never verified).
- `src/export.ts`, `src/schema.ts`, `src/errors.ts` — Strict-CSP offline HTML/Markdown export via the injected `WikiArtifactWriter` port and Zod schemas.
