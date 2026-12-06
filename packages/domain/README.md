# @causoryn/domain

Pure domain core defining Causoryn's graph/evidence contracts, deterministic SHA-256 IDs, branded types, and Ring 0 ports with zero Node.js I/O.

## Agent Map

- **Onion Ring:** `Ring 0` — Pure Domain & Port Contracts
- **Public Entrypoints:** `src/index.ts` (`@causoryn/domain`), `src/ports/index.ts` (`@causoryn/domain/ports`)
- **Allowed Dependencies:** Own modules and `zod` only (zero `@causoryn/*`, zero `node:*`).
- **Forbidden Dependencies:** All `@causoryn/*` packages, `causoryn`, `adapters/*`, all Node.js built-ins (`node:*` and every bare name in `module.builtinModules`, e.g. `fs`, `net`, `http`), dynamic `import()`, and `require()`.
- **Test Command:** `npx vitest run packages/domain/test`

### Key Modules

- `src/graph-kinds.ts`, `src/graph-types.ts`, `src/graph-schema.ts` — 27 node kinds, 20 edge kinds, resolution levels, and Zod schemas; `graph-kinds.ts` also holds the contract-kind predicate (`INDEXED_CONTRACT_NODE_KINDS`: the three kinds the contract index creates, `ContractVersion` is not created by anything; `isContractNodeKind`) and the exact-name tie-break (`preferCodeNodes`: workspace definitions, then contract nodes, then `UnknownExternal` placeholders; it leaves a placeholder next to a definition to the caller: `find_symbols` and the MCP symbol resolver drop it, `analyzeImpact` and the graph business-flow seed lookup do not) that keep contract nodes out of code-symbol resolution.
- `src/derived-layer.ts` — the one definition of the derived Package/Module layer: a node is a layer node when its kind is `Package` or `Module` **and** it has no source location (`isDerivedLayerNode`). Everything else is built on it: `isNameResolvableNode`, `isLayerEdge`, `isStructuralContainment`, `layerEdgeFilter(startIds, nodeById)` (the edge skip shared by impact, business flow and symbol context: it skips layer edges unless a start node is itself a layer node), and `isDerivationEvidence` (with `DERIVATION_EVIDENCE_KIND_PREFIX`). **Adapters must not emit a location-less Package or Module node**: that is the layer's own shape, so the indexing assembly refuses it. A Package/Module that carries a location is an ordinary node in every consumer, and the SQLite summary uses the same rule (`relative_path IS NULL`).
- `src/derived-layer-view.ts` — `withoutDerivedLayer(snapshot)`: the snapshot as it reads without the derived Package/Module layer (nodes, edges and evidence only the layer cites removed); every consumer that is not about the layer reads this view.
- `src/ids.ts`, `src/canonical-json.ts`, `src/sha256.ts`, `src/streaming-sha256.ts` — Content-addressed SHA-256 IDs and streaming snapshot hashes.
- `src/snapshot.ts`, `src/snapshot-hash.ts`, `src/finalize.ts`, `src/validation.ts` — Deep-frozen immutable snapshot builder and graph invariant checks.
- `src/branded.ts`, `src/symbol-tokens.ts`, `src/markup-escape.ts` — Branded path/ID types (`CanonicalRootPath`, `RelativePath`, `SnapshotId`, `WorkspaceId`), FTS5 tokenization, and escaping.
- `src/ports/{graph-repository,io-ports,indexing-adapters}.ts` — Ring 0 dependency-inversion ports (`GraphRepository`, `SymbolSearchStore`, `GitReader`, `SourceRevisionReader`, `WikiArtifactWriter`, `ExecutableResolver`, `IndexingAdaptersPort`).
- `src/ports/{contract-indexing,diagnostic}.ts` — The index-time contract port (`ContractIndexingPort`, its input/result/limit DTOs and the spec-path predicate `isContractSpecPath`) and the leaf `AdapterDiagnostic` type shared by it and the language-adapter ports (a leaf file, so the two port files do not import each other).
- `src/ports/contract-registrations.ts` — The one conversion of an adapter `Endpoint` node and its `ROUTES_TO` edges into `ContractIndexEndpoint`s (`registrationsOf`, `symbolKey`, `HANDLER_NODE_KINDS`, `ATTACH_POINT_NODE_KINDS` and the neutral `ContractRoute*` shapes; a TypeScript `Endpoint` has a proven handler only when a framework linker identified it). It lives in Ring 0, next to the port types, because the indexing layer (Ring 1) may reach the contract implementation only through `ContractIndexingPort` while the `causoryn_detect_contract_drift` tool must read registrations the same way; a pure function with no I/O, like `isContractSpecPath`.
