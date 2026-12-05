# @causoryn/graph

Pure snapshot query, traversal, architecture guard, impact/flow analysis, git timeline, agent-context ranking, and offline visual architecture export core.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/graph`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/domain/ports`, `@causoryn/contracts`, `yaml`, `zod`, and `node:crypto`; `@causoryn/workspace` (package root only) in `src/export.ts` only — a documented ADR-014 §1a exception.
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, `@causoryn/sidecar-ipc`, `@causoryn/workspace` outside `src/export.ts` (and its subpaths everywhere), deep `@causoryn/*/{src,dist}/**`, direct `node:fs` / `node:child_process` / `node:module`, dynamic `import()`, and `require()`.
- **Test Command:** `npx vitest run packages/graph/test`

### Key Modules

- `src/memory-repository.ts`, `src/memory-repository-summary.ts` — Reference `InMemoryGraphRepository` implementing Ring 0 `GraphRepository`.
- `src/impact.ts`, `src/business-flow.ts`, `src/evidence-chain.ts`, `src/onboarding.ts` — Reverse-BFS impact, business-flow tracing, evidence chains, and onboarding summaries.
- `src/guard.ts`, `src/guard-policy-schema.ts` — Architecture policy DSL evaluation (`no-cycles` Tarjan SCC and `forbidden-dependency` rules with baseline suppressions).
- `src/compare.ts`, `src/timeline*.ts` — Revision diffing with rename detection and sampled git history timelines over the injected `GitReader` port.
- `src/agent-context*.ts` — Budget-bounded code localization across tokenization, FTS5 BM25, graph proximity, and contract legs.
- `src/export.ts`, `src/architecture-{projection,layout,annotations,export}*.ts` — Multi-format docs (`json`, `markdown`, `mermaid`, `html`, `snapshot`), Sugiyama SVG layout, strict-CSP interactive portals, and fail-closed annotations.
- `src/insights-*.ts` — Library-level git-history insights: `readGitHistory` (one validated `git log -z --numstat` call through `GitReader.runGit`), `computeChurnHotspots`, `computeChangeCoupling`, and CODEOWNERS ownership (`readCodeownersOwnership`, RegExp-free bounded matcher). Minimum git: 2.24 for the default history form, 2.31 for `mergePolicy: "first-parent"` (older versions fail with an actionable `insights/git-log-failed` message); line counts follow the repository's own attribute rules and the history result notes say so. Results carry evidence (commit ids, paths) and honest `limits`; no author names or e-mail addresses are returned. Not exposed through MCP or the CLI yet — see the design note in `docs/architecture.md`.
