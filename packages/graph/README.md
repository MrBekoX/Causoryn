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
- `src/guard.ts`, `src/guard-policy-schema.ts`, `src/guard-warnings.ts`, `src/guard-modules-scope.ts`, `src/derived-dependency.ts` — Architecture policy DSL evaluation (`no-cycles` Tarjan SCC and `forbidden-dependency` rules with baseline suppressions; `scope: modules` reads the derived Module `DEPENDS_ON` edges only when their folded kinds meet the rule's `edgeKinds`, and drops directory/ancestor-directory pairs before the cycle search) and the empty-scope warnings that keep a rule with no node in scope from reading as a clean pass.
- `src/compare.ts`, `src/timeline*.ts` — Revision diffing with rename detection and sampled git history timelines over the injected `GitReader` port.
- `src/agent-context*.ts` — Budget-bounded code localization across tokenization, FTS5 BM25, graph proximity, and contract legs.
- `src/insights-dead-code*.ts`, `src/insights-dependencies.ts`, `src/insights-manifest-parse.ts`, `src/insights-dependency-names.ts`, `src/insights-toml.ts`, `src/insights-csproj.ts`, `src/insights-language-rules.ts`, `src/insights-refactor-*.ts`, `src/insights-complexity.ts`, `src/insights-graph-shared.ts` — Pure insight engines (no I/O; exposed over MCP through `causoryn_insights`): `findDeadCode` (zero-usage symbols/files with confidence + reasons, entry-point exclusions, test-only list), `analyzeDependencyUsage` (declared dependencies vs IMPORTS usage for npm/NuGet/PyPI/Go/Cargo; manifests passed in as already-read text), `previewRename` / `previewSafeDelete` (reference sites grouped per file, blocking vs test-only usage), `findComplexityHotspots` (functions, methods and tests ranked by the `attributes.cyclomatic` the analyzers attach; nodes without the value are counted in `totals.functionsWithoutMetric`, never listed as zero; exposed through `causoryn_insights` mode `complexity`). Strict Zod options with hard caps; deterministic output.
- `src/export.ts`, `src/architecture-{projection,layout,annotations,export}*.ts` — Multi-format docs (`json`, `markdown`, `mermaid`, `html`, `snapshot`), Sugiyama SVG layout, strict-CSP interactive portals, and fail-closed annotations.
- **Derived-layer visibility:** the Package/Module layer shows only in the guard (`scope: modules`), onboarding `topModules`, the wiki module pages and layer counts, and direct lookups by node id or explicit `kind`. Documentation export and the portal, the compare/timeline content set, agent context, impact, business flow, the rest of onboarding and the context of evidence chains read `withoutDerivedLayer(snapshot)` (or skip layer edges), so their output is the one they gave before the layer existed.
- `src/insights-*.ts` — Library-level git-history insights: `readGitHistory` (one validated `git log -z --numstat` call through `GitReader.runGit`), `computeChurnHotspots`, `computeChangeCoupling`, and CODEOWNERS ownership (`readCodeownersOwnership`, RegExp-free bounded matcher). Minimum git: 2.24 for the default history form, 2.31 for `mergePolicy: "first-parent"` (older versions fail with an actionable `insights/git-log-failed` message); line counts follow the repository's own attribute rules and the history result notes say so. Results carry evidence (commit ids, paths) and honest `limits`; no author names or e-mail addresses are returned. Exposed through `causoryn_git_insights`.
