# @causoryn/storage-sqlite

Persistent SQLite WAL and FTS5 storage implementing Ring 0 `GraphRepository` / `SymbolSearchStore` and the Living Wiki store without depending on `@causoryn/graph`.

## Agent Map

- **Onion Ring:** `Ring 2` — Persistence Infrastructure
- **Public Entrypoints:** `src/index.ts` (`@causoryn/storage-sqlite`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/domain/ports`, `better-sqlite3`, and Node.js built-ins.
- **Forbidden Dependencies:** `@causoryn/graph` and all other Ring 1 packages (`contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/adapter-*`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run packages/storage-sqlite/test`

### Key Modules

- `src/schema.ts`, `src/legacy-migration.ts` — Schema `user_version = 6` migrations, fail-closed `SchemaTooNewError` guard, WAL hardening, and pre-0.3.0 legacy DB migration.
- `src/sqlite-repository.ts`, `src/sqlite-{build-mutations,file-store,snapshot-read,workspace-summary}.ts` — Atomic `building` -> `ready`/`partial` publication, `file_facts` storage, `PRAGMA data_version`-guarded caching, and snapshot pruning.
- `src/sqlite-symbol-search.ts` — Parameterized FTS5 `symbol_fts` indexing and BM25-ranked symbol search.
- `src/build-lease.ts`, `src/sqlite-lease-store.ts` — PID-primary / TTL-secondary `build_leases` acquisition, heartbeats, and orphan-build recovery.
- `src/wiki-{schema,store,store-types,snapshot-reader,snapshot-writer,overlay-store,store-validation}.ts` — `SqliteWikiStore` (`wiki_*` tables, `wiki_fts`, and CAS annotation overlays: notes, aliases, orphan listing).
- `src/wiki-history-store.ts` — Retained-snapshot history for the wiki: retention pruning (20 snapshots), version listing, and the narrow incremental persist (`copyForwardWikiPageSections` copies a page's section rows with one SQL statement; links are copied one by one).
