# Engineering Backlog — Phase Ordering and Open `1.0.0` Gates

> **Language:** [Türkçe](../BACKLOG.md) | **English** · [Documentation Hub](README.md)

> **Status:** reflects Causoryn 0.5.3 (default `core` tool profile with 11 tools). `1.0.0` is not declared.

This page records the dependency order of the original delivery phases, what was delivered after that plan, the open `1.0.0` release gates with their closure requirements, and post-1.0 candidates. Evidence for every status is in [Implementation Status](implementation-status.md); the release notes are in [CHANGELOG.md](../../CHANGELOG.md). Nothing that does not work is marked `Done`.

## 1. Delivery Phases and Current Status

| Order | Phase | Issue | Depends on | Primary components | Acceptance gate | Status |
|---|---|---|---|---|---|---|
| 0 | **Foundation** | *(delivered directly)* | — | `packages/domain`, `packages/workspace`, `packages/indexing`, `packages/graph`, `packages/storage-sqlite`, `packages/mcp-server`, `adapters/typescript` | Live tool calls, fixture golden files, security tests | **Done** (11/11, PR #7) |
| 1 | **Deep mapping** | [#1](https://github.com/MrBekoX/Causoryn/issues/1) | Foundation (hard) | `native/roslyn-worker/`, `adapters/csharp-roslyn/`, `packages/indexing`, `packages/graph`, `packages/mcp-server` | C# + TypeScript cross-boundary evidence chain | **7/8 Done · Live Architecture watcher Partial** (per-file reuse shipped in 0.3.0 through `file_facts`; the watcher is still not an MCP surface) |
| 2 | **Architecture intelligence** | [#2](https://github.com/MrBekoX/Causoryn/issues/2) | Foundation + Deep mapping (hard); Living Wiki and contracts (soft, degrade cleanly) | `packages/graph`, `packages/mcp-server`, `packages/workspace` (`OutputAccessPolicy`) | Architecture and change-intelligence features on real fixtures | **Done** (PR #9) |
| 3 | **Living Wiki** | [#3](https://github.com/MrBekoX/Causoryn/issues/3) | Foundation (hard); Deep mapping (recommended order, not hard) | `packages/wiki`, `packages/storage-sqlite`, `packages/mcp-server` | 7 wiki tools live-tested; manual notes survive two re-indexes | **Done** (8/8, PR #10) |
| 4 | **Contracts, preflight and business flow** | [#4](https://github.com/MrBekoX/Causoryn/issues/4) | Foundation + Deep mapping + Architecture intelligence (hard); Living Wiki (soft) | `packages/contracts`, `packages/preflight`, `packages/indexing`, `packages/mcp-server` | Contract/drift fixtures and candidate-only preflight | **Done** (PR #11) |
| 5 | **Agent change guard** | [#5](https://github.com/MrBekoX/Causoryn/issues/5) | All above, with a **hard** dependency on the preflight manifest (`preflightId`); Living Wiki (soft) | `packages/verification`, `apps/visualizer`, `packages/mcp-server` | Byte-deterministic `verify_change`; never claims tests ran | **Done** (PR #12) |
| 6 | **Cross-host release** | [#6](https://github.com/MrBekoX/Causoryn/issues/6) | All previous phases (gate: all modules and the Living Wiki Done) | `packages/mcp-server` (esbuild bundle), `integrations/*`, `docs/` | Release security and benchmark matrix, changelog, version decision | **Done** (PR #13 → `v0.1.0` snapshot `4c9c188`; Antigravity `agy` CLI `NOT RUN`) |

## 2. Dependency Graph and Ordering Rationale

```text
Foundation
└─► Deep mapping (#1)                     ← hard dependency on Foundation only
    └─► Architecture intelligence (#2)    ← Foundation + Deep mapping; impact analysis feeds preflight
        └─► Living Wiki (#3)              ← hard dependency on Foundation only; sequenced after the vertical slice
            └─► Contracts & preflight (#4)   ← route edges + impact analysis; internal order: discovery → compatibility → drift → business flow → test plan → preflight manifest
                └─► Agent change guard (#5)  ← the preflight ID is a HARD dependency
                    └─► Cross-host release (#6) ← all previous phases
```

Hard dependency spine: **Foundation → Deep mapping → Architecture intelligence → Contracts & preflight → Agent change guard → Cross-host release**. The Living Wiki depends strictly only on Foundation.

1. **Foundation first:** every phase builds on `GraphSnapshot`, `WorkspaceAccessPolicy` and the MCP stdio envelope.
2. **Deep mapping second:** without Roslyn (C#) and framework `Endpoint` edges, contract discovery and business-flow tracing have no route anchors, and impact analysis misses API boundaries.
3. **Architecture intelligence third:** Architecture Guard, diff/timeline, agent context, onboarding and deterministic exports deliver value on top of the graph, and impact analysis feeds the preflight manifest.
4. **Living Wiki fourth:** projection needs only `GraphSnapshot` and SQLite; placing it after deep mapping reflects the vertical-slice-first priority (a deferral, not a cancellation).
5. **Contracts and preflight fifth:** the preflight manifest combines impact candidates, contract checks and a test-plan ID.
6. **Agent change guard sixth:** `causoryn_verify_change` needs a `preflightId`; only the evidence-chain enrichment of `causoryn_get_evidence` could stand alone.
7. **Cross-host release last:** release tagging follows the honesty policy — `1.0.0` is not declared while host or fidelity gates are open (the decision was a `0.1.0` public snapshot, later `0.2.0`, now `0.3.0`).

## 3. Delivered After the Original Plan

| Delivery | Scope | Status |
|---|---|---|
| **Multi-language deep analysis** (PR #14) | `native/python-worker` (stdlib `ast`), `native/go-worker` (stdlib `go/parser`), `native/rust-worker` (`syn`), `adapters/{python,go,rust}`, unified 5-language `INDEXED_ADAPTERS` | **Done** |
| **External audit closure** | 5-language `ROUTES_TO` resolution accuracy; Antigravity `$schema`-free `plugin.json`, `mcp_config.json`, `scripts/mcp-server.mjs` staging; structured MCP tool annotations (`readOnlyHint`); `scripts/secret-scan.mjs` | **Done** |
| **Pre-1.0 engineering improvements** | Optional persistent SQLite store (`storage.dataDbPath`) + `symbol_fts` agent-context leg; incremental `refresh_index`; TypeScript BDD `Test` / `TESTS` extraction; `export_documentation(format="snapshot")`; `@causoryn/sidecar-ipc`; GitHub Actions CI | **Done** |
| **Open-source multi-host distribution** (`packages/causoryn`) | Publishable `causoryn` npm package (`setup` / `doctor` / `mcp`), 4 host marketplace manifests and canonical `skills/`, zero-config `--allow-cwd` + MCP `roots/list` + `--auto-data-dir`, bundled `dist/typescript-lib/lib*.d.ts` | **Done** |
| **Open-source governance and supply chain** (`0.2.0`) | `MIT` + `THIRD-PARTY-NOTICES.md` + `licenses/`, deterministic Release Roslyn build, governance files and templates, clean public exporter, SHA-pinned 3-OS `ci.yml`, OIDC `release.yml` with CycloneDX SBOM, 13-root secret scan, root denylist and Git TOCTOU/env hardening, `npm audit` = 0 vulnerabilities | **Done** |
| **`0.2.1` — startup and indexing** | Background indexing after the MCP handshake, build/cache exclusions and root `.gitignore`, external-node de-duplication, bulk SQLite transactions, bounded job diagnostics | **Done** |
| **`0.2.2` — visual architecture exports** | Layered SVG, Mermaid, Markdown and JSON views, HTML-only interactive portal, validated caller annotations, the `architecture-blueprint` skill, `PRAGMA data_version`-guarded snapshot cache, `doctor` version from the manifest | **Done** |
| **`0.2.3` — JavaScript/CommonJS and confined analysis** | `.js` / `.jsx` / `.mjs` / `.cjs` + CommonJS + JavaScript Express/Next.js in `ts-adapter`; root-confined `tsconfig.json` / `jsconfig.json`; polynomial-time glob matcher, `.git/info/exclude`, nested `.gitignore`, `bin/` handling; `collectInventoryAsync`; default `causoryn-architecture-interactive.html` | **Done** |
| **`0.2.4` — CI/CD and supply-chain hardening** | `security.yml` (`zizmor`, `dependency-review-action`, `npm audit --audit-level=high`, locked-mode NuGet scan), CodeQL, OpenSSF Scorecard, provenance release pipeline, `-p:RestoreLockedMode=true`, `export-public-tree.mjs --verify-temp --ref HEAD`, 7-day Dependabot cooldown, `tests/ci-workflow.test.ts` | **Done** |
| **`0.2.4` — skills and documentation** | Bilingual natural-language skill triggers, Zod `.describe()` docs on `causoryn_export_documentation`, TR/EN documentation hub including [Prompting & Architecture Portals](prompting-and-architecture-portals.md), deterministic vs. annotated prompt examples | **Done** |
| **`0.3.0` — lean MCP surface** | 11-tool `core` default, `wiki` / `history` / `full` profiles (`--tool-profile`, `CAUSORYN_TOOL_PROFILE`, `CAUSORYN_CONFIG.toolProfile`, `causoryn setup --tool-profile`), consolidated `causoryn_status` / `causoryn_trace` / `causoryn_contracts`, `outputSchema` omitted by default, English tool descriptions | **Done** |
| **`0.3.0` — runtime** | `worker_threads` indexing with progress notifications and a bounded first-index wait; per-file `file_facts` early cutoff and TypeScript `oldProgram` reuse; streaming snapshot IDs, light warm boot and snapshot retention | **Done** |
| **`0.3.0` — shared workspace database** | One `graph.sqlite` per workspace for all hosts (ZCode included), `build_leases` single-writer publishing with host/PID liveness, waiting for and reusing a live peer's build, honest job states (`reused`, `outcome`, `published`), orphan `building` recovery, schema v5 with a newer-schema guard, one-time migration of legacy `graph-<client>.sqlite` files | **Done** (see [Implementation Status](implementation-status.md)) |
| **`0.3.0` — security hardening** | Toolchain isolation for analyzed repositories (Git, Go, Python, Roslyn, Cargo, `doctor`): absolute executables resolved outside the workspace, trusted working directories, Rust worker built from a staged crate copy, hardened read-only Git; lexical UNC/device-path rejection, `$HOME` and ancestor rejection as project roots, SHA-256 CSP for the interactive portal, three-job release workflow | **Done** |
| **`0.3.0` — analysis accuracy** | Go directory + `go.mod` package keying; Rust suffix matches labelled `heuristic` and multi-candidate calls `unresolved`; TypeScript declaration spans and per-file ESM/CJS detection (`fp3` fingerprint); `verify_change` trusted-base rules and `host_asserted` test status; preflight-based test plans; agent-context localization ranking; TypeScript monorepo workspaces, call signatures, class-hierarchy edges for TypeScript and C#; read-only NuGet discovery; `coverage.byLanguage` | **Done** |
| **`0.3.0` — trusted history sources** | `causoryn_compare_architecture` and `causoryn_architecture_timeline` use the published local index for the commit it provably matches and for `working-tree`; since 0.3.1 other commits are analyzed read-only from their git objects (budgeted per call, cached under the data root); the committed snapshot blob (`snapshot-loaded-from-committed-git-blob`) is only the last fallback | **Done** (build inputs come from the commit since the unreleased line; installed state such as `node_modules` and NuGet restore output still comes from the working tree; see gate 8) |
| **Contract checks** *(unreleased)* | Adapter route registrations as contract anchors (index and `causoryn_contracts` drift), `causoryn_preflight_change` contract link records, the opt-in `contracts` check of `causoryn_verify_change` with verdict mapping | **Done** (automated tests); live four-host run **NOT RUN**, follow-ups open (see section 4) |
| **Insights profile and git history insights** *(unreleased)* | `insights` tool profile with `causoryn_insights` (dead code, dependencies, rename and delete previews, complexity) and `causoryn_git_insights` (churn, change coupling, CODEOWNERS ownership) through a read-only `git log` form | **Done** (automated tests); live four-host run **NOT RUN** (gate 13) |
| **Sidecar graph facts and cyclomatic complexity** *(unreleased)* | `Test` / `TESTS`, `IMPORTS` and inheritance facts in the C#, Python, Go and Rust workers; `attributes.cyclomatic` in all five analyzers; fingerprint `fp4`, analyzer versions `0.2.0` | **Done** (automated tests); every index is rebuilt once |
| **Contract index and Package/Module layer** *(unreleased)* | Spec files become contract nodes with producer and consumer edges, derived-layer token `contracts2+modules1`, Workspace → Package → Module → File containment with module `DEPENDS_ON` edges, GraphQL SDL, property type and response drift | **Done** (automated tests); live four-host run **NOT RUN** (gate 13) |
| **Call limiter, cancellation and live watch** *(unreleased)* | `--max-concurrent-calls`, `--max-queued-calls`, `--queue-wait-ms`, `--call-budget-ms`, abort signal handling, opt-in `--watch` with `liveWatch` in `causoryn_status` | **Done** (automated tests); live run **NOT RUN** (gates 5, 12, 13) |
| **`causoryn check` CI mode** *(unreleased)* | Deterministic architecture, contract and insight checks without an MCP host; SARIF 2.1.0, text or JSON output; exit codes 0 / 1 / 2 | **Done** (automated tests); no real CI run with a SARIF upload (gate 13) |
| **Wiki and test-plan additions** *(unreleased)* | `causoryn_wiki_annotate`, `wiki_search` filters, rename aliases, retained-revision diff, offline wiki export, copy-forward incremental builds, language-aware test naming, `coverageReports` for test plans (`full` profile) | **Done** (automated tests); live four-host run **NOT RUN** (gate 13) |
| **Commit-accurate history inputs, bundle default lib and browser acceptance** *(unreleased)* | Build inputs of a commit read from its git objects (history cache format 3), `dist/typescript-lib` in the bare bundle, real-browser tests for the portal and the visualizer | **Done** (automated tests, CI on three operating systems) |
| **`0.3.0` — evaluation and docs** | Real-repository precision/recall/latency harness (`scripts/bench/real-repo-eval.mjs`), [5-minute tutorial](tutorial-5-minutes.md), English public docs, `CHANGELOG.md` and CLI output | **Done** |

## 4. Open `1.0.0` Release Gates

| # | Gate | Current state | Closure requirement |
|---|---|---|---|
| 1 | **Antigravity `agy` CLI install + smoke** | **Partial** — live Antigravity sessions ran on Windows x64: `agy` 1.5.16 (2026-11-30; `agy plugin install` of the package directory, `agy -p` calling `causoryn_status` / `causoryn_find_symbols` / `causoryn_get_symbol_context`, then `agy plugin uninstall`) and `agy` 1.5.20 (a local 0.5.0 build on 2026-12-01 and published 0.5.2 on 2026-12-04; `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_map_system`); the 0.5.3 branch package run on 2026-12-04 (`agy` version not recorded) found a C# caller and a diagnostic via `causoryn_get_agent_context` / `causoryn_get_evidence`. **NOT RUN:** `agy` on macOS, a live install of the repository-root plugin, live `causoryn_preflight_change` / `causoryn_verify_change` calls. The direct stdio handshake (11 core tools) is also covered by `antigravity-plugin.test.ts` | Record the same live runs on macOS, a live install of the repository-root plugin, and `causoryn_preflight_change` / `causoryn_verify_change` calls ([Antigravity guide](hosts/antigravity.md)) |
| 2 | **ZCode desktop GUI install + `tools/list` smoke** | **Partial** — manifests and isolated CLI configuration verified by tests; the release zip was installed with ZCode CLI 0.17.1 (local 0.4.0 build: 216 files; 0.5.3 branch package: 242 files, identical to the package) and the published 0.5.2 plugin was installed from the real GitHub release marketplace (265 files byte-identical to the npm package; the manifest-shaped server found the right symbol). **NOT RUN:** the desktop GUI install and a ZCode model session | Run a live desktop ZCode installation, a tool-discovery smoke and a ZCode model session with the user's consent |
| 3 | **Live macOS / Linux / ARM64 host smoke** | **Partial** — 3-OS CI runs on `ubuntu-latest`, `windows-latest`, Intel `macos-26-intel` (plus Apple Silicon `macos-26` in the nightly and manually dispatched run; that leg was verified on `main` for 0.5.3: GitHub Actions run 47453141998 (`Verify (macos-26)`, `macos-26-arm64` image) completed successfully, 2026-12-05); live host runs exist only for Windows x64 (on Linux/WSL only an `agy plugin install` mode measurement was made): Claude Code, Codex, Antigravity and ZCode CLI with 0.4.0 (2026-11-30), 0.5.0 (2026-12-01), 0.5.2 and the 0.5.3 branch package (2026-12-04) | Record live CLI/desktop host smoke runs on macOS and Linux (`x64` / `arm64`) |
| 4 | **MCP TypeScript SDK v1.x → v2** | **Open** — `@modelcontextprotocol/sdk` `^1.32.2` | Migrate to the stable v2 SDK and re-verify every tool profile and contract |
| 5 | **Live Architecture watcher MCP surface** | **Partial** — `file_facts` early cutoff and `oldProgram` reuse shipped; the opt-in `--watch` server setting (unreleased) watches the authorized root, queues incremental jobs and reports `liveWatch` in `causoryn_status`; there is no MCP tool that starts or stops the watcher, and `--watch` has not run live in any host | Run `--watch` live in the four hosts and on macOS and Linux, and decide whether the watcher lifecycle needs an MCP tool |
| 6 | **`Test` / `TESTS` extraction in sidecar languages** (C#, Python, Go, Rust) | **Closed** in the unreleased line — the C#, Python, Go and Rust workers emit `Test` nodes and `TESTS` edges (and `IMPORTS`, plus `INHERITS` / `IMPLEMENTS` where the language has them), so the `direct` test-plan signal exists for all five languages; before this line only the Roslyn and Python workers listed the kinds, in the protocol enums of C# and Python (the Go and Rust protocols did not). Limits: Go has no `go/types`, most Rust `TESTS` edges are `heuristic` | None; the live four-host run is gate 13 |
| 7 | **Contract and drift fidelity** | **Partial** — contracts are indexed (OpenAPI, AsyncAPI, JSON Schema, SQL, Protobuf, GraphQL SDL) with `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` edges (none for GraphQL); drift covers OpenAPI request and response schemas and property types, the AsyncAPI event-version rule, SQL `RENAME` (`breaking_candidate`) and property type changes; adapter routes anchor contracts; preflight lists contract links and `causoryn_verify_change` compares changed specs (unreleased) | Close the open follow-ups below, starting with producer attribution for `app` / `router` receivers and the framework linkers beyond Express and Next.js; read nested OpenAPI response objects; add GraphQL edges |
| 8 | **Read-only snapshot revision workflow** | **Closed** in the unreleased line — `causoryn_export_documentation(format="snapshot")` writes to authorized output directories; the history tools use the published local index for the commit it provably matches and for `working-tree`, and analyze every other commit from its git objects (read-only, cached under the data root, budgeted per call); C# project files, `Directory.Build.props`, workspace `package.json`, `tsconfig` / `jsconfig` and `go.mod` now come from the commit, and only installed state (`node_modules`, NuGet restore output, used only when it provably matches the commit) still comes from the working tree; committed `.causoryn/architecture-snapshot.json` blobs (with a trust warning) are only the last fallback | None; the working-tree residuals are listed in the CHANGELOG under Known limits |
| 9 | **Living Wiki surface** | **Partial** — FTS5 search, CAS overlay, narrow incremental publish (preserved pages are copied forward), the `wiki_search` filters, `WIKI_NOTE_CONFLICT` guidance and `causoryn_wiki_annotate` (notes and aliases as AI proposals) are active in the unreleased line | A note flow for human-authored notes with real user consent (`userApproved` is a flag the host model sets, not proof of consent) |
| 10 | **Interactive portal and visualizer browser acceptance** | **Closed** in the unreleased line — real-browser tests (a system Chrome, Edge or Chromium over the DevTools pipe) cover the offline portal and the visualizer, and `CAUSORYN_REQUIRE_BROWSER=1` in `ci.yml` and `release.yml` makes a runner without a browser fail; they passed in CI on `ubuntu-latest`, `windows-latest` and `macos-26-intel` | None; the tests cover the Chromium family only |
| 11 | **Bare monorepo bundle default-lib scope** | **Closed** in the unreleased line — `npm run build:bundle` stages `dist/typescript-lib/lib*.d.ts` for `packages/mcp-server/dist/` and the Antigravity copy, and a bundle test proves `ready` with coverage 1 outside the repository | None |
| 12 | **Rate-limit / concurrency budget** | **Partial** — a call limiter (8 running, 64 waiting, 30 s queue wait, 120 s call budget; configurable) refuses overload with `LIMIT_EXCEEDED`, and the abort signal reaches the queue, the first-index wait and the history workers; size, depth and timeout ceilings were already enforced | A memory and CPU budget per call; a started synchronous graph traversal still cannot be cancelled, and `causoryn_wiki_build` / `causoryn_export_documentation` can hold a slot for up to one hour |
| 13 | **Live four-host run of the new behaviour** | **NOT RUN** — the `insights`, `wiki` and `full` profiles, the call limiter and `--watch`, the indexed contracts and the Package/Module layer, the contract checks, `causoryn_wiki_annotate`, coverage-backed test plans and the sidecar graph facts are covered by automated tests; `causoryn check` has not run in a real GitHub Actions job with a SARIF upload | Run the new tools and settings in Claude Code, Codex, ZCode and Antigravity with the user's profiles, and run `causoryn check` with a SARIF upload in a real CI job |

### Open follow-ups after the contract checks (unreleased)

| # | Follow-up | State |
|---|---|---|
| a | **`app` / `router` producer attribution:** with those receivers the line scanner's anchor (`verified`) attaches to the enclosing symbol or file of the registration line, so the handler function is not the producer | **Open** |
| b | **No total deadline for the git reads** of the `causoryn_verify_change` contracts check: they run one after another, each with its own timeout | **Open** |
| c | **Control-character names:** a contract whose name has control characters is reported as an unconsumed change without its consumers | **Open** |
| d | **Portal:** the architecture portal does not show the producers and consumers of a contract | **Open** |
| e | **Live four-host run** (Claude Code, Codex, ZCode, Antigravity) of route anchors, preflight contract links and the verify contracts check in the user's profiles (part of gate 13) | **NOT RUN** |
| f | **Framework linkers and route forms:** Fastify, Koa and Hono routes, a `router` imported from another file, and Go 1.22 `"GET /x"` patterns are not proven or not read | **Open** |

### Known boundaries outside the gate list

- **Endpoint node spans:** TypeScript endpoint nodes carry real spans (`aa53ef6`); C#, Python and Go endpoint nodes keep the file anchor (`startLine = endLine = 1`); Rust endpoint nodes are virtual and carry no location. Symbol nodes in every language carry real declaration spans.
- **Host smoke freshness:** live runs for Claude Code, Codex, Antigravity and ZCode CLI are recorded on Windows x64 for 0.4.0, 0.5.0, 0.5.2 and the 0.5.3 branch package (the verification records of the host guides and the [compatibility matrix](compatibility-matrix.md)); there are no live host model sessions or interactive host smoke runs on macOS, Linux or ARM64 (gate 3); only an `agy plugin install` mode-preservation measurement was made on Linux/WSL with `agy` 1.5.20 (see the [Antigravity guide](hosts/antigravity.md)).

## 5. Post-1.0 Candidates and Minor Technical Debt

- **Optional deeper semantics for Go and Rust:** optional `go/types` resolution in `native/go-worker` and trait-dispatch resolution in `native/rust-worker`, keeping the honest labels when unavailable.
- **Per-language file counters:** surface `csFileCount` (tracked in the job record) and Python / Go / Rust counts next to `tsFileCount` in status payloads.
- **Optional Antigravity plugin extensions:** `agents/`, `rules/` or `hooks.json` under `integrations/antigravity/causoryn/` (`skills/` already ship at the repository root and inside `packages/causoryn`).
- **Internal cleanups:** re-export `overlay` from `packages/wiki/src/index.ts`, add a standalone Zod schema for `candidateStatuses`, and merge the three separate copies of the iterative Tarjan SCC (`guard.ts`, `onboarding-types.ts`, `architecture-projection-clustering.ts`) into one shared helper.

## 6. GitHub Issue References

| Issue | Phase |
|---|---|
| [#1](https://github.com/MrBekoX/Causoryn/issues/1) | Deep mapping |
| [#2](https://github.com/MrBekoX/Causoryn/issues/2) | Architecture intelligence (original features) |
| [#3](https://github.com/MrBekoX/Causoryn/issues/3) | Living Wiki |
| [#4](https://github.com/MrBekoX/Causoryn/issues/4) | Contracts, preflight and business flow (differentiation) |
| [#5](https://github.com/MrBekoX/Causoryn/issues/5) | Agent change guard |
| [#6](https://github.com/MrBekoX/Causoryn/issues/6) | Cross-host release |

## Related Pages

- [Implementation Status](implementation-status.md) — per-phase evidence tables and the 0.3.0 capability table
- [CHANGELOG.md](../../CHANGELOG.md) — release notes
- [Architecture Overview](architecture.md) — workspace packages and native sidecars
- [Host Compatibility Matrix](compatibility-matrix.md) — host × outcome matrix
