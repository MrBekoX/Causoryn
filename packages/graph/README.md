# @causoryn/graph

Pure snapshot query, traversal, architecture guard, impact/flow analysis, git timeline, agent-context ranking, and offline visual architecture export core.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/graph`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/domain/ports`, `@causoryn/contracts`, `@causoryn/workspace`, `yaml`, `zod`, and `node:crypto`.
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, deep `@causoryn/*/{src,dist}/**`, and direct `node:fs` / `node:child_process`.
- **Test Command:** `npx vitest run packages/graph/test`

### Key Modules

- `src/memory-repository.ts`, `src/memory-repository-summary.ts` — Reference `InMemoryGraphRepository` implementing Ring 0 `GraphRepository`.
- `src/impact.ts`, `src/business-flow.ts`, `src/evidence-chain.ts`, `src/onboarding.ts` — Reverse-BFS impact, business-flow tracing, evidence chains, and onboarding summaries.
- `src/guard.ts`, `src/guard-policy-schema.ts` — Architecture policy DSL evaluation (`no-cycles` Tarjan SCC and `forbidden-dependency` rules with baseline suppressions).
- `src/compare.ts`, `src/timeline*.ts` — Revision diffing with rename detection and sampled git history timelines over the injected `GitReader` port.
- `src/agent-context*.ts` — Budget-bounded code localization across tokenization, FTS5 BM25, graph proximity, and contract legs.
- `src/export.ts`, `src/architecture-{projection,layout,annotations,export}*.ts` — Multi-format docs (`json`, `markdown`, `mermaid`, `html`, `snapshot`), Sugiyama SVG layout, strict-CSP interactive portals, and fail-closed annotations.
