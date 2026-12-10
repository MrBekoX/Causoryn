# Living Wiki Engine — Design & Implementation Specification

> **Language:** [Türkçe](../wiki-spec.md) | **English** · [Documentation Hub](README.md)
>
> **Status:** reflects Causoryn 0.6.0 (default `core` tool profile; the Living Wiki tools are opt-in, see [§2](#2-enabling-the-wiki-tools-and-storage) and [CLI & Configuration](cli-and-configuration.md)).
>
> **Source modules:** `packages/wiki/src/*` (pure projection, links, search, overlay, export cores) · `packages/storage-sqlite/src/{wiki-schema.ts,wiki-store.ts,wiki-overlay-store.ts,wiki-history-store.ts}` (SQLite persistence, overlay, retention) · `packages/mcp-server/src/services-wiki.ts` + `src/tools/wiki/*` (MCP services: build, extras engines, annotate, history) · `packages/mcp-server/src/server.ts` + `server-registrations-wiki-notes.ts` + `schemas.ts` (tool registration and input schemas) · `packages/mcp-server/src/version.ts` (`WIKI_TOOL_NAMES`, tool profiles).

> [!IMPORTANT]
> **The wiki tools are not in the default tool surface.** The default `core` profile lists 11 tools and none of the 8 `causoryn_wiki_*` tools. Start the server with **`--tool-profile wiki`** (or `--tool-profile wiki,history`, or `--tool-profile full`), or set the environment variable **`CAUSORYN_TOOL_PROFILE=wiki`**. The CLI flag wins over the environment variable; unknown profile names are rejected at startup. The wiki also needs a SQLite data root (`--auto-data-dir`, `--data-dir <path>`, or `wiki.dataDbPath`); without one, `causoryn_wiki_build` returns `PATH_DENIED` and the read tools return `INDEX_NOT_READY`.

> **Implementation summary (honest status):**
> - **Implemented:** the pure `@causoryn/wiki` engine (`projectWiki`, `projectWikiIncremental`, `diffWikiGraphs`, `resolveWikiLinks`, `buildWikiLinkIndex`, `WikiSearchStore`, `computeWikiCoverageDeltas`, `computeWikiContractChanges`, `AnnotationOverlayEngine`, `exportWikiOffline`, `detectWikiRenames`); the `SqliteWikiStore` with the `wiki_*` table family and the `wiki_fts` FTS5 table; all 8 MCP wiki tools under the `wiki` profile (7 also under `full`); host-model proposal notes (`AI PROPOSAL`, `verified: false`) and aliases through `causoryn_wiki_annotate`, plus listing and removing orphaned notes (`list_orphans`; data root only, optimistic concurrency, `WIKI_NOTE_CONFLICT`); `causoryn_wiki_get_page` / `causoryn_wiki_get_links` redirecting a vanished page ID to the nearest new page through a recorded rename alias (heuristic, with a warning); `causoryn_export_documentation(view="wiki")`; version history and diff over the newest 20 retained snapshots (`WIKI_REVISION_NOT_AVAILABLE`); `component`, `symbol` and `policy` pages; graph-derived Business Flows and Onboarding roots; the `causoryn_wiki_search` filters `kinds`, `scope`, `language`, `revision`, `resolution`; narrow incremental persistence (unchanged pages are copied, not rewritten); file-level `IMPORTS` edges as `DEPENDS_ON` links only when the file declares exactly one page (or a module page exists); the rest are counted and reported as "file-level imports not attributed to a page".
> - **Partial:** Business Flows and Onboarding are built from the graph engines but stay `partial` when a flow has a gap; the Architecture Timeline fills only from revisions retained in the data root that the read-only history cache can analyze (otherwise it stays an honest `no_data` with its reason); `causoryn_wiki_build` emits `PARENT_OF`, `DEPENDS_ON`, `CALLS` and `IMPLEMENTS` links (four of the eleven kinds); a rename is recorded as an alias redirect candidate only when the page cites evidence files (and it is read back only as a heuristic candidate).
> - **Not implemented:** a flow that writes human-authored notes (every note written over MCP is a host-model proposal and `userApproved` is not proof of the user's consent); the graph-proximity rank leg of search; automatic wiki rebuild after re-indexing; searching or exporting notes (`includeManualNotesInSearch` / `includeManualNotesInExport` do not exist); MCP resources for wiki pages. Details in [§11](#11-limits-and-honest-gaps).

## Contents

1. [Purpose and scope](#1-purpose-and-scope)
2. [Enabling the wiki tools and storage](#2-enabling-the-wiki-tools-and-storage)
3. [Page taxonomy and page kinds](#3-page-taxonomy-and-page-kinds)
4. [Identifiers, hashes and determinism](#4-identifiers-hashes-and-determinism)
5. [Data model (Zod schemas)](#5-data-model-zod-schemas)
6. [Projection, links and incremental invalidation](#6-projection-links-and-incremental-invalidation)
7. [Storage schema (`wiki_*`, `wiki_fts`)](#7-storage-schema-wiki_-wiki_fts)
8. [MCP tool contracts — 8 wiki tools](#8-mcp-tool-contracts--8-wiki-tools)
9. [Write permissions and security boundaries](#9-write-permissions-and-security-boundaries)
10. [Tests and acceptance criteria](#10-tests-and-acceptance-criteria)
11. [Limits and honest gaps](#11-limits-and-honest-gaps)
12. [Related documentation](#12-related-documentation)

## 1. Purpose and Scope

The Living Wiki Engine turns Causoryn's evidence graph into a navigable, versioned, searchable project wiki stored in SQLite with an FTS5 index. It is **not** a second code analyzer: every generated section is derived from a published, immutable `GraphSnapshot` (nodes, edges, evidence spans, contract nodes). The wiki reads no source files itself, so anything excluded from indexing never reaches it.

- **Living Wiki (`causoryn_wiki_*`):** a persistent, revisioned knowledge base with 12 root categories. `causoryn_wiki_build` projects and publishes a `WikiSnapshot`; the six read tools (`causoryn_wiki_get_tree`, `causoryn_wiki_get_page`, `causoryn_wiki_search`, `causoryn_wiki_get_links`, `causoryn_wiki_get_versions`, `causoryn_wiki_diff`) navigate it page by page, follow links and backlinks, run FTS5 search, and diff retained snapshots; `causoryn_wiki_annotate` is the one tool that writes notes (each one a host-model proposal) and aliases (overlay layer, data root only; the host model should ask the user and show the exact text before calling it).
- **Visual Architecture Portals (`causoryn_export_documentation`, core profile):** standalone offline artifacts (`causoryn-architecture-interactive.html`, zero-JS `causoryn-architecture.html`, Mermaid `.mmd`, Architecture Brief `.md`, JSON blueprint) written on demand into `output.allowedOutputDirs`. With `view: "wiki"` the same tool writes the latest published Living Wiki as an offline static site (see [§9.3](#93-offline-wiki-export)). See [Prompting & Architecture Portals Guide](prompting-and-architecture-portals.md).
- **Generated layer vs. overlay layer:** generated sections are rebuilt freely and never edited by hand. Human notes and user-accepted host-model proposals belong to a separate `wiki_annotations` overlay table that rebuilds never touch (see [§5.6](#56-wikiannotation--overlay-layer)).
- **Source of truth:** authorized source code → `GraphSnapshot` → `WikiSnapshot`. Annotations and host-model text never replace or upgrade graph evidence.
- **No model calls:** the wiki engine calls no LLM or embedding service; search ranking is FTS5 BM25 plus deterministic rules ([no-LLM policy](adr/ADR-002-no-llm.md)).
- **Determinism:** the same graph snapshot and template version produce the same `WikiSnapshot` ID, page IDs, section IDs, link IDs and content hashes. `builtAt` is an input to the pure projection; the MCP server takes it from its runtime clock, so timestamps differ between builds while identities do not.

## 2. Enabling the Wiki Tools and Storage

### 2.1 Tool profiles

Tool profiles are defined in `packages/mcp-server/src/version.ts` (`TOOL_PROFILES`, `WIKI_TOOL_NAMES`) and resolved in `server.ts` (`resolveProfileToolNames`) and `runtime-cli.ts` (`parseToolProfile`, `resolveEffectiveToolProfile`).

| Profile | Tools listed | Wiki tools |
|---|---|---|
| `core` (default) | 11 | none |
| `wiki` | 19 (11 core + 8 wiki) | all 8 |
| `wiki,history` | 21 (11 core + 8 wiki + 2 history) | all 8 |
| `insights` | 13 (11 core + 2 insights: `causoryn_insights`, `causoryn_git_insights`) | none |
| `full` | 34 (29 legacy names + `causoryn_status`, `causoryn_trace`, `causoryn_contracts` + the 2 insights tools) | 7 (everything except `causoryn_wiki_annotate`) |

Selection order: `--tool-profile <list>` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core`. Profiles combine with commas. In `full`, superseded legacy tools carry a deprecation note; the seven wiki tools it lists are not deprecated and behave identically in `wiki` and `full`. `causoryn_wiki_annotate` is wiki-profile only: it is not one of the 29 legacy tool names, so the `full` catalog stays at 32 and the `core` profile is unchanged.

### 2.2 Data root

`causoryn_wiki_build` writes, and the read tools read, a SQLite database outside every authorized workspace root:

1. **Zero-config (`--auto-data-dir` or `--data-dir <path>`):** `buildWorkspaceAutoConfig` (`runtime-cli.ts`) resolves the base directory (`--data-dir` > `~/.causoryn` for every host; `ZCODE_PLUGIN_DATA` only as a fallback when `~/.causoryn` is unusable) and sets both `storage.dataDbPath` and `wiki.dataDbPath` to the same file, `<base>/workspaces/<slug>-<hash12>/graph.sqlite`. All hosts share this one database, so a wiki built from one host is visible to every host that uses the same data directory. Directories are created with mode `0700` and checked to be strictly outside the authorized roots before and after creation.
2. **Explicit configuration:** set `wiki.dataDbPath` in `CAUSORYN_CONFIG` to an absolute path outside the workspace. It is validated at startup by `validateDataDbPath` (`context.ts`); see [§9](#9-write-permissions-and-security-boundaries).

The `wiki` configuration object accepts only `dataDbPath` (`config.ts`, strict schema); other keys are rejected at startup.

Example (zero-config, wiki tools enabled):

```bash
causoryn mcp --allow-cwd --auto-data-dir --tool-profile wiki
# or
CAUSORYN_TOOL_PROFILE=wiki causoryn mcp --allow-cwd --auto-data-dir
```

Typical call order: wait for the graph index (`causoryn_status`), call `causoryn_wiki_build` with `mode: "full"`, then use the read tools. The wiki is never rebuilt automatically; call `causoryn_wiki_build` again after a re-index (read tools report `stale: true` until you do).

## 3. Page Taxonomy and Page Kinds

### 3.1 Default page tree

Every workspace wiki has 12 root category pages in fixed taxonomy order (`packages/wiki/src/taxonomy.ts`, `WIKI_ROOT_CATEGORIES`). The category `key` feeds page-ID derivation; the route is `/wiki/<slug>` (slug = key).

```text
Workspace Wiki                 key / root kind
├── Overview                   overview / overview              # repository, languages, scope, unknowns
├── Architecture               architecture / architecture      # L0–L4 layer, module, component counts
├── Projects & Modules         projects-modules / project       # modules with components and dependencies
├── APIs & Entry Points        apis-entry-points / api          # endpoints, handlers, route links
├── Business Flows             business-flows / business_flow   # end-to-end flows from Endpoint entry points
├── Events & Integrations      events-integrations / event      # producers/consumers, async contracts
├── Data & Schemas             data-schemas / data              # databases, tables, columns, readers/writers
├── Contracts & Policies       contracts-policies / contract    # API/event/schema contracts
├── Tests & Quality            tests-quality / test             # test nodes, TESTS edges, coverage gaps
├── Architecture Timeline      architecture-timeline / timeline # retained commits (no_data until 2 are analyzable)
├── Onboarding                 onboarding / onboarding          # entry points, learning order, critical flows, risk areas
└── Unresolved & Coverage      unresolved-coverage / coverage   # unresolved edges, UnknownExternal nodes
```

### 3.2 Page kinds and graph sources

The page-kind enum (`WikiPageKindSchema`) has 16 values: `overview | architecture | project | module | component | symbol | api | business_flow | event | data | contract | policy | test | timeline | onboarding | coverage`. The table shows what the current projection (`packages/wiki/src/projection.ts`) actually generates.

| `kind` | Generated as | Graph source | Section keys |
|---|---|---|---|
| `overview` | root page | `Workspace` / `Repository` / `Project` nodes; node/edge/evidence counts (they leave out the derived Module/Package layer: the same numbers as if the layer did not exist); per-language node counts | `summary`, `languages` |
| `architecture` | root page | Node counts per layer: L0 `Repository`/`Workspace`, L1 `Project`/`Module`/`Package` (one of the surfaces where the derived layer is deliberately visible: the `N module, M package` counts), L2 `Class`/`Interface`/`Type`, L3 `Method`/`Function`/`Endpoint`/`Handler`, L4 contract nodes | `layers` |
| `project` | root page (Projects & Modules) | `Module` nodes with locations | `modules` |
| `module` | child page per `Module` node (at most 500; modules with the most files first, ties by name; a cut is written to the build warnings) | `CONTAINS` (outgoing) and `DEPENDS_ON` (both directions) edges | `components`, `dependencies` |
| `component` | child page per `Class` / `Interface` / `Type` node (under Projects & Modules; at most 300, highest edge degree first) | `CONTAINS` / `DECLARES` members; `INHERITS` / `IMPLEMENTS` / `INJECTS` / `DEPENDS_ON` / `REFERENCES` relations (both directions) | `summary`, `members`, `relations` |
| `symbol` | child page per `Function` / `Method` / `Handler` node (under Architecture; at most 300, highest edge degree first) | `CALLS` edges, outgoing and incoming | `summary`, `calls`, `called-by` |
| `api` | root page + child page per `Endpoint` node | root: endpoint list; child: route, language, location, `ROUTES_TO` / `HANDLES` edges | root `endpoints`; child `route`, `handler` |
| `event` | root page + child page per `Event` / `Topic` / `Queue` / `EventContract` node (at most 300, highest edge degree first) | `PUBLISHES` (outgoing), `SUBSCRIBES` (incoming); for `EventContract`, incoming `PRODUCES_CONTRACT` (publishers) and `CONSUMES_CONTRACT` (subscribers) | root `events`; child `publishers`, `subscribers` |
| `data` | root page + child page per `Table` node and per SQL `SchemaContract` node (`attributes.sourceKind: "sql"`; at most 300, highest edge degree first) | root: `Database` / `Table` / `Column` and `SchemaContract (sql)` counts plus the SQL contract list; child: incoming `READS` / `WRITES` and incoming `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` | root `schemas`; child `readers-writers` |
| `contract` | root page (Contracts & Policies) + child page per contract node (at most 300, highest edge degree first) | `ApiContract` / `EventContract` / `SchemaContract` / `ContractVersion` nodes and their attributes; incoming `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` | root `contracts`; child `definition` and, only when an edge is attached to the contract, `producers-consumers` |
| `test` | root page | `Test` nodes and `TESTS` edges | `tests`, `coverage-gaps` (always `no_data`) |
| `coverage` | root page | edges with `resolution: "unresolved"` and `UnknownExternal` nodes | `unresolved` |
| `business_flow` | root page | `Endpoint` entry points traced by the business-flow engine (up to 20 seeds, 60 flows, 6 hops); `no_data` with a reason when there is no Endpoint or no flow | `flows` |
| `onboarding` | root page | the onboarding engine: entry points, learning order, critical flows, risk areas (each list bounded) | `entry-points`, `path`, `critical-flows`, `risk-areas` |
| `timeline` | root page | the architecture timeline engine over the revisions retained in the wiki data root plus the current one, **read-only and cache-only** (no fresh commit analysis); `no_data` with a reason below 2 retained revisions or when none can be analyzed | `commits`, `changes` |
| `policy` | child page per rule of `.causoryn/architecture.rules.yaml` (under Contracts & Policies; at most 100) | the guard policy file (read with the bounded workspace reader; rule id, type, severity, scope or globs, edge kinds) | `definition` |

**Indexed contracts.** The three page categories are fed by the contract nodes and `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` edges the index produces; the wiki only reads the snapshot and never touches the spec files. A section with contract rows becomes `partial` when at least one of its edges is not `verified` (`heuristic`), and the row carries the `[heuristic]` label; a heuristic match is never presented as verified. Contract-derived list rows are capped at 300 on a root page and producer/consumer rows at 50 per page; the cut part is counted by an "N more not shown (limit)" row, and when the page cap is exceeded the projection warns with "Page kind 'event'" / "'data'" / "'contract'". In a graph without contract data the sections of the three roots stay `no_data` and empty, the root `coverage.detail` names the reason (which kind of spec produced no contract) and no child page is added; for graphs that carry no contract the section contents are the same as before, but the `coverage.detail` text of those three `no_data` roots changed, which is why `WIKI_TEMPLATE_VERSION` moved to `1.3.0` (an incremental build never carries the old text over from a wiki built by an earlier release). The 300-page limit applies to the contract nodes only: `Event` / `Topic` / `Queue` and `Table` nodes keep a page each, as before. JSON Schema, Protobuf and GraphQL contracts appear only on `contract` pages; the `data` page takes SQL schemas (tables) only.

The "Contracts & Policies" root keeps kind `contract`; `policy` pages are its children next to contract-node pages. Baseline suppressions are not projected. Policy pages carry no graph evidence references: they document the rule text, not a graph fact. Rule IDs are sanitised before planning, so two rules can end up with the same ID or the same slug (for example `x`, `x ` and `x-1`); page IDs, slugs and routes stay unique and do not depend on the order of the rules in the file: a rule that owns its slug alone keeps `policy-<id>`, and colliding rules take the next free `policy-<id>-<n>` in a fixed order (sorted by rule ID, then by the rule's canonical content).

### 3.3 Generation principles

1. **No page without backing graph nodes.** Child pages exist only for nodes listed in `WIKI_CHILD_PAGE_SOURCES`; empty categories are never padded.
2. **`no_data` stays empty.** A `no_data` section always has `generatedMarkdown: ""` and no evidence. A Business Flows, Architecture Timeline or Onboarding root that the engines could not fill (no Endpoint, fewer than 2 analyzable revisions, an engine error) stays `no_data` and carries the engine's reason in `coverage.detail`; it is never padded.
3. **Coverage roll-up** (`materializeWikiPage`): all sections `no_data` → page `no_data`; all `ok` → `complete`; otherwise `partial`. A section is `partial` when at least one contributing edge is `unresolved`.
4. **Unsupported kinds.** The pure engine accepts `supportedPageKinds`; categories outside that set become `unsupported` with a warning and no child pages. The MCP build derives the set from the real adapter capabilities (`wikiSupportedPageKinds`): the `api` kind needs at least one adapter, among the languages present in the snapshot, that declares a framework linker (route extraction is an adapter capability); every other kind comes from graph structure or the engines. With the eight shipped adapters every kind is supported, so this changes nothing today; a linker-less adapter set degrades the APIs root to `unsupported` instead of an empty endpoint list.
5. **Stable identity.** `pageId` derives from canonical graph identity + page kind, never from the display title or slug (see [§4](#4-identifiers-hashes-and-determinism)).
6. **Routes and slugs.** Child routes are `/wiki/<categorySlug>/<slug>`, where the slug is the node's qualified name reduced to `[a-z0-9-]`. Slug collisions inside a category get a deterministic suffix taken from the node ID.
7. **Every page exposes** `kind`, `pageId`, `parentId`, `title`, `route`, `coverage`, `freshness`, `contentHash`, and its `wikiSnapshotId` / `graphSnapshotId` through the read tools.

## 4. Identifiers, Hashes and Determinism

All hashes are SHA-256 over canonical JSON (sorted keys, no whitespace) from `@causoryn/domain`.

| Identifier | Derivation (code) |
|---|---|
| `wikiSnapshotId` | `wiki:` + sha256(`[graphSnapshotId, WIKI_TEMPLATE_VERSION]`), or `[graphSnapshotId, WIKI_TEMPLATE_VERSION, extrasDigest]` when graph-outside input (flows, onboarding, timeline, policy, or their `no_data` reasons) is present — `deriveWikiSnapshotId`; `WIKI_TEMPLATE_VERSION = "1.3.0"` |
| Root `pageId` | `page:` + sha256(`[workspaceId, "root", categoryKey, categoryKind]`) — `wikiRootPageIdFor` |
| Child `pageId` | `page:` + sha256(`[workspaceId, "node", pageKind, nodeId]`) — `wikiChildPageId` |
| Section `id` | `section:` + sha256(`[pageId, sectionKey]`) |
| Link `id` | `wikilink:` + sha256(`[kind, fromPageId, toRef]`) — `services-wiki.ts` |
| `contentHash` | sha256 over each section's `{sectionKey, generatedMarkdown, evidenceRefs, status}` in template order (`content-hash.ts`); page ID, title, slug and route are excluded, so renaming a display title does not change it |
| `linkSetHash` | sha256 over the page's outgoing links `{id, kind, toPageId, resolution}` sorted by ID |

- **Two-level versioning:** `GraphSnapshot` → deterministic `WikiSnapshot`. Re-running `causoryn_wiki_build` for a graph snapshot whose wiki is already the latest published one is an idempotent no-op (`pagesRegenerated: 0` plus a warning).
- **Template version:** changing a generated Markdown template requires bumping `WIKI_TEMPLATE_VERSION`, which changes every `wikiSnapshotId` and forces incremental builds to fall back to a full build. The version moved to `1.1.0` when the generated templates were translated to English, to `1.2.0` with the component, symbol and policy pages and the graph-derived Business Flows, Onboarding and Timeline roots, and to `1.3.0` with the indexed contract pages, the new `coverage.detail` reasons of the Events, Data and Contracts roots, and the pages of the derived Package/Module layer (module pages, the layer-free `Graph:` count of the overview), so a wiki published with an older template version is rebuilt on the next build (its `wikiSnapshotId` changes).
- **`revisionRef`:** defaults to the graph snapshot's `revision.id`. The indexer records `working-tree` there, so unless `causoryn_wiki_build` is called with an explicit `revision` label, every `WikiSnapshot` has `revisionRef: "working-tree"`. The `revision` input is a free-form label; it is not resolved against Git.
- **Output order:** roots in taxonomy order, child pages by category then `pageId`; all core outputs are deep-frozen.

## 5. Data Model (Zod Schemas)

Runtime schemas live in `packages/wiki/src/{schema.ts,links.ts,overlay.ts,search-schema.ts}` and map to the `wiki_*` tables in `packages/storage-sqlite/src/wiki-schema.ts`. The excerpts below match the code.

### 5.1 Common types

```ts
// Resolution: "verified" means static/checker evidence, not a runtime guarantee.
export const WikiResolutionSchema = z.enum(["verified", "heuristic", "unresolved"]);

// Reference to a graph Evidence record with a source span. Evidence without a
// span is never turned into a fake location.
export const EvidenceRefSchema = z.strictObject({
  evidenceId: z.string(),
  relativePath: z.string(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  sourceHash: z.string(),
});
```

### 5.2 WikiSnapshot

```ts
// Same value set as GraphSnapshot.state; there is no separate "error" status.
export const WikiSnapshotStatusSchema = z.enum(["building", "ready", "partial", "failed"]);

export const WikiSnapshotSchema = z.strictObject({
  id: z.string(),               // deriveWikiSnapshotId(graphSnapshotId)
  workspaceId: z.string(),
  graphSnapshotId: z.string(),  // only ready/partial graph snapshots are projectable
  revisionRef: z.string(),      // graph revision.id ("working-tree") or the build's revision label
  status: WikiSnapshotStatusSchema,
  builtAt: z.iso.datetime(),    // injected clock; not part of any ID
  templateVersion: z.string(),  // WIKI_TEMPLATE_VERSION
});
```

The published status mirrors the source graph: a `ready` graph gives a `ready` wiki, a `partial` graph a `partial` wiki. `building` rows are invisible to readers; a build that throws is closed as `failed`.

### 5.3 WikiPage and WikiPageSection

```ts
export const CoverageStatusSchema = z.enum(["complete", "partial", "unsupported", "no_data"]);
export const FreshnessSchema = z.enum(["fresh", "stale"]);
export const WikiPageSectionStatusSchema = z.enum(["ok", "partial", "no_data"]);

export const WikiPageSchema = z.strictObject({
  id: z.string(),                    // pageId (see §4)
  wikiSnapshotId: z.string(),
  kind: WikiPageKindSchema,
  parentId: z.string().nullable(),   // null on the 12 root pages
  title: z.string(),                 // child pages: the node's qualifiedName
  slug: z.string(),
  route: z.string(),
  contentHash: z.string(),           // incremental invalidation key
  freshness: FreshnessSchema,
  coverage: z.strictObject({ status: CoverageStatusSchema, detail: z.string().optional() }),
});

export const WikiPageSectionSchema = z.strictObject({
  id: z.string(),
  pageId: z.string(),
  sectionKey: z.string(),            // fixed template key, versioned by WIKI_TEMPLATE_VERSION
  generatedMarkdown: z.string(),     // source-derived only; never edited by hand
  evidenceRefs: z.array(EvidenceRefSchema),
  status: WikiPageSectionStatusSchema,
});
```

`WikiProjectionSchema` (`{ snapshot, pages, sections, warnings }`) rejects duplicate page or section IDs, sections pointing at unknown pages, and child pages pointing at unknown parents. Page `freshness` is written as `fresh`; staleness is reported per response through the `stale` flag (see [§8.1](#81-shared-behavior)).

### 5.4 WikiLink and broken-link diagnostics

```ts
export const WikiLinkKindSchema = z.enum([
  "PARENT_OF", "DOCUMENTS", "DEPENDS_ON", "CALLS", "IMPLEMENTS", "PRODUCES",
  "CONSUMES", "TESTED_BY", "FLOWS_TO", "RELATED_CONTRACT", "CHANGED_IN",
]);

export const WikiLinkSchema = z.strictObject({
  id: z.string(),
  wikiSnapshotId: z.string(),
  fromPageId: z.string(),
  toPageId: z.string().nullable(),   // unresolved targets are kept with toPageId = null
  kind: WikiLinkKindSchema,
  resolution: WikiResolutionSchema,
  evidenceRefs: z.array(EvidenceRefSchema),
}).superRefine(/* a "verified" link without evidenceRefs is rejected */);

export const BrokenLinkDiagnosticSchema = z.strictObject({
  linkId: z.string(),
  fromPageId: z.string(),
  toRef: z.string().nullable(),      // raw target name; null when derived from stored rows
  kind: WikiLinkKindSchema,
  reason: z.string(),
});
```

Rules (`packages/wiki/src/links.ts`):

- A `verified` link must carry at least one `EvidenceRef`; the schema rejects violations. The build path downgrades a `verified` graph edge without span evidence to `heuristic` and adds a warning instead of producing an invalid link.
- **Backlinks are derived, not stored.** `buildWikiLinkIndex` builds forward and reverse maps from the single stored link row, so backlink lookup is O(1) and no reciprocal rows exist.
- **Broken links are data, not errors.** `resolveWikiLinks` resolves a draft's `toRef` in this order: page ID, slug, alias text, old-page-ID redirect. The target catalog requires unique page IDs only: a child page's slug is unique only inside its category, so two pages can share one (for example a child named like a root category). A slug resolves only to the page that owns it, the root category whose route is `/wiki/<slug>` or else the only page with that slug; a slug shared without an owner is never guessed, and when no alias matches either the link stays broken and its diagnostic says how many pages share the slug. An unresolved target is kept with `toPageId: null`, excluded from backlink buckets, and reported in `brokenLinkDiagnostics`. A link resolved through an alias with `matchConfidence < 1` is capped from `verified` to `heuristic`.
- Drafts from an unknown source page and duplicate link IDs are rejected.

### 5.5 WikiPageVersion

Stored once per page per snapshot (`wiki_page_versions`, primary key `(wiki_snapshot_sid, page_id)`):

```ts
interface WikiPageVersion {
  pageId: string;
  wikiSnapshotId: string;
  revisionRef: string;
  contentHash: string;
  linkSetHash: string;       // outgoing link-set integrity hash
  templateVersion: string;
  coverage: { status: CoverageStatus };
}
```

History across revisions lives in separate `WikiSnapshot` rows. The newest **20** published snapshots of a workspace are retained (`WIKI_SNAPSHOT_RETENTION_LIMIT`, `packages/storage-sqlite/src/wiki-history-store.ts`); every successful build prunes older snapshots, including their page, section, link, version and FTS rows, and stale failed-build rows. A queried revision with no stored `WikiSnapshot` is reported as `availability: "not_available"` with `notAvailableReason`, and `causoryn_wiki_diff` reports an unavailable snapshot as `WIKI_REVISION_NOT_AVAILABLE`. There is no schema change (`SCHEMA_VERSION` stays 6): history is the set of retained `wiki_snapshots` rows.

### 5.6 WikiAnnotation — overlay layer

`packages/wiki/src/overlay.ts` separates two layers: the generated layer (rebuilt freely) and the overlay layer (human notes, external links, host-model proposals). The schema knows all three sources, but the MCP tool can write only host-model proposals (a human-authored note needs a flow the model cannot drive, and this release does not ship one; see [§11](#11-limits-and-honest-gaps) and §8.10).

```ts
export const AnnotationAuthorKindSchema = z.enum(["human", "host_model_proposal"]);
export const AnnotationOriginSchema = z.enum(["human_note", "external_link", "host_model_proposal"]);

export const WikiAnnotationSchema = z.strictObject({
  id: z.string().min(1),
  stablePageId: z.string().min(1),   // deterministic pageId the note is attached to
  sectionKey: z.string().min(1),     // rendered outside generatedMarkdown
  authorKind: AnnotationAuthorKindSchema,
  origin: AnnotationOriginSchema.optional(),
  verified: z.boolean().optional(),
  body: z.string(),                  // must not be blank
  annotationVersion: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
}).superRefine(/* see rules below */);
```

Rules (`AnnotationOverlayEngine`, `SqliteWikiStore`):

- Annotations live in `wiki_annotations`, which has no foreign key to the generated `wiki_*` tables; rebuilding pages never overwrites or deletes them.
- `origin: "host_model_proposal"` cannot have `verified: true`, and `origin: "host_model_proposal"` is allowed only with `authorKind: "host_model_proposal"` (and vice versa). Host proposals render with a distinct label, separate from human notes. Causoryn never calls a model to produce them.
- **Optimistic concurrency:** `addAnnotation` starts at version `0`; `updateAnnotation` performs an atomic compare-and-swap against `expectedAnnotationVersion` and raises `wiki/annotation-conflict` on mismatch, which `causoryn_wiki_annotate` maps to `WIKI_NOTE_CONFLICT` ([§8.2](#82-error-codes)). Each successful write increments the version; `causoryn_wiki_annotate` removes a note with one guarded `DELETE ... WHERE annotation_version = ?` statement.
- **Orphans:** `markAnnotationOrphans` derives `orphan: true` when `stablePageId` is absent from the current projection; the row is never deleted or changed on its own. Because page IDs are deterministic, the flag clears automatically when the page returns, with no write. Orphaned notes are listed with `causoryn_wiki_annotate` `list_orphans` and removed with `remove_note`.
- **Surface:** `causoryn_wiki_annotate` ([§8.10](#810-causoryn_wiki_annotate)) is the only writer: it requires the literal `userApproved: true` (a confirmation flag the host sets; it is not proof of the user's consent), records every written note as a `host_model_proposal`, writes only to the data root, and bounds sizes (note body 4,000 characters, 50 notes per page, alias 200 characters one line). `causoryn_wiki_get_page` returns the generated sections unchanged and, separately, `annotations`, `aliases`, an escaped `overlayMarkdown` (host-model proposals carry an `AI PROPOSAL` label) and `renderedMarkdown` (generated sections composed with the overlay on the last window); `includeNotes: false` omits the overlay. Notes are never indexed in search and never exported. The tool never writes a note on its own; the host model is expected to ask the user and show the exact body before calling it, but the server cannot verify that.

### 5.7 Aliases

`wiki_aliases` (`WikiAliasInput`: `pageId`, `alias`, `source`, `candidateNewPageId?`, `matchConfidence?` in `0..1`) records renames and relocations; `pageId` is the page the alias is about (the old page ID after a rename), `candidateNewPageId` the redirect target. Ambiguous matches are never promoted to `verified`; a link resolved through an alias with `matchConfidence < 1` is capped at `heuristic`. Two writers exist: `causoryn_wiki_annotate` (`source: "manual"`; recorded and shown on the page only, **not searched** and never a redirect) and the build itself. After a publish, `detectWikiRenames` (`packages/wiki/src/rename-detection.ts`) compares the previous and the new snapshot: a page ID that vanished while exactly one new page of the same kind with the same set of cited evidence files appeared becomes an alias (`source: "rename"`, `matchConfidence: 0.9`, at most 200 per build); ambiguous or unmatched pages are not recorded (never a silent mapping). The write is idempotent and best-effort (a failure is a build warning; the raw error message goes to stderr only). When the same old page ID vanishes again with a different successor, the newest detection wins: the rename alias it already has is re-pointed at the new candidate in one update (a manual alias is never replaced). Only the build writes or re-points rename aliases: `remove_alias` removes manual aliases only and refuses a rename alias, because a host must not be able to drop a redirect silently. **Reading:** when `causoryn_wiki_get_page` or `causoryn_wiki_get_links` is called with a `pageId` that is not in the snapshot, the recorded rename aliases that carry a `candidateNewPageId` are consulted; the most confident candidate that exists in the snapshot (confidence descending, then candidate ID, then alias text; single hop) is shown, and the response carries an "alias redirect (confidence …)" warning and the `data.aliasRedirect` field (`requestedPageId`, `resolvedPageId`, `matchConfidence`, `source`). The redirect is a heuristic candidate, never `verified`, and a page that exists is never redirected; an unknown ID without an alias is still `WIKI_PAGE_NOT_FOUND`. When the build records a rename alias it says exactly this in a warning. A page with no evidence reference (for example a function with no call edge) cannot be matched and is reported as removed plus added.

### 5.8 WikiSearchIndex (FTS5)

`wiki_fts` indexes `title`, `qualified_symbol`, `api_route`, `module`, `tags`, `body`, with `page_id` and `wiki_snapshot_sid` as unindexed join keys. What the build writes (`buildFtsDocs`):

| Column | Value |
|---|---|
| `title` | page title |
| `qualified_symbol` | child pages: the node's qualified name (= title); root pages: null |
| `api_route` | `api` child pages: the endpoint's qualified name; otherwise null |
| `module` | `module` child pages: the module's qualified name; otherwise null |
| `tags` | always null |
| `body` | non-empty section Markdown joined; null if empty |

Annotations are never indexed.

## 6. Projection, Links and Incremental Invalidation

### 6.1 Full projection (`projectWiki`)

1. Validate the graph against the domain `SnapshotSchema`; reject non-ISO `builtAt` (`wiki/invalid-input`).
2. Accept only `ready` / `partial` graph snapshots (`wiki/snapshot-not-projectable` otherwise).
3. Build the 12 root pages from fixed section templates (Business Flows, Onboarding, Timeline and the policy children come from the optional, strictly validated `extras` input, see [§6.5](#65-graph-outside-input-extras)), then plan child pages from `WIKI_CHILD_PAGE_SOURCES` (`projects-modules` ← `Module` and `Class`/`Interface`/`Type`; `architecture` ← `Function`/`Method`/`Handler`; `apis-entry-points` ← `Endpoint`; `events-integrations` ← `Event`/`Topic`/`Queue`/`EventContract`; `data-schemas` ← `Table` and SQL `SchemaContract`; `contracts-policies` ← contract nodes and policy rules).
4. Attach span evidence from contributing edges to each section (sorted by `evidenceId`).
5. Produce warnings from one shared generator (unsupported categories, `partial` sections), validate the whole projection against `WikiProjectionSchema`, and deep-freeze it.

### 6.2 Link generation in `causoryn_wiki_build`

`buildLinkDrafts` (`packages/mcp-server/src/tools/wiki/link-drafts.ts`) emits:

- **`PARENT_OF`** from each parent page to each of its child pages, with `resolution: "heuristic"` and no evidence (structural taxonomy link).
- **`DEPENDS_ON`, `CALLS` and `IMPLEMENTS`** from a table-driven edge map: graph `DEPENDS_ON` and file-level `IMPORTS` edges become `DEPENDS_ON` links, `CALLS` becomes `CALLS`, `IMPLEMENTS` becomes `IMPLEMENTS`. This holds for every language, since it only reads edge kinds.

Endpoints are mapped to pages by the deterministic page id (`wikiChildPageId(node.id)`), not by title. A node with no page of its own is rolled up through its `CONTAINS` ancestors (at most 8 levels) to the nearest page-owning ancestor. The indexer now emits the language-neutral Module/Package layer ([Architecture](architecture.md)): every file sits under a `Module` node, so a file endpoint rolls up to that `Module` page (the root `Workspace` node owns no page and is not a roll-up ancestor), imports among the files of one module are the same page on both ends and produce no link, and imports across modules (together with the derived `Module → Module` `DEPENDS_ON` edges) collapse into one `DEPENDS_ON` link between the module pages. A `File` endpoint with no page-owning ancestor (in a snapshot without the layer, for example an `architecture-snapshot.json` committed before the layer existed, or a module a cap left out) is linked to a page only when **exactly one** of the declarations it directly contains owns a page; a link inferred this way is always labelled `heuristic`. A file that declares zero or several pages would force a guess about which page to pick, so no link is produced: those edges are counted and the build warning says "N file-level imports not attributed to a page" (the graph edges themselves are unchanged). There is no fan-out and no separate link cap for this path. Parallel edges between the same two pages collapse into one link: its resolution is the weakest of the edges that name both pages directly, and its evidence is the union (at most 20, sorted by evidence id). A `verified` link without span evidence is downgraded to `heuristic` with a warning, and self-links are dropped. The other seven link kinds are declared in the schema and the SQL constraint but not produced. All drafts target pages from the same projection, so `brokenLinks` is normally `0`; the broken-link model is exercised by the core tests.

### 6.3 Incremental invalidation (`projectWikiIncremental`)

`mode: "incremental"` uses the previous published `WikiSnapshot` and its source graph snapshot:

1. `diffWikiGraphs` computes changed / added / removed node, edge and evidence IDs plus `configChanged`, `analyzerChanged`, `revisionChanged`, `stateChanged`.
2. **Fallback to full build** (reported as `mode: "full"` + `fallbackReason`, never silently) when: no published `WikiSnapshot` exists; the previous wiki's graph snapshot can no longer be read; the parser configuration or analyzer fingerprint changed; the template version changed; the supported-kind set changed; the previous projection was built with extras and none are supplied now; the previous projection fails integrity checks (missing sections, content hash mismatch, workspace or graph ID mismatch, a page to preserve is missing).
3. **Page selection:** any content change selects every graph-global root page (all roots except the three extras-driven roots, Business Flows, Architecture Timeline and Onboarding, and the policy pages); those are always selected when extras are supplied, because their input lies outside the graph. Changed, added or removed nodes, plus both endpoints of changed, added or removed edges, select their child pages.
4. **Content-hash guard:** selected pages are regenerated; if the new `contentHash` equals the old one the page counts as preserved. Unselected pages are carried over unchanged.
5. The result is canonically identical to a full build of the same graph (same templates, planner and warning generator).

`pagesRegenerated` counts pages the engine regenerated; `sectionsRegenerated` counts their sections. The write is **narrow**: for every page the engine preserved (unselected, or regenerated with an identical `contentHash`) the store copies the page's section rows from the previous snapshot with one SQL statement instead of rewriting them (into the `building` row, so the publish stays atomic and a failure still leaves no readable half snapshot; `copyForwardWikiPageSections`), and copies each outgoing link row that is identical to the previous one one by one. FTS documents are not copied with SQL: the documents of copied pages are rebuilt in memory from the previous sections and written with one `indexWikiFts` call per build in the page order of a full build, so row order, snippets and ranking are identical to a full build. A page is copied only when its `contentHash`, `title` and `kind` all equal the previous row. `pagesCopiedForward` and `linksCopiedForward` report the copied counts; `linksRegenerated` counts only the link rows written fresh. Page, version and parent rows are always written for the new snapshot. The result is row-for-row identical to a full build of the same graph, which `packages/mcp-server/test/wiki-surface-build.test.ts` verifies. Extras-driven pages (Business Flows, Onboarding, Timeline roots and policy pages) are always regenerated; a previous snapshot built with extras and a build without them falls back to a full build.

### 6.5 Graph-outside input (extras)

Business Flows, Onboarding, the Timeline and policy pages need data that is not in the `GraphSnapshot`. `causoryn_wiki_build` computes it in the MCP ring (`extras-builder.ts`), reduces it to strictly validated, bounded DTOs (`packages/wiki/src/extras.ts`; every text is sanitized to one line of at most 300 characters) and passes it to the pure projection, which stays free of graph, storage and history imports. All parts are deterministic for a given graph, policy file and history-cache state:

| Root | Engine | Bounds |
|---|---|---|
| Business Flows | `traceBusinessFlow` from `Endpoint` nodes | 20 seeds, 3 flows per seed, 6 hops, 40 nodes per flow, 60 flows kept (`omitted` counts the rest), 24 steps and 20 evidence ids per flow |
| Onboarding | `generateOnboarding` | 20 entry points, 20 learning steps, 3 critical flows of 12 steps, 5 risk areas |
| Timeline | `buildArchitectureTimelineFromGit` over the distinct revisions retained in the data root (oldest first, at most 8) plus the current one | cache-only: `maxFreshAnalyses: 0`, so a build never analyzes a commit; only the index-vouched commit and the history cache populated by `causoryn_architecture_timeline` / `causoryn_compare_architecture` count as analyzed |
| Policies | `.causoryn/architecture.rules.yaml` through the bounded workspace reader | 100 rules (`omitted` counts the rest); rules whose sanitised id collides do not crash the build: the first keeps the id, later ones are deduplicated in a deterministic order |

An engine that has no data or fails never fails the build: its root stays `no_data` and the reason is stored in `coverage.detail` and in the snapshot identity (the extras digest joins the `wikiSnapshotId`). Failure reasons are fixed texts ("... could not be computed (the build itself succeeded); details are in the server log (stderr)" and "... is not valid input and was not used"); the raw error message (schema validation detail, file path, engine text) goes to stderr only and never reaches a wiki page, the envelope or the snapshot identity. Because the retained revisions come from the wiki data root and plain builds record `revisionRef: "working-tree"`, the timeline uses only retained revisions that look like a commit id and resolve in this repository (that is, it fills after builds with distinct commit-like `revision` labels, or when the history cache holds the commits); non-commit labels (such as `working-tree`) and unresolvable labels are skipped and the skipped count is reported in the commits section as "N retained revision(s) skipped". If fewer than 2 distinct commits remain after filtering, the root stays `no_data` and reports how many it found.

### 6.4 Diff computations

- `changedSections`: sections of pages present on both sides whose Markdown, status or evidence differ, plus section keys present on only one side.
- `addedLinks` / `removedLinks`: link-ID set difference.
- `coverageDelta` (`computeWikiCoverageDeltas`): pages whose `coverage.status` changed (with section-count reason), new pages (`previous: "no_data"`), and removed pages (`current: "no_data"`).
- `unresolvedDifferences`: common pages whose number of `partial` sections changed.
- `contractChanges` (`computeWikiContractChanges`): compares contract nodes of the two backing graph snapshots by `"<nodeKind> <qualifiedName>"`. `added` and `modified` records carry the target node ID, `removed` the base node ID; `modified` means the hash of kind, qualified name, language, location and attributes changed, and the summary includes both 12-character hash prefixes. If either backing graph snapshot is no longer stored, `contractChanges` is `[]` with a warning.

## 7. Storage Schema (`wiki_*`, `wiki_fts`)

Defined in `packages/storage-sqlite/src/wiki-schema.ts` and applied with the main schema (`user_version = 6`). All DDL and DML are static SQL with bound parameters.

| Table | Key | Notes |
|---|---|---|
| `wiki_snapshots` | `sid` (integer PK); `id` UNIQUE, NULL while building | `workspace_id`, `graph_snapshot_id`, `revision_ref`, `status` (`building\|ready\|partial\|failed`), `created_at`, `built_at`, `template_version`, `failure_reason`. A partial unique index allows only one `building` row per `(workspace_id, graph_snapshot_id)`. |
| `wiki_pages` | `(wiki_snapshot_sid, page_id)` | `kind` and `coverage_status` `CHECK` constraints; `parent_id` is a composite FK to the same table; `position` keeps canonical order. |
| `wiki_page_sections` | `(wiki_snapshot_sid, section_id)` | `generated_markdown`, `evidence_refs_json`, `status`; FK to the page. |
| `wiki_links` | `(wiki_snapshot_sid, link_id)` | `to_page_id` nullable (broken links); non-null targets are FK-checked; indexes on `from_page_id` and `to_page_id`. |
| `wiki_page_versions` | `(wiki_snapshot_sid, page_id)` | `revision_ref`, `content_hash`, `link_set_hash`, `template_version`, `coverage_status`. |
| `wiki_annotations` | `id` | Overlay: linked only to `workspaces`, not to any wiki snapshot. |
| `wiki_aliases` | `(workspace_id, page_id, alias)` | `source`, `candidate_new_page_id`, `match_confidence` (`0..1` `CHECK`). |
| `wiki_fts` | FTS5 virtual table | Columns from [§5.8](#58-wikisearchindex-fts5); no FK. |

Child tables cascade on snapshot deletion. Retention: after every successful publish `pruneWikiSnapshots` deletes the published snapshots older than the newest 20 of the workspace (and failed-build rows older than the newest published snapshot) together with their FTS rows (`wiki_fts` has no foreign key, so the rows are deleted explicitly); other workspaces are never touched. `SCHEMA_VERSION` stays 6.

**Build and publish sequence** (`writeAndPublishWikiProjection`): `beginWikiBuild` inserts a `building` row → pages, sections (or copied-forward sections), links, page versions and FTS documents are written to that row → `publishWiki` sets `id`, `status` and `built_at` in one transaction → rename aliases are recorded and retention is applied (best-effort, failures are warnings). On any error the row is closed with `failWikiBuild` (`failed`), so a half-written snapshot is never readable and no stale `building` lock remains. Search uses a second, read-only connection to the same file.

## 8. MCP Tool Contracts — 8 Wiki Tools

Available under `--tool-profile wiki` and `wiki,history`; the seven tools other than `causoryn_wiki_annotate` also under `full` ([§2.1](#21-tool-profiles)). Input schemas are registered from `packages/mcp-server/src/schemas.ts` (`Wiki*ToolInputSchema`, identical in shape to the service schemas below); output data schemas come from `services-wiki.ts`. Every response is the standard 10-field envelope (`schemaVersion: "2.0"`). `outputSchema` is omitted from `tools/list` by default (`--output-schema full` publishes it); the server validates every envelope either way.

### 8.1 Shared behavior

- **Annotations:** `causoryn_wiki_build` and `causoryn_wiki_annotate` have `readOnlyHint: false` (they write only to the wiki SQLite data root); the six read tools have `readOnlyHint: true`. All eight have `idempotentHint: true` and `openWorldHint: false`; seven have `destructiveHint: false`. `causoryn_wiki_annotate` has `destructiveHint: true` because `update_note` rewrites a note in place and `remove_note` / `remove_alias` delete overlay rows (never generated content).
- **Input validation:** arguments that do not match the registered strict input schema (unknown fields, wrong enum values, `limit < 1`, `depth > 8`, more than 200 `refs`) are rejected before the handler runs; the call returns `isError: true` rather than a Causoryn envelope.
- **Authorization first:** every tool checks the workspace (`workspaceId` defaults to the configured one) before anything else → `WORKSPACE_NOT_AUTHORIZED`.
- **Envelope fields:** `envelope.snapshotId` is the served **`WikiSnapshot`** ID (core tools put a graph snapshot ID there). `envelope.coverage` is populated only by `causoryn_wiki_build` (from the source graph); read tools return `null`. `envelope.status` is `partial` when the served wiki is `partial` (for `causoryn_wiki_diff`, when either side is).
- **Staleness:** a wiki is stale when its `graphSnapshotId` is not the workspace's latest published graph snapshot. Read tools then return `data.stale: true` (except `causoryn_wiki_diff`, which has no such field) and a warning recommending a rebuild.
- **Pagination:** opaque base64url cursor `{ "v": 1, "o": <offset> }`; `limit` default 50, maximum 200 (`LIMIT_EXCEEDED` above that); a malformed cursor gives `INVALID_ARGUMENT`; `nextCursor` is `null` on the last page and `envelope.nextCursor` equals `data.nextCursor` on the five paginated tools.
- **Snapshot selection:** an explicit `snapshotId` must be a published `WikiSnapshot` of the same workspace (`EVIDENCE_NOT_FOUND` otherwise); without it the latest published `WikiSnapshot` is used (`INDEX_NOT_READY` if none exists or no wiki data root is configured).
- **Indexing:** like other non-status tools, wiki tools wait up to `CAUSORYN_INDEX_WAIT_MS` for the first graph index. Unlike core tools, a wiki tool's `INDEX_NOT_READY` stays an error envelope (it is not converted into a `partial` "indexing" envelope), and wiki responses do not receive the background re-index `stale=true` warning that core tools get.
- **Strings:** field names, enum values and error codes are stable identifiers. Warning texts, `reason` / `summary` strings, error messages and generated Markdown labels are free text in plain English; do not parse free text.

### 8.2 Error codes

Codes used by the wiki services (`WIKI_TOOL_ERROR_CODES_USED` in `services-wiki.ts`, plus the two codes `causoryn_wiki_annotate` and the version tools added; subset of the 17 codes in `packages/mcp-server/src/errors.ts`):

| Code | When |
|---|---|
| `WORKSPACE_NOT_AUTHORIZED` | Workspace not authorized (checked first) |
| `PATH_DENIED` | `causoryn_wiki_build` without a configured wiki data root (default deny) |
| `INDEX_NOT_READY` | No published graph snapshot (build); no published `WikiSnapshot` or no wiki data root (reads); a second build for the same graph snapshot is already running |
| `EVIDENCE_NOT_FOUND` | An explicit `snapshotId` is not a published `WikiSnapshot` of this workspace |
| `WIKI_PAGE_NOT_FOUND` | Unknown `pageId` / `parentId` in the served snapshot (for `causoryn_wiki_diff`: absent from both sides) |
| `INVALID_REVISION` | A Git ref in `causoryn_wiki_get_versions` cannot be resolved; a `causoryn_wiki_diff` side or a search `revision` is neither a retained snapshot / `revisionRef` nor shaped like one |
| `WIKI_REVISION_NOT_AVAILABLE` | A `causoryn_wiki_diff` side or a search `revision` has the shape of a `wikiSnapshotId` (`wiki:` + 64 hex digits) or a commit id (7–64 hex digits) but no retained snapshot matches: it was pruned by the retention limit or never built in this data root |
| `WIKI_NOTE_CONFLICT` | `causoryn_wiki_annotate` `update_note` / `remove_note` with an `expectedVersion` that no longer equals the stored `annotationVersion` (another writer changed the note); re-read and retry |
| `INVALID_ARGUMENT` | `scope` on build; empty query; malformed cursor; unknown search `kinds` value; missing or malformed `causoryn_wiki_annotate` fields; invalid core input |
| `LIMIT_EXCEEDED` | `limit` > 200; more than 50 notes on one page, 2,000 notes per workspace or 20 manual aliases on one page (`causoryn_wiki_annotate`) |
| `INTERNAL_ERROR` | Storage or consistency failures; the detail goes to stderr, not to the client |

Core error codes are mapped in one place (`wikiErrorToToolError`). It also maps the export codes `wiki/output-not-authorized` → `EXPORT_NOT_ALLOWED` and `wiki/output-path-denied` → `PATH_DENIED`, but no wiki tool calls the export core, so these are not reachable today.

Reserved wiki codes that are **not** registered as MCP error codes:

- `WIKI_BROKEN_LINK`: broken links are data (`toPageId: null` + `brokenLinkDiagnostics`), not errors.

`WIKI_REVISION_NOT_AVAILABLE` and `WIKI_NOTE_CONFLICT` are registered since this release (both belong to the fixed error-code set of the tool contract). `causoryn_wiki_get_versions` keeps reporting a valid Git ref without a stored snapshot as `availability: "not_available"` data, not as an error. `UNRESOLVED_FLOW`, `STALE_PREFLIGHT`, `CANCELLED` and `WIKI_BROKEN_LINK` stay reserved.

### 8.3 `causoryn_wiki_build`

Projects the latest published `GraphSnapshot` of the workspace into a `WikiSnapshot` and publishes it atomically into the wiki data root. Never writes to workspace files.

```ts
export const WikiBuildInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  mode: z.enum(["full", "incremental"]),     // required
  scope: z.string().min(1).optional(),       // reserved: any value → INVALID_ARGUMENT
  revision: z.string().min(1).optional(),    // free-form revisionRef label; default graph revision.id
});

export const WikiBuildDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  graphSnapshotId: z.string(),
  revisionRef: z.string(),
  status: z.enum(["ready", "partial"]),
  mode: z.enum(["full", "incremental"]),     // executed mode
  fallbackReason: z.string().optional(),     // set when incremental fell back to full
  pagesRegenerated: z.number().int().nonnegative(),
  sectionsRegenerated: z.number().int().nonnegative(),
  linksRegenerated: z.number().int().nonnegative(),  // link rows written fresh for the new snapshot
  pagesCopiedForward: z.number().int().nonnegative(), // pages copied from the previous snapshot (narrow incremental)
  linksCopiedForward: z.number().int().nonnegative(), // link rows copied unchanged
  snapshotsPruned: z.number().int().nonnegative(),    // snapshots deleted by retention after this build
  aliasesRecorded: z.number().int().nonnegative(),    // rename aliases written after this build
  brokenLinks: z.number().int().nonnegative(),
  warnings: z.array(z.string()),             // same content as envelope.warnings
});
```

- Full mode: `pagesRegenerated` / `sectionsRegenerated` / `linksRegenerated` are the totals written; the copy-forward counters are `0`.
- Idempotent no-op: if the latest published `WikiSnapshot` already has the deterministic ID for the current graph snapshot, nothing is written and the counters are `0`.
- Errors: `WORKSPACE_NOT_AUTHORIZED`, `INVALID_ARGUMENT` (`scope`), `INDEX_NOT_READY`, `PATH_DENIED`, `INTERNAL_ERROR`.

### 8.4 `causoryn_wiki_get_tree`

Hierarchical page tree with coverage, freshness and child counts.

```ts
export const WikiGetTreeInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),            // subtree root; default: all 12 roots
  depth: z.number().int().min(1).max(8).optional(),  // depth cap; roots are depth 1
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiTreeNodeSchema = z.strictObject({
  pageId: z.string(), kind: WikiPageKindSchema, parentId: z.string().nullable(),
  title: z.string(), route: z.string(),
  coverage: z.strictObject({ status: CoverageStatusSchema }),
  freshness: FreshnessSchema,
  childCount: z.number().int().nonnegative(),
  depth: z.number().int().positive(),
});

export const WikiGetTreeDataSchema = z.strictObject({
  wikiSnapshotId: z.string(), graphSnapshotId: z.string(), stale: z.boolean(),
  nodes: z.array(WikiTreeNodeSchema),
  totalNodes: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
```

Order is breadth-first: roots in taxonomy order, children sorted by `pageId`; pagination applies to that order. `no_data` categories are listed without filler. Errors: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `WIKI_PAGE_NOT_FOUND` (unknown `parentId`), `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.5 `causoryn_wiki_get_page`

One page with its generated sections, evidence and source references.

```ts
export const WikiGetPageInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1),
  snapshotId: z.string().min(1).optional(),
  sections: z.array(z.string().min(1)).optional(),   // sectionKey filter
  includeNotes: z.boolean().optional(),              // attach overlay notes and aliases; default true
  limit: z.number().int().min(1).optional(),         // sections per response
  cursor: z.string().min(1).optional(),
});

export const WikiGetPageDataSchema = z.strictObject({
  wikiSnapshotId: z.string(), graphSnapshotId: z.string(), stale: z.boolean(),
  page: z.strictObject({
    pageId: z.string(), kind: WikiPageKindSchema, parentId: z.string().nullable(),
    title: z.string(), slug: z.string(), route: z.string(), contentHash: z.string(),
    freshness: FreshnessSchema,
    coverage: z.strictObject({ status: CoverageStatusSchema, detail: z.string().optional() }),
  }),
  sourceRefs: z.array(EvidenceRefSchema),        // deduplicated over ALL sections, sorted by evidenceId
  sections: z.array(WikiPageSectionSchema),      // generated layer only, after filter + pagination
  sectionsTotal: z.number().int().nonnegative(), // sections matching the filter
  annotations: z.array(WikiPageNoteSchema),      // overlay notes of this page (separate layer)
  aliases: z.array(WikiPageAliasSchema),         // aliases naming this page or redirecting to it
  overlayMarkdown: z.string(),                   // escaped overlay blocks; "" without notes
  renderedMarkdown: z.string(),                  // generated sections composed with the overlay
  nextCursor: z.string().nullable(),
});
```

When the requested `pageId` is not in the snapshot and a recorded rename alias points to a page that is, that page is returned; the response carries the `aliasRedirect` field and an "alias redirect (confidence …)" warning ([§5.7](#57-aliases)): a heuristic candidate, not a verified mapping. The overlay is a separate layer: `sections` stays purely generated, `annotations` / `aliases` come from the overlay tables, and `renderedMarkdown` composes both through `renderWikiPageWithOverlay` (note bodies are escaped, host-model proposals carry an `AI PROPOSAL` label with `verified: false`). The overlay is appended on the last response window only, so concatenating windows yields it exactly once. `includeNotes: false`, or a server without a wiki data root, returns empty overlay fields. Errors: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `WIKI_PAGE_NOT_FOUND`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.6 `causoryn_wiki_search`

Escaped FTS5 search over one published `WikiSnapshot`.

```ts
export const WikiSearchInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  query: z.string(),                          // trimmed, inner whitespace collapsed; empty → INVALID_ARGUMENT
  snapshotId: z.string().min(1).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
  // Filters: applied to the FTS candidates before ranking
  kinds: z.array(WikiPageKindSchema).optional(),   // keep only these page kinds
  scope: z.string().min(1).optional(),             // workspace-relative path prefix of cited evidence files
  language: z.string().min(1).optional(),          // indexed language id of cited evidence files
  revision: z.string().min(1).optional(),          // retained wikiSnapshotId or revisionRef (alternative to snapshotId)
  resolution: z.enum(["verified", "heuristic", "unresolved"]).optional(), // pages with a non-structural link of that resolution
});

// data = WikiSearchResultSchema + stale
export const WikiSearchResultSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  workspaceId: z.string(),
  query: z.string(),                // normalized query
  matchExpression: z.string(),      // the escaped FTS5 phrase actually bound
  totalMatches: z.number().int().nonnegative(),
  hits: z.array(WikiSearchHitSchema),
  nextCursor: z.string().nullable(),
  skippedRankLegs: z.array(z.enum(["graphProximity"])),
});

export const WikiSearchHitSchema = z.strictObject({
  pageId: z.string(), kind: WikiPageKindSchema, title: z.string(), route: z.string(),
  freshness: FreshnessSchema,
  qualifiedSymbol: z.string().nullable(), apiRoute: z.string().nullable(), module: z.string().nullable(),
  snippet: z.string(),              // FTS5 snippet(): "[" … "]" markers, "…" ellipsis, 12 tokens
  matchedFields: z.array(z.enum(["title", "qualifiedSymbol", "apiRoute", "module", "tags", "body"])),
  evidenceIds: z.array(z.string()), // deduplicated evidence IDs from the page's sections
});
```

- **Query escaping:** the whole normalized query becomes one FTS5 phrase (`"..."`, inner quotes doubled) bound as a parameter, so operators such as `AND`, `OR`, `NEAR`, `*`, `:` are matched as text. Multi-word queries therefore match the words as an adjacent phrase.
- **Ranking** (`search-ranking.ts`), highest first: exact case-insensitive match of the query against `qualifiedSymbol` or `apiRoute` > query contained in the title > query contained in the module > FTS5 `bm25()` (unweighted) > graph proximity > tie-break by title, then `pageId` (code-unit comparison, no locale). The MCP service never supplies proximity data, so `skippedRankLegs` is always `["graphProximity"]`.
- **Filters** (all optional, combined with AND; they run after the FTS match and before ranking, so `totalMatches` counts the filtered set and the same filtered query keeps the same order and cursors; all SQL is static and values are bound as parameters):
  - `kinds`: page kinds to keep (an unknown kind is rejected by the input schema before the handler runs; an empty list is `INVALID_ARGUMENT`).
  - `scope`: workspace-relative path prefix, at most 512 characters, without `..`, `.`, empty segments or a drive/absolute root (`INVALID_ARGUMENT` otherwise); a page matches when at least one of its sections cites an evidence file equal to the prefix or below that directory. Pages without file evidence (taxonomy roots, `no_data` pages, policy pages) never match a `scope`.
  - `language`: one of the indexed language ids (`typescript`, `javascript`, `csharp`, `python`, `go`, `rust`, `java`, `kotlin`, `php`; case-insensitive; `javascript` is the language the TypeScript analyzer writes onto `.js`/`.jsx`/`.mjs`/`.cjs` files; anything else is `UNSUPPORTED_LANGUAGE`); keeps pages that cite evidence files that the graph recorded in that language. Pages without source evidence are excluded. The filter needs the backing graph snapshot of the searched `WikiSnapshot` (`INDEX_NOT_READY` when it was pruned); the page set is derived once per (`wikiSnapshotId`, language) and kept in a bounded cache, so the backing graph snapshot is not reloaded on every search. The `scope` filter likewise reads a snapshot's section evidence paths once per snapshot.
  - `resolution`: keeps pages that are an endpoint of at least one non-structural (not `PARENT_OF`) link with this resolution, in either direction.
  - `revision`: selects a retained published snapshot by `wikiSnapshotId` or `revisionRef` instead of `snapshotId` (the newest snapshot with that `revisionRef` wins). Unknown tokens are `INVALID_REVISION`; snapshot-id- or commit-id-shaped tokens without a retained snapshot are `WIKI_REVISION_NOT_AVAILABLE`. Giving both `snapshotId` and `revision` that name different snapshots is `INVALID_ARGUMENT`.
- **Relevance transparency:** `matchedFields` comes from six static column-filtered FTS5 queries; no hidden vector or embedding score exists.
- **Token budget:** hits carry snippets and metadata only; fetch full sections with `causoryn_wiki_get_page`.
- The full candidate set of the snapshot is ranked before pagination (suitable for wikis with hundreds of pages).
- Errors: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `INVALID_REVISION`, `WIKI_REVISION_NOT_AVAILABLE`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.7 `causoryn_wiki_get_links`

Outgoing links, derived backlinks and broken-link diagnostics for one page.

```ts
export const WikiGetLinksInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1),
  direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
  linkKinds: z.array(WikiLinkKindSchema).optional(),
  snapshotId: z.string().min(1).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiGetLinksDataSchema = z.strictObject({
  wikiSnapshotId: z.string(), graphSnapshotId: z.string(), stale: z.boolean(),
  pageId: z.string(),
  direction: z.enum(["incoming", "outgoing", "both"]),
  outgoing: z.array(WikiLinkSchema),
  incoming: z.array(WikiLinkSchema),        // from the reverse index, not stored rows
  brokenLinkDiagnostics: z.array(BrokenLinkDiagnosticSchema),
  totalMatching: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
```

When the requested `pageId` is not in the snapshot, the same alias redirect as in `causoryn_wiki_get_page` applies (the `aliasRedirect` field and a warning; a heuristic candidate). `direction` is applied: only the selected side(s) are returned and counted in `totalMatching`. Pagination runs over outgoing-then-incoming links; `brokenLinkDiagnostics` lists the page's own broken outgoing links (filtered by `linkKinds`, not paginated) with `toRef: null`, because stored rows do not keep the raw target name. Errors: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `WIKI_PAGE_NOT_FOUND`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.8 `causoryn_wiki_get_versions`

Version history over the retained published `WikiSnapshot`s (newest 20 per workspace), with optional read-only Git ref resolution.

```ts
export const WikiGetVersionsInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),      // page version instead of snapshot revision
  refs: z.array(z.string().min(1)).min(1).max(200).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiVersionEntrySchema = z.strictObject({
  pageId: z.string().nullable(),
  revisionRef: z.string(),
  wikiSnapshotId: z.string().nullable(),
  builtAt: z.string().nullable(),
  availability: z.enum(["available", "not_available"]),
  notAvailableReason: z.string().optional(),
  contentHash: z.string().optional(),
  linkSetHash: z.string().optional(),
  templateVersion: z.string().optional(),
  coverage: z.strictObject({ status: CoverageStatusSchema }).optional(),
  // Retained-snapshot metadata; absent on not_available entries
  graphSnapshotId: z.string().optional(),
  status: z.enum(["ready", "partial"]).optional(),
  latest: z.boolean().optional(),               // true on the newest published snapshot
});

export const WikiGetVersionsDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  stale: z.boolean(),
  versions: z.array(WikiVersionEntrySchema),
  retention: z.strictObject({ keepLatest: z.number().int().positive(), retained: z.number().int().nonnegative() }),
  nextCursor: z.string().nullable(),
});
```

- Without `pageId` the entries are the retained published snapshots, newest first (each `available`, with `wikiSnapshotId`, `revisionRef`, `builtAt`, `graphSnapshotId`, `status`, `templateVersion`, `latest`). With `pageId` the entries are that page's versions in the retained snapshots (`contentHash`, `linkSetHash`, `templateVersion`, `coverage`); a page that exists in none of them is `WIKI_PAGE_NOT_FOUND`.
- `retention.keepLatest` is the retention limit (20) and `retained` the number of retained published snapshots. The limit is fixed in code (`WIKI_SNAPSHOT_RETENTION_LIMIT`); there is no configuration key.
- Each `refs` entry is validated (`assertValidGitRef`) and resolved with `git cat-file -t` through the hardened read-only Git runner (`execFile`, `shell: false`, subcommand allowlist, `-c` overrides; see [Security Pass](security-pass.md)). `working-tree` resolves without spawning Git, so it works in directories without `.git`. One unresolvable ref fails the whole call with `INVALID_REVISION`.
- A resolved ref that equals the `revisionRef` of a retained snapshot adds nothing extra (it is already listed); every other resolved ref becomes a `not_available` entry with a reason (never built in this data root, or pruned). There is no `snapshotId` input.
- Errors: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `WIKI_PAGE_NOT_FOUND`, `INVALID_REVISION`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.9 `causoryn_wiki_diff`

Structural differences between any two retained published `WikiSnapshot`s. Reads stored rows only; never touches the working tree or Git.

```ts
export const WikiDiffInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  base: z.string().min(1),               // wikiSnapshotId, or revisionRef, of a retained published snapshot
  target: z.string().min(1),
  pageId: z.string().min(1).optional(),  // single-page scope
});

export const WikiDiffDataSchema = z.strictObject({
  base: z.string(), target: z.string(),
  baseWikiSnapshotId: z.string(), targetWikiSnapshotId: z.string(),
  addedPages: z.array(z.string()),
  removedPages: z.array(z.string()),
  changedSections: z.array(z.strictObject({ pageId: z.string(), sectionKey: z.string() })),
  addedLinks: z.array(WikiLinkSchema),
  removedLinks: z.array(WikiLinkSchema),
  contractChanges: z.array(z.strictObject({
    contractId: z.string(),
    changeKind: z.enum(["added", "removed", "modified"]),
    summary: z.string(),
  })),
  coverageDelta: z.array(z.strictObject({
    pageId: z.string(),
    previous: CoverageStatusSchema,
    current: CoverageStatusSchema,
    reason: z.string().optional(),
  })),
  unresolvedDifferences: z.array(z.strictObject({ pageId: z.string(), reason: z.string() })),
});
```

- Side resolution (`resolveRetainedSnapshot`): a retained published `WikiSnapshot` ID of the workspace, or a `revisionRef` of a retained snapshot (when several share it, the newest wins). Since most snapshots share `revisionRef: "working-tree"`, use `wikiSnapshotId` values (from `causoryn_wiki_build` or `causoryn_wiki_get_versions`). A token with the shape of a snapshot ID or commit ID that matches no retained snapshot is `WIKI_REVISION_NOT_AVAILABLE` (pruned or never built; a pruned snapshot and one that never existed cannot be told apart); any other unknown token is `INVALID_REVISION`.
- `pageId` scope: page and section results are limited to that page, link results to links touching it, and `contractChanges` to records whose contract page ID equals it. A `removed` record carries the base ID and a `modified` record the target ID, so a base-only page scope may not show a `modified` record.
- Not paginated. `envelope.snapshotId` is the target ID; `envelope.status` is `partial` if either side is `partial`.
- Computation details: [§6.4](#64-diff-computations).
- Errors: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY` (no wiki data root), `INVALID_REVISION`, `WIKI_REVISION_NOT_AVAILABLE`, `WIKI_PAGE_NOT_FOUND`, `INVALID_ARGUMENT`, `INTERNAL_ERROR`.

### 8.10 `causoryn_wiki_annotate`

Adds, updates or removes an overlay note (a host-model proposal) on a wiki page, adds or removes a page alias, or lists orphaned notes (notes whose page is gone). It is the only wiki tool besides `causoryn_wiki_build` that writes, and it writes only to the wiki data root (`wiki_annotations`, `wiki_aliases`); it never changes generated wiki content and never writes workspace files. Registered for the `wiki` profile only (not `core`, not `full`).

**Consent model and honest limit.** `userApproved: true` is a confirmation flag the host sets; the model sets it itself, so it is **not proof** that the user consented, and the server cannot verify it. The tool description therefore asks the host model to ask the user and show the exact body before calling. Every note written over MCP is a host-model proposal: `authorKind: "host_model_proposal"`, `verified: false`, an `AI PROPOSAL` label on the page; the caller cannot choose the author (`authorKind` has been removed from the input). A human-authored note needs a separate flow the model cannot drive (the design intent describes a CLI or local-UI path); this release does not ship such a flow, so writing a human-authored note is not possible yet and is not marked as a finished capability ([§11](#11-limits-and-honest-gaps)).

```ts
export const WikiAnnotateToolInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  action: z.enum(["add_note", "update_note", "remove_note", "add_alias", "remove_alias", "list_orphans"]),
  userApproved: z.literal(true).optional(),          // required (true) for every action except list_orphans; a confirmation flag, not proof of consent
  pageId: z.string().min(1).optional(),              // add_note, add_alias, remove_alias
  sectionKey: z.string().min(1).max(64).optional(),  // note anchor [a-z0-9-]{1,64}; default "notes"
  body: z.string().max(4000).optional(),             // add_note / update_note; plain text, 1–4,000 characters
  noteId: z.string().min(1).optional(),              // update_note, remove_note
  expectedVersion: z.number().int().min(0).optional(), // update_note, remove_note: the annotationVersion you last read
  alias: z.string().max(200).optional(),             // add_alias, remove_alias; one line, up to 200 characters
});

export const WikiAnnotateDataSchema = z.strictObject({
  action: z.enum(["add_note", "update_note", "remove_note", "add_alias", "remove_alias", "list_orphans"]),
  changed: z.boolean(),                              // false on an idempotent repeat and on a listing
  wikiSnapshotId: z.string().nullable(),
  note: WikiPageNoteSchema.optional(),               // add_note / update_note
  removedNoteId: z.string().optional(),              // remove_note
  alias: WikiPageAliasSchema.optional(),             // add_alias
  removedAlias: z.strictObject({ pageId: z.string(), alias: z.string() }).optional(), // remove_alias
  orphans: z.array(WikiOrphanNoteSchema).optional(), // list_orphans: noteId, pageId, sectionKey, annotationVersion, authorKind, updatedAt, orphan: true, bodyPreview
  orphanCount: z.number().int().nonnegative().optional(), // list_orphans: true total
  truncated: z.boolean().optional(),                 // list_orphans: the list holds at most 100 entries
});
```

- **Plain text only.** Note bodies and aliases are stored verbatim after validation and are escaped when rendered, so no note content is ever interpreted as Markdown, HTML or a link. Because a person approves the text by reading it, nothing may hide from that reading, so these are rejected: control characters from the ASCII and Latin-1 control ranges (the next-line character included) other than tab (and line break in bodies), Unicode format characters (zero-width characters and joiners, direction-changing bidi marks and overrides, BOM, soft hyphen), the U+E0000 tag block, the line and paragraph separators (U+2028 / U+2029), unpaired surrogate halves, and the blank-looking characters that are not format characters but make a note or alias look empty: the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), the Braille blank (U+2800) and a variation selector that does not follow a base character (one after a letter or an emoji stays allowed). Ordinary letters, symbols, emoji without joiners, the no-break space and the ideographic space are accepted; an alias is one line.
- **Deterministic and idempotent.** A note ID is `note:` + sha256 of `[workspaceId, pageId, sectionKey, authorKind, body]`; adding the same note twice returns the existing note with `changed: false`. Adding an existing alias is likewise a no-op.
- **Optimistic concurrency.** `update_note` and `remove_note` must carry the `expectedVersion` the caller last read; a stale value fails with `WIKI_NOTE_CONFLICT` and changes nothing. Each successful update increments `annotationVersion`; removal is one guarded `DELETE` on the same version.
- **Every note is a host-model proposal.** `authorKind: "host_model_proposal"` is stored with `verified: false` and rendered with an `AI PROPOSAL` label. `update_note` and `remove_note` never relabel, overwrite or delete a human-authored note that exists in the data root by another route (they reject it with `INVALID_ARGUMENT`).
- **`list_orphans`.** Lists notes whose page is not in the current `WikiSnapshot` (needs no `userApproved`; changes nothing, `changed: false`). Each entry carries `noteId`, `pageId`, `sectionKey`, `annotationVersion`, `authorKind`, `updatedAt`, `orphan: true` and a `bodyPreview` of at most 120 characters; the order is deterministic (page, section, id), at most 100 entries are returned, the true total is in `orphanCount`, and `truncated: true` marks a cut list. A listed note is removed with `remove_note` (`expectedVersion` = the listed `annotationVersion`).
- **Page check.** `add_note` and `add_alias` require a published `WikiSnapshot` (`INDEX_NOT_READY`) that contains the page (`WIKI_PAGE_NOT_FOUND`). Notes are keyed by the stable page ID, so they survive rebuilds; a page that later disappears marks its notes `orphan` without deleting them.
- **Bounds** (`LIMIT_EXCEEDED`): 50 notes per page, 2,000 notes per workspace, 20 manual aliases per page. Manual aliases carry `source: "manual"`; they are recorded and shown on the page only, not searched, and never produce a redirect. Aliases written by rename detection carry `source: "rename"` and are redirect candidates for `causoryn_wiki_get_page` / `causoryn_wiki_get_links` ([§5.7](#57-aliases)); `remove_alias` removes manual aliases only and refuses a rename alias with `INVALID_ARGUMENT`.
- **Not indexed, not exported.** Notes are not part of `causoryn_wiki_search` and not part of `causoryn_export_documentation(view="wiki")`; read them with `causoryn_wiki_get_page`.
- Annotations: `readOnlyHint: false`, `destructiveHint: true` (it rewrites notes in place and deletes overlay rows), `openWorldHint: false`.
- Errors: `WORKSPACE_NOT_AUTHORIZED`, `PATH_DENIED` (no wiki data root), `INDEX_NOT_READY`, `WIKI_PAGE_NOT_FOUND`, `WIKI_NOTE_CONFLICT`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.11 MCP resources

The design reserves a resource URI template `causoryn://wiki/{workspaceId}/{pageId}?snapshot={wikiSnapshotId}`. It is not implemented: the server advertises only the `tools` capability. MCP Apps or other interactive UI surfaces are not provided.

## 9. Write Permissions and Security Boundaries

### 9.1 Data-root rule

- `causoryn_wiki_build` and `causoryn_wiki_annotate` write only through `SqliteWikiStore` to the configured data root; neither has a code path that writes workspace files. The build reads the policy file `.causoryn/architecture.rules.yaml` and, for the timeline, the read-only Git history cache; it never writes either.
- `validateDataDbPath` (`context.ts`) checks an explicit `wiki.dataDbPath` fail-closed at startup: absolute path; no null byte; at least one authorized root; lexically outside every root; parent directory exists; the database file and its `-wal`, `-shm`, `-journal` sidecars must not be directories, dangling symlinks are rejected, and the real paths of the parent and of every existing artifact must lie outside the real path of every root (symlink and junction escapes are rejected). Violations stop the server with a configuration error.
- Under `--auto-data-dir`, the directory checks of `buildWorkspaceAutoConfig` apply instead ([§2.2](#22-data-root)).
- The configuration has no model-provider or API-key settings (no-LLM policy).

### 9.2 Read-only Git

`causoryn_wiki_get_versions` runs only `git cat-file -t <ref>` via the shared read-only runner in `packages/graph/src/git-read.ts`; `causoryn_wiki_diff` runs no Git at all. Neither runs `checkout`, `reset` or `clean`. The runner's environment hardening (including `GIT_NO_LAZY_FETCH=1`, which needs Git 2.45 or newer to take effect) is described in the [Security Pass](security-pass.md).

### 9.3 Offline wiki export

`exportWikiOffline` (`packages/wiki/src/export.ts`) writes a self-contained wiki (`index.html`, `markdown/index.md`, one `.md` per page) and is separate from the data root. It is reached through `causoryn_export_documentation` with `view: "wiki"` (core tool; see below) and is also a library function:

- Target directories are authorized by `OutputAccessPolicy` (`output.allowedOutputDirs`); a rejected target gets no files and no subdirectories.
- Each file is written atomically through `OutputAccessPolicy.publishFile`: a temp file with a random name that the export creates itself in the target directory (`flag: "wx"`; mode `0666` narrowed by the umask), then a rename onto the target. The directory must stay the authorized, link-free directory up to the rename, and before writing and again before the rename the entry at the temp path must be the file of the export's open descriptor (otherwise `wiki/output-path-denied`, nothing published). Only that temp file is ever removed; an existing file at any other temp-like path, such as `<target>.tmp`, is never followed, removed or reused. The file set as a whole is not transactional: if a later file fails, earlier files remain.
- HTML: every dynamic value is escaped; CSP `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`; no scripts, external resources, CDN or telemetry; navigation only through same-document anchors; source paths shown as text, no `file://` links; raw `http(s)://` strings in body text are defanged.
- Markdown: table cells and headings are escaped; inline HTML and image embeds in section bodies are neutralized. The shared `@causoryn/domain` helpers also defang bare `https://` / `www.` autolinks, write every `@` as `&#8203;@&#8203;` (zero-width spaces on both sides, so no email link or `@`-mention forms) and escape `&` as `\&`.
- File names: sanitized slugs with deterministic ID suffixes on collisions and for Windows reserved device names (`con`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`, …); remaining collisions are rejected, never overwritten.
- Annotations are not exported.

**`causoryn_export_documentation(view="wiki")`.** The core tool exports the latest published `WikiSnapshot` through this function and `OutputAccessPolicy`, so the rules of every other export apply (an undeclared output directory is `EXPORT_NOT_ALLOWED`, unsafe paths are `PATH_DENIED`, files are written atomically, nothing is written into the workspace). `format` must be `html` or `markdown` (both write the same file set; any other format is `INVALID_ARGUMENT`); the file names are fixed, so `fileName`, `options` and `annotations` are rejected with `INVALID_ARGUMENT`. Without a published wiki the result is `INDEX_NOT_READY`. The response keeps the common export fields (`path` is the `index.html` path, `bytes`, `atomic`) and adds `view: "wiki"` and a `wiki` summary (`wikiSnapshotId`, `outputDir`, `fileCount`, and `files[]` with `relativePath`, `path`, `bytes`). The export never contains overlay notes: there is no `includeManualNotesInExport` switch (notes stay out of every export by default). The tool lives in the `core` profile and is unchanged for every other `view`.

### 9.4 Write-permission matrix

| Tool / flow | Writes | Target |
|---|---|---|
| `causoryn_wiki_build` | yes (`readOnlyHint: false`) | Wiki SQLite data root only (snapshots, retention pruning, rename aliases) |
| `causoryn_wiki_annotate` | yes (`readOnlyHint: false`, `destructiveHint: true`) | Wiki SQLite data root only (`wiki_annotations`, `wiki_aliases`); every action except `list_orphans` needs `userApproved: true` (a confirmation flag, not proof of the user's consent) |
| `causoryn_wiki_get_tree`, `causoryn_wiki_get_page`, `causoryn_wiki_search`, `causoryn_wiki_get_links` | no (`readOnlyHint: true`) | — |
| `causoryn_wiki_get_versions` | no (`readOnlyHint: true`) | — (read-only Git; `working-tree` without Git) |
| `causoryn_wiki_diff` | no (`readOnlyHint: true`) | — (stored snapshots only) |
| `causoryn_status` with `action: "refresh"` (legacy `causoryn_refresh_index` in `full`) | yes | Graph index only; does not rebuild the wiki |
| `causoryn_export_documentation` | yes | `output.allowedOutputDirs` only; `view: "wiki"` writes the offline wiki there |
| Annotation create / update / delete | yes | `causoryn_wiki_annotate` only (host-model proposal notes); no CLI command and no flow that writes human-authored notes |

Of the eight wiki tools, only `causoryn_wiki_build` and `causoryn_wiki_annotate` write, and only to the external SQLite data root.

## 10. Tests and Acceptance Criteria

| Area | Acceptance criterion | Covered by |
|---|---|---|
| Hierarchy | The TypeScript orders fixture (`examples/fixture-ts-orders`) yields 12 roots in taxonomy order, child pages for modules / endpoints, and explicit `no_data` / `partial` states | `packages/wiki/test/wiki-projection.test.ts`, `packages/mcp-server/test/wiki-tools.test.ts` |
| Bidirectional links | Every outgoing link is found through the target's backlink query in the same snapshot; `verified` links carry evidence | `packages/wiki/test/wiki-links.test.ts`, `wiki-tools.test.ts` |
| Search ranking | An exact symbol or route match (for example `CreateOrder`, `post /orders`) ranks above generic body matches; `matchedFields` and `evidenceIds` are returned | `packages/wiki/test/wiki-search.test.ts`, `wiki-tools.test.ts` |
| Versioning | A diff between wikis built from two Git commits reports added pages, links, changed sections and coverage deltas and leaves the working tree untouched | `wiki-tools.test.ts` |
| Incremental build | Changing one service regenerates only affected pages; independent pages keep their `contentHash`; fallbacks report `fallbackReason` | `packages/wiki/test/wiki-incremental.test.ts`, `packages/mcp-server/test/wiki-build-incremental.test.ts` |
| Annotations | Two consecutive rebuilds leave annotation rows byte-for-byte intact; removed pages mark notes `orphan` without data loss; stale versions raise `wiki/annotation-conflict` | `packages/wiki/test/wiki-overlay.test.ts`, `packages/storage-sqlite/test/wiki-annotation-overlay.test.ts` |
| Notes and aliases tool | `causoryn_wiki_annotate` writes only the data root, needs `userApproved: true` (a confirmation flag, not proof), writes every note as an `AI PROPOSAL` / `verified: false` host-model proposal (there is no `authorKind` input), leaves human-authored notes alone, is idempotent, returns `WIKI_NOTE_CONFLICT` on a stale `expectedVersion`, escapes note bodies and rejects invisible or direction-changing characters, enforces the bounds, lists and removes orphaned notes; `causoryn_wiki_get_page` returns the overlay | `packages/mcp-server/test/wiki-surface-tools.test.ts`, `wiki-annotate-hardening.test.ts` |
| Alias redirect | a vanished `pageId` resolves in `causoryn_wiki_get_page` / `causoryn_wiki_get_links` to the most confident snapshot page through a recorded rename alias; the response carries a warning and `aliasRedirect`; the redirect is heuristic | `packages/mcp-server/test/wiki-alias-redirect.test.ts` |
| Narrow persist and FTS equivalence | section rows of copied pages are copied with one SQL statement and the FTS documents are written with one `indexWikiFts` call; rows (FTS included) equal a full build; the persist stays within budget on 20 retained snapshots and thousands of pages | `packages/mcp-server/test/wiki-persist-narrow.test.ts`, `wiki-surface-build.test.ts`, `packages/storage-sqlite/test/wiki-surface-store.test.ts` |
| Extras hardening | colliding policy ids, skipped timeline revisions and fixed `no_data` reasons | `packages/wiki/test/wiki-extras-hardening.test.ts`, `packages/mcp-server/test/wiki-extras-surface.test.ts` |
| Version history | Retention keeps the newest 20 snapshots; diff between any two retained snapshots; a pruned or unknown snapshot is `WIKI_REVISION_NOT_AVAILABLE`; `SCHEMA_VERSION` unchanged | `packages/storage-sqlite/test/wiki-surface-store.test.ts`, `wiki-surface-tools.test.ts` |
| Surface roots and pages | Business Flows, Onboarding, Timeline, component, symbol and policy pages come from bounded engines with honest `no_data`; `supportedPageKinds` follows adapter capabilities; file-level `IMPORTS` become `DEPENDS_ON` links when the file declares exactly one page, otherwise they are counted and warned about | `packages/wiki/test/wiki-surface-projection.test.ts`, `packages/mcp-server/test/wiki-surface-build.test.ts`, `packages/mcp-server/test/wiki-link-attribution.test.ts` |
| Narrow incremental | An incremental build equals a full rebuild row for row (FTS rows and search hits included) and copies unchanged pages and links | `packages/mcp-server/test/wiki-surface-build.test.ts`, `wiki-persist-narrow.test.ts` |
| Search filters | `kinds`, `scope`, `language`, `revision`, `resolution` filter before ranking; invalid values are `INVALID_ARGUMENT` (a `language` no analyzer covers is `UNSUPPORTED_LANGUAGE`) | `packages/wiki/test/wiki-search-filters.test.ts`, `wiki-surface-tools.test.ts`, `wiki-search-cache.test.ts` |
| Wiki export | `causoryn_export_documentation(view="wiki")` writes the offline wiki inside `output.allowedOutputDirs` only and never exports notes | `wiki-surface-tools.test.ts` |
| Uncertainty | Unresolved edges produce `partial` sections and are never shown as `verified` links | `wiki-projection.test.ts`, `wiki-links.test.ts` |
| Contract changes | `added` / `removed` / `modified` records and the missing-graph fallback | `packages/wiki/test/contract-changes.test.ts`, `wiki-tools.test.ts` |
| Storage | Atomic publish, `failed` on error, no lingering `building` lock, FK and `CHECK` constraints | `packages/storage-sqlite/test/wiki-store.test.ts`, `wiki-tools.test.ts` |
| Security | Data root inside the workspace or behind a symlink/junction stops the server; export HTML is escaped, CSP-restricted and makes no network requests | `wiki-tools.test.ts`, `packages/wiki/test/wiki-export.test.ts` |

Each wiki tool has positive, negative and partial-result cases in `wiki-tools.test.ts`. For current pass/fail evidence see [Implementation Status](implementation-status.md).

## 11. Limits and Honest Gaps

**Limits**

| Limit | Value |
|---|---|
| `limit` (tree, page sections, search, links, versions) | default 50, maximum 200 |
| `depth` (`causoryn_wiki_get_tree`) | 1–8 |
| `refs` (`causoryn_wiki_get_versions`) | 1–200 |
| Search snippet | 12 tokens |
| Template version | `1.3.0` |
| Retained wiki snapshots | newest 20 per workspace (`WIKI_SNAPSHOT_RETENTION_LIMIT`) |
| Notes | 4,000 characters per body; 50 per page; 2,000 per workspace; manual aliases 20 per page, 200 characters each |
| Extras | flows: 20 seeds / 3 per seed / 6 hops / 60 kept; timeline: at most 8 revisions, cache-only; policies: 100 rules; every text sanitized to one line of at most 300 characters |
| Page kinds from the graph | `module`: at most 500 (the modules with the most files); `component` and `symbol`: at most 300 each; file-level import links are produced, in a snapshot without the Module layer, only for single-declaration files (with the layer they roll up to the Module page) (no fan-out and no separate cap for this path) |
| Concurrent builds | one `building` row per workspace and graph snapshot |

**Gaps (not implemented or partial)**

1. The graph-proximity rank leg of search is never fed (`skippedRankLegs` is always `["graphProximity"]`). The search `language` filter excludes pages without source evidence (taxonomy roots, `no_data` pages) and needs the backing graph snapshot, which graph retention can have pruned.
2. Only `PARENT_OF`, `DEPENDS_ON`, `CALLS` and `IMPLEMENTS` links are generated; `DOCUMENTS`, `PRODUCES`, `CONSUMES`, `TESTED_BY`, `FLOWS_TO`, `RELATED_CONTRACT`, `CHANGED_IN` are schema-only. The `tags` search column is always empty. File-level `IMPORTS` edges become `DEPENDS_ON` links: with the derived Module layer they roll up to the Module page, and in a snapshot without the layer they are inferred through a file's declarations (at most 4 per file) and always `heuristic`.
3. The Business Flows, Onboarding and Timeline roots depend on graph engines and history: no `Endpoint` seed, an engine failure or fewer than two analyzable revisions leaves the root `no_data` with a reason. Plain builds record `revisionRef: "working-tree"`, so the timeline stays `no_data` until builds with distinct commit-like `revision` labels (or a populated history cache) exist; non-commit or unresolvable retained labels are skipped and the skipped count is reported; the build never analyzes a commit itself. Policy pages carry no graph evidence references. The Tests & Quality `coverage-gaps` section is always `no_data`.
4. No automatic wiki rebuild after re-indexing (`wiki.autoBuildOnSnapshot` does not exist); call `causoryn_wiki_build` explicitly.
5. Narrow incremental persistence copies unchanged pages and links, but still writes the page, version and parent rows of every new `WikiSnapshot`; extras-driven pages are always regenerated. Graph snapshot retention keeps only the two newest published graph snapshots, so after further re-indexes an incremental build falls back to full (previous graph gone) and `contractChanges` for older wiki pairs is `[]` with a warning.
6. The wiki retention limit (20) is fixed in code, not configurable (`historicalSnapshotRetention` does not exist). A pruned snapshot and a never-built one are indistinguishable: both are `WIKI_REVISION_NOT_AVAILABLE` when the token looks like a snapshot or commit ID. Retention and rename-alias recording run after publish and are best-effort: a failure is a build warning, not a failed build.
7. `revisionRef` defaults to `working-tree` and is not tied to a Git commit unless the build was given a `revision` label. `supportedPageKinds` follows the adapters' framework-linker capability; with the eight shipped adapters every page kind is supported, so it changes no behaviour today.
8. Rename detection (`detectWikiRenames`) matches only pages that cite evidence files (a function with no call edge has none) and only an unambiguous one-to-one rename of the same page kind; everything else is reported as a removed plus an added page. Notes are not searchable or exportable (no `includeManualNotesInSearch` / `includeManualNotesInExport` options exist). `causoryn_wiki_annotate` is available in the `wiki` profile only, not in `full`.
9. The tool description string of the core `causoryn_export_documentation` tool does not mention `view: "wiki"`; the `view` parameter description does.
10. A note write needs the host to pass `userApproved: true`; the model sets that flag itself and it is **not proof** that a human approved (the server cannot verify that). For that reason every note written over MCP is a host-model proposal (`authorKind: "host_model_proposal"`, `verified: false`, `AI PROPOSAL` label); the caller cannot choose the author and `authorKind` has been removed from the input. A human-authored note needs a separate flow the model cannot drive (the design intent describes a CLI or local-UI path); **this release does not ship such a flow**, so writing a human-authored note is not possible yet (an honest limit, not a finished capability). `update_note` and `remove_note` never change or delete a human-authored note that exists in the data root by another route.
11. MCP resources for wiki pages are not published.
12. Warning, reason and summary texts, error messages and generated Markdown labels are English free text; clients should key on codes and enum values, not on message wording.
13. Planned configuration keys (`enabled`, `autoBuildOnSnapshot`, `includeManualNotesInSearch`, `includeManualNotesInExport`, `historicalSnapshotRetention`, `offlineExportDefault`) and planned metrics (`wiki_projection_duration`, `wiki_fts_update_duration`, `wiki_stale_queries`, `wiki_orphaned_notes`, …) do not exist; the strict config schema rejects these keys. `pagesRegenerated` and `brokenLinks` are reported in `causoryn_wiki_build` responses.
14. Orphaned notes (the page they belong to is gone from the current snapshot) are kept untouched in the data root; `causoryn_wiki_annotate` `action: "list_orphans"` lists them (note ID, version, page ID, `orphan` flag and a short body preview; at most 100 rows with the true total in `orphanCount` and a `truncated` flag; deterministic order) and `remove_note` removes them. `causoryn_wiki_get_page` still shows only the notes of existing pages, so an orphaned note reappears if its page returns.

## 12. Related Documentation

- [Documentation Hub](README.md) · [5-Minute Quickstart Tutorial](tutorial-5-minutes.md)
- [MCP Tool Contracts](tool-contracts.md) — tool profiles, envelope, error codes, write-permission summary
- [CLI & Configuration](cli-and-configuration.md) — `--tool-profile`, `CAUSORYN_TOOL_PROFILE`, `--auto-data-dir`, `wiki.dataDbPath`, data directory layout
- [Architecture Overview](architecture.md) — package map and storage layout
- [Security Pass](security-pass.md) — read-only Git hardening and export safety
- [Prompting & Architecture Portals Guide](prompting-and-architecture-portals.md) — `causoryn_export_documentation`
- [Implementation Status](implementation-status.md) · [Türkçe Spesifikasyon](../wiki-spec.md)
