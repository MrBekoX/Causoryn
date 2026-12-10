# Go Worker stdin/stdout Protocol — v1

> Field names match the `createSnapshot` INPUT contract in
> `packages/domain/src/snapshot.ts` (`SnapshotNodeInput` / `SnapshotEdgeInput` /
> `SnapshotEvidenceInput` — ID-less, with `NodeRef` endpoints). The wire pattern follows
> `native/roslyn-worker/PROTOCOL.md` v1. The source of truth for the resolution rules below is
> `internal/analyze/analyze.go` and `internal/analyze/routes.go`.

**Causoryn Go sidecar worker** — a local, deterministic Go analyzer that runs no LLM. The
process reads requests line by line from stdin, answers each request with exactly one JSON line,
and never writes to the user's workspace (analysis is entirely in memory: `go/parser` receives
the sources from stdin and nothing is compiled on disk).

- **Transport:** local stdio; line-delimited JSON (every message is exactly one line).
- **Encoding:** UTF-8 without BOM; newlines inside JSON are `\n` escapes, so framing never breaks.
- **stdout discipline:** stdout carries ONLY protocol lines; all logs go to `stderr` (prefix
  `[go-worker] `).
- **Encoding rule:** JSON keys are the domain field names (camelCase); optional fields are
  omitted instead of `null`. The only exception is `id`, which is an explicit `null` in error
  responses when the request line could not be parsed.
- **Dependencies:** Go standard library only (`go/parser`, `go/ast`, `go/token`,
  `crypto/sha256`, `encoding/json`); `go.mod` declares no external module.

## 1. Message framing

```
stdout ← {"id":...,"status":"ready",...}\n     (exactly one line per request)
stderr ← [go-worker] ...                       (logs; not part of the protocol)
```

- The client starts the worker process and writes request lines to its stdin.
- Every non-empty line is a request; empty lines are skipped silently.
- The process exits with code `0` when the client closes stdin (EOF), and with `1` only if the
  stdio pipe itself breaks.
- A final non-empty line without a trailing newline is still processed as a request.

## 2. Request — `type: "analyze"`

```json
{
  "id": "fixture-go-1",
  "type": "analyze",
  "protocolVersion": "1",
  "files": [
    { "path": "cmd/app/main.go", "content": "... source code ..." }
  ],
  "moduleFiles": [
    { "relativePath": "go.mod", "content": "module example.com/app\n\ngo 1.27\n" }
  ],
  "maxNodes": 100000
}
```

| Field | Type | Rule |
|---|---|---|
| `id` | string \| number | **Required.** Echoed verbatim (as raw JSON) in the response. |
| `type` | string | **Required.** Only `"analyze"` is supported. |
| `protocolVersion` | string | Optional. If present it must be `"1"`. |
| `files` | array | **Required, at least 1.** In-memory bag of Go sources. |
| `files[].path` | string | **Required.** Workspace-relative POSIX path. Absolute paths (including drive letters) and `""` / `.` / `..` segments are rejected. The same path cannot appear twice. |
| `files[].content` | string | **Required.** Full source text. |
| `moduleFiles` | array | Optional. `go.mod` files used for exact import resolution (section 3, "Package identity"). At most `MaxFileCount` entries. |
| `moduleFiles[].relativePath` | string | **Required.** Workspace-relative POSIX path of the `go.mod` file (same path rules as `files[].path`; duplicates rejected). Note the key is `relativePath`, not `path`. |
| `moduleFiles[].content` | string | **Required.** Full `go.mod` text; only the `module` directive is read. |
| `maxNodes` | integer | Optional. Response node budget; must be within `1..MaxResponseNodes`, otherwise `INVALID_ARGUMENT`. Defaults to `MaxResponseNodes`. |

An unknown field in the request object, in `files[]` or in `moduleFiles[]` → `INVALID_ARGUMENT`
(strict schema, the same discipline as Zod `strictObject`).

The Causoryn indexing pipeline sends every `go.mod` file of the workspace inventory as
`moduleFiles` (`packages/indexing/src/index-service.ts`). Direct callers that omit it get the
weaker no-`go.mod` rules described below.

### Resource limits (size limits only)

| Limit | Value | Behavior when exceeded |
|---|---|---|
| `MaxRequestLineChars` | 64,000,000 chars | The line is DISCARDED up to its newline; a response with `id: null` and `LIMIT_EXCEEDED` is written and the loop continues. |
| `MaxFileCount` | 5,000 files per request (also applies to `moduleFiles`) | Request rejected: `LIMIT_EXCEEDED`. |
| `MaxFileContentBytes` | 2,000,000 bytes per file (UTF-8; also applies to `moduleFiles`) | Request rejected: `LIMIT_EXCEEDED`. |
| `MaxResponseNodes` | 250,000 nodes per response | When the hard ceiling or the request budget is reached, the extra nodes are NOT emitted and edges whose endpoints were not emitted are dropped too (no dangling edges). The response gets a `RESPONSE_TRUNCATED` diagnostic and `status: "partial"` — truncation is never silent. |
| `MaxRenderedTextBytes` | 200 bytes per call-expression text | Call-expression text (UnknownExternal names, including bare identifiers and route handler texts, and the rationales that quote it) is cut to its longest prefix of at most 200 bytes, on a UTF-8 rune boundary, followed by `...#` and the first 12 hex digits of the SHA-256 of the full text. Deterministic, and distinct texts stay distinct. Texts within the bound are unchanged; bounding adds no diagnostic. |
| `MaxQualifiedNameBytes` | 512 bytes per name | Declared qualified names (Function, Method, Class, Interface and Type nodes) and the import paths, package names and directories quoted in rationales, ambiguity reasons and candidate labels are bounded the same way (`...#<12 hex>` marker). |
| `MaxAmbiguityCandidates` / `MaxAmbiguityLabelBytes` | 64 candidates and 4,096 label bytes per ambiguity | Method, interface-method and package candidate lists are sorted and capped at the first 64 entries, and the listed labels together take at most 4,096 bytes (the first candidate is always listed), because every edge of an ambiguous call repeats the list. A capped list sets `candidatesTruncated: true` and `candidateCount` (the full count) on the `ambiguity`, and its `reason` ends with `Only the first <k> of <n> sorted candidates are listed (candidates truncated).`; a rationale that states the candidate count keeps the full count. |
| `MaxHashedTextBytes` | 65,536 bytes per call-expression text | Callee texts that share a start (call chains such as `a(x)()()` or `a(x).b().c()`) are hashed in one running SHA-256 pass. A text longer than this is not hashed: its digest is taken over its file and byte range instead, so it is still identified exactly. Digests of shorter texts are unchanged. |
| `MaxHashedBytesPerFile` | 4,000,000 hashed bytes per file | The content digests of one file's long callee texts hash at most this many bytes in total (nested callees with different starts share no running hash). Span groups are hashed in source order, so the cut is deterministic; past it every further long text gets the digest of its file and byte range. Ordinary files are far below it and their output is unchanged. |
| `MaxImportTargetFiles` | 8 files per import | One import links at most the first 8 non-test files (sorted by path) of the imported package directory. For a longer directory every edge's evidence rationale ends with `Linked the first 8 of <n> importable files by sorted path; <n-8> omitted.`; no warning is raised, so the result stays `ready`. The cap is small because every target edge repeats the spec's evidence and shares the `MaxResponseBytes` budget with the CALLS edges. |
| `MaxResponseBytes` | 40,000,000 bytes per response | Nodes, edges, evidence (counted twice) and warnings are charged at their serialized size. Once the budget is spent nothing more is admitted (File nodes excepted; edges never dangle; an edge keeps the evidence it has), call extraction stops, further warnings are replaced by one `further warnings were not emitted: the response size budget was reached`, and the response gets a `RESPONSE_TRUNCATED` diagnostic (`relativePath: ""`, `line: 0`, `response size budget exceeded (40000000 bytes of nodes, edges, evidence and warnings); …`) and `status: "partial"`. The budget stays below the adapters' default 64 MiB response cap. |
| `MaxResponseLineBytes` | 60,000,000 bytes per response line | A longer line (only reachable through diagnostics on top of a spent budget) is replaced by a `LIMIT_EXCEEDED` error (`response line exceeded the 60000000 byte limit`), which the adapters still accept. |

The limits are fixed (not configurable per request in protocol v1) and keep the behavior
deterministic for identical input. Function bodies whose AST walk depth exceeds 1000 are
EXCLUDED from call extraction; a `GO_AST_DEPTH` diagnostic and a warning are emitted once per
file and the result becomes `partial`.

## 3. Response — `status: "ready" | "partial"`

```json
{
  "id": "fixture-go-1",
  "protocolVersion": "1",
  "status": "ready",
  "worker": { "analyzerId": "go-worker", "analyzerVersion": "0.2.0" },
  "capabilities": {
    "astParse": true, "symbolResolution": false, "containsEdges": true,
    "callEdges": true, "importEdges": true,
    "routeDetection": "go-http-handlefunc-and-gin-echo-chi-registration-pattern",
    "frameworkLinkers": false
  },
  "coverageRatio": 0.587,
  "unsupportedConstructs": [
    "semantic-type-resolution", "inline-anonymous-route-handlers",
    "builtin-function-calls", "closure-call-attribution",
    "interface-satisfaction", "build-constraints"
  ],
  "warnings": ["..."],
  "diagnostics": [{ "relativePath": "...", "code": "GOPARSE", "message": "...", "line": 12 }],
  "nodes": [...], "edges": [...], "evidence": [...]
}
```

- `status: "ready"` → no diagnostics and no warnings; `"partial"` → at least one diagnostic or
  warning (when a parser fails, only what can be proven is reported). Diagnostics come from the
  `go/parser` `scanner.ErrorList` (code `GOPARSE`, 1-based line, `0` if unknown; the message
  is bounded at 200 bytes like call text, since a parser message can quote a token literal of
  any length) and from
  `RESPONSE_TRUNCATED` / `GO_AST_DEPTH`.
- `coverageRatio` = verified edges / all edges (4 decimals; `1.0` when there are no edges). The
  value in the example is illustrative; the adapter's fixture golden pins the real number.
- `evidence` = de-duplicated list of the evidence carried by the EMITTED edges; each edge also
  carries the same records in its own `evidence` field.
- `capabilities.symbolResolution: false` is an **honesty statement**: no `go/types` semantic
  model is used. The rules below are AST plus naming and path rules.

### Node fields (domain GraphNode equivalent — no IDs)

```json
{
  "kind": "Function",
  "qualifiedName": "services.NewOrdersService",
  "language": "go",
  "relativePath": "services/orders_service.go",
  "span": { "startLine": 12, "endLine": 18 },
  "attributes": {}
}
```

- `span` — optional (protocol v1 stays compatible: clients ignore an unknown field, and an
  older worker simply omits it). The 1-based, inclusive line range of the declaration, taken
  from `go/ast` `Pos()`/`End()` through the request's `token.FileSet`: `FuncDecl` for Function
  and Method nodes (from the `func` keyword to the closing brace; the doc comment is not part
  of the declaration), `TypeSpec` for Class/Interface/Type nodes (from the type name to the
  end of the type). It is the same range as the node's CONTAINS `ast-span` evidence. A node
  declared more than once in one file (two `init` functions) gets the smallest range that
  covers every declaration, so the result does not depend on visit order. File, Endpoint and
  UnknownExternal nodes carry no `span`. The adapter (`adapters/go/src/node-span.ts`) accepts
  the span only as positive integers with `startLine <= endLine` inside the analyzed file and
  binds it to that file's `relativePath` and source hash as the node `location`; anything else
  is dropped with one warning and the node keeps its file anchor.
- `kind` — limited to the domain node catalog; the worker cannot emit other kinds. Used kinds:
  `File`, `Class` (struct), `Interface`, `Type` (other type declarations), `Function` (top-level
  func), `Method` (func with a receiver), `Test` (Go unit tests and fuzz targets, see "Graph facts"),
  `Endpoint`, `UnknownExternal`.
- `qualifiedName` rules:
  - Top-level func: `<package>.<FuncName>` (e.g. `main.ordersHandler`).
  - Test: `<package>.<FuncName>` (the same scheme as a Function; a `package foo_test` test is
    `foo_test.TestX`). A Test node replaces the Function node of that declaration.
  - Method: `<package>.<TypeName>.<MethodName>` (pointer receiver `*T` → `T`; generic receiver
    `T[...]` → base name; e.g. `services.OrdersService.GetOrders`).
  - Type: `<package>.<TypeName>` (struct → Class, interface → Interface, other → Type).
  - File: the `relativePath` itself.
  - Endpoint: `"<METHOD> <path>"` (e.g. `"* /orders"`, `"GET /users"`).
  - UnknownExternal: the source text of the call expression (e.g. `json.NewEncoder(w).Encode`)
    or the bare identifier, bounded at 200 bytes (`MaxRenderedTextBytes`).
  - Function, Method and type names are bounded at 512 bytes (`MaxQualifiedNameBytes`).
  - `<package>` is the package clause name only. Two packages with the same name in different
    directories can therefore produce the same `qualifiedName`; their nodes stay distinct
    because the node key also includes `relativePath`.
- `attributes` — File: `sourceHash` (SHA-256 of the UTF-8 content, 64 hex); Endpoint: `method`
  and `path` (`http.HandleFunc` carries no HTTP verb, so `method` is `"*"`); Function, Method and Test
  with a body: `cyclomatic` (see "Cyclomatic complexity" below). `{}` for other kinds.

### Edge fields (domain GraphEdge equivalent — no IDs)

```json
{
  "kind": "CALLS",
  "from": { "kind": "Function", "qualifiedName": "main.ordersHandler", "relativePath": "main.go" },
  "to":   { "kind": "Method", "qualifiedName": "services.OrdersService.GetOrders", "relativePath": "services/orders_service.go" },
  "resolution": "heuristic",
  "evidence": [ { "kind": "ast-span", "span": {...}, "analyzerId": "go-worker", "analyzerVersion": "0.2.0", "rationale": "..." } ],
  "ambiguity": { "candidates": ["services.OrdersService.GetOrders"], "reason": "unique method name rule; ..." }
}
```

- `from` / `to` use the domain **NodeRef** shape (kind + qualifiedName + relativePath); there is
  NO ID field. IDs are derived deterministically by the domain normalizer (`createSnapshot`).
  **The worker never generates identities.**
- Edge kinds produced: `CONTAINS`, `CALLS`, `ROUTES_TO`, `IMPORTS`, `INHERITS`, `TESTS`
  (`capabilities.importEdges: true`). `IMPLEMENTS` is never produced (needs `go/types`).
  Protocol v1 stays compatible: the new kinds are members of the domain catalog, and an older
  client that only knows the previous three kinds skips them (the adapter maps by catalog).
- UnknownExternal nodes carry NO `relativePath` (a symbol outside the analysis set has no file).
- Edges with the same (kind, from, to) are merged into one edge; their evidence is merged and
  de-duplicated. Each edge keeps the set of its evidence keys, so a merge costs one key
  computation and one set lookup per evidence record.
- `ambiguity` carries `candidates` and `reason`. `candidatesTruncated: true` and
  `candidateCount` appear only when the candidate list was capped (`MaxAmbiguityCandidates`);
  an uncapped list keeps exactly the two fields.

### Evidence fields (domain Evidence equivalent — no IDs)

```json
{
  "kind": "ast-span",
  "span": { "relativePath": "main.go", "startLine": 38, "endLine": 38, "sourceHash": "<sha256-hex>" },
  "analyzerId": "go-worker",
  "analyzerVersion": "0.2.0",
  "rationale": "CALLS: ... (verified)."
}
```

- `span` is always present; lines are 1-based and match the source file content exactly.
- Evidence kinds: `ast-span` (CONTAINS, CALLS, TESTS, IMPORTS and INHERITS) and `route-registration` (ROUTES_TO).
  `route-registration` is the honest name for Go's route registration CALL pattern and must not
  be confused with C#'s `route-attribute` evidence; `Evidence.kind` is deliberately a free
  string in the domain schema.

### Package identity

- A Go package is keyed by **(directory of the file, package clause name)**. Files in the same
  directory with the same package clause form one package; packages with the same name in
  different directories (for example `cmd/api` and `cmd/worker`, both `package main`) are
  separate packages and are never linked to each other as `verified`.
- `_test` packages are not import targets, and `package main` is never an import target.
- `go.mod` module paths (from `moduleFiles`) map import paths to directories: an import path
  equal to a module path resolves to that module's root directory, and `<modulePath>/<sub>`
  resolves to `<moduleRoot>/<sub>`. When modules are nested, the longest matching module path
  wins.
- For an unaliased import resolved through `go.mod` to a directory that holds exactly one
  package, the declared package name is also accepted as the local name when it differs from
  the last path segment (for example directory `my-pkg` with `package mypkg`, or a `/v2` path).
  An unaliased import path that ends in a major-version element (`/v2`, `/v5`) also binds the
  element before it (`github.com/labstack/echo/v4` binds `echo`).
- **Module `replace`.** The `replace` directives of the go.mod that governs the importing file
  (single-line and block form) are read. A *local* replacement (`=> ./dir`, `../dir`, `/dir`)
  makes the import resolve to that directory of the analysis set (a module path that two
  go.mod files of the workspace declare is followed only through such a replacement). Any other
  replacement (another module version), or a module path that two go.mod roots declare without
  a replace, points at code the worker does not follow: the import is not mapped to a directory
  and the call is classified like an import outside the analysis set (row 8: `heuristic` +
  ambiguity, `UnknownExternal`).
- **Gated files.** A file is *gated* when whether it is compiled depends on the build
  configuration, which the worker does not know (no GOOS, GOARCH, tags or cgo setting): its name
  ends in a GOOS and/or GOARCH element (`go/build` `goodOSArchFile`, a trailing `_test`
  removed), its leading comments hold a `//go:build` or a legacy `// +build` line (whatever the
  expression says: `ignore`, `tools`, `linux`, `!windows` all gate it), or it imports `"C"`
  (cgo). A package-level name that several files of one package declare (possible only under
  build constraints) is ambiguous: every declaration is a candidate. A package name that only
  gated files declare does not make a directory ambiguous when an ungated file declares another
  one (a `//go:build ignore` `package main` next to a library).
- **Gate sets (`gateset.go`).** `G(file)` is the set of normalised build-constraint *terms* of a
  file: the top-level `&&` operands of its `//go:build` expression (or, without one, of every
  `// +build` line, read exactly as `go/build` `parseFileHeader` does: a `+build` line counts
  only inside the header that ends at a blank line), each other sub-expression being one term
  compared as text (`linux || darwin` and `darwin || linux` differ); the GOOS and GOARCH of the
  `_GOOS`, `_GOARCH`, `_GOOS_GOARCH` file name suffix, spelled as the tag (`linux`, `amd64`); and
  `cgo` for a file that imports `"C"`. An ungated file has the empty set. A fact from a source
  file S to a declaration in a file T keeps its resolution when `G(T)` is a subset of `G(S)`
  (T exists wherever S exists); otherwise it is capped as above. Terms are never evaluated.
  Two exact narrowings, both from the official source: (1) file name suffixes are exclusive: a
  candidate declaration whose GOOS suffix differs from the caller's (or GOARCH suffix differs)
  never builds together with it and is no competitor, except the pairs `matchTag` maps
  (`android`/`linux`, `illumos`/`solaris`, `ios`/`darwin`); `unix` is a tag, not a suffix;
  (2) when the governing go.mod has a `go` line 1.21 or later, a `go1.N` term with `N` at most
  that minor version is always true (the toolchain is at least the `go` line) and is dropped from
  the set; below 1.21, above the line, or negated (`!go1.N`) it stays a term. Tests do not use
  gate sets: a test in a gated file stays a Function node (Test / TESTS below).
- **Never-built files.** `go/build` `matchFile` never compiles a file whose base name starts with
  `_` or `.` (in any configuration), so no gate term can describe it: the target of a fact from
  such a file may be as ungated as the file itself. Every fact (`CALLS`, `IMPORTS`, `INHERITS`,
  `ROUTES_TO`, ...; not the structural `CONTAINS`) whose **source** file is a never-built file is
  at most `heuristic`, with the ambiguity reason `the source file '<path>' is never compiled`
  (`neverBuiltFile`, `capNeverBuilt` in `graph_builder.go`, applied where every edge is
  admitted). Only the file name counts: a directory that starts with `_` or `.` (or is `testdata`
  or `vendor`) is not covered by this rule (see Test / TESTS: its tests are candidates; its
  non-test calls keep their resolution). A function declared only in a never-built file is still a
  node, and a call to it from a built file is resolved as for any other declaration.

### Resolution rules — honesty table

Bare identifier calls and selector calls (`X.Sel(...)`) are classified as follows. Builtins
(`len`, `make`, `append`, `new`, ... — `goBuiltins` in `model.go`) never produce an edge.

| # | Pattern | resolution | Target |
|---|---|---|---|
| 1 | Bare identifier; a top-level func with that name exists in the SAME package (same directory + same package name) | `verified` | Function node |
| 2 | Bare identifier; builtin | — | No edge |
| 3 | Bare identifier; no such func in the same package (a func with that name in another directory does not count) | `unresolved` | UnknownExternal(name) |
| 4 | `alias.F()` where `alias` is an import local name and the import path resolves through a `go.mod` module path to a directory holding exactly one package: `F` is a top-level func of that package | `verified` | Function node |
| 5 | Same as 4, but `F` is not defined in that package | `unresolved` | UnknownExternal(call text) |
| 6 | Import path resolves through `go.mod` to a directory holding several packages, and more than one of them defines `F` | `unresolved` + ambiguity (candidates) | UnknownExternal(call text) |
| 7 | Import path resolves through `go.mod`, but the directory is not in the analysis set (or holds several packages of which at most one defines `F`) | `heuristic` + ambiguity | UnknownExternal(call text) |
| 8 | Import path matches no `go.mod` module, and the caller's file lies under a directory governed by a provided `go.mod` (the import is a standard-library or third-party package) | `heuristic` + ambiguity | UnknownExternal(call text) |
| 9 | No `go.mod` governs the caller: the import matches exactly one workspace package, by directory suffix (import path equals or ends with `/<dir>`) or, failing that, by package name; `F` is defined there | `heuristic` + ambiguity (reason names the match rule) | Function node |
| 10 | Same as 9, but `F` is not defined in the matched package | `unresolved` | UnknownExternal(call text) |
| 11 | No `go.mod` governs the caller and the import matches several workspace packages: more than one defines `F` | `unresolved` + ambiguity (candidates) | UnknownExternal(call text) |
| 12 | Same as 11, but exactly one matched package defines `F` | `heuristic` + ambiguity (all directory candidates) | Function node |
| 13 | Same as 11, but none of them defines `F` | `unresolved` | UnknownExternal(call text) |
| 14 | No `go.mod` governs the caller and no workspace package matches (standard-library or third-party package) | `heuristic` + ambiguity | UnknownExternal(call text) |
| 15 | Chained selector whose leftmost base identifier is an import local name (e.g. `json.NewEncoder(w).Encode`) | `heuristic` + ambiguity | UnknownExternal(call text) |
| 16 | `x.M()` / `x.field.M()` where `x` is not an import name and exactly one method named `M` exists in the analysis set | `heuristic` + ambiguity | Method node (unique method name rule) |
| 17 | `x.M()` and methods named `M` exist on more than one type | `unresolved` + ambiguity (candidates) | UnknownExternal(call text) |
| 18 | `x.M()` and `M` is only an interface method name (no concrete method in the set) | `heuristic` + ambiguity (candidates = `Interface.M`) | UnknownExternal(call text) |
| 19 | Selector with no match at all, a selector whose base is not an identifier, or another call form (func literal call, generic instantiation, ...) | `unresolved` | UnknownExternal(call text) |

`verified` is used only in rows 1 and 4 (and for named route handlers, below). Row 1 matches the
name to a top-level func declaration in the same package scope through `go/ast`. Row 4 requires
the exact `go.mod` module-path mapping; without `go.mod`, package-qualified calls are at most
`heuristic`. Candidate labels include the file path when two candidates share a `qualifiedName`.

**Local bindings (shadowing).** Before rows 1-4 apply, the name is looked up in the scopes of its
own file (go/parser object resolution, the scoping rules of the language specification). A
parameter, named result, local variable or constant, `for`/`if`/`switch`/`select` binding, local
type or type parameter hides the package-level function and the import of the same spelling:
a bare call `f()` whose `f` is bound locally is a call of a function value or a conversion and is
`unresolved` (UnknownExternal(name)); a selector call `alias.F()` whose `alias` is bound locally
is a call on a value (the method rules, rows 16-18), never a package call. A route handler
identifier follows the same rule. When go/parser drops the scopes of a file (nesting deeper than
its resolver limit) every name of that file counts as locally bound, so its calls are never
`verified`.

**Gated files.** `verified` (rows 1 and 4, handler and embedding targets) requires a single
declaration (after the declarations that the caller's file name suffix excludes are removed)
whose gate set is a subset of the gate set of the calling file (see Gate sets in Package
identity): a call inside a gated file to a function of the same file, of an ungated file or of
a file with the same or fewer terms stays `verified`; a call from an ungated file to a function
that exists only in gated files, or to a file with a term the caller lacks, is `heuristic` with
an ambiguity whose reason names the term. A name declared in several files of the package that
remain competitors gets one `heuristic` edge per declaration, each listing every candidate. A
package-qualified call (row 4) follows the same rule against the files of the imported package.

### Cyclomatic complexity (`attributes.cyclomatic`)

Every Function, Method and Test node whose declaration has a body carries `attributes.cyclomatic`:
a JSON integer `1 + D` in `1..100000`, where `D` is the number of decision points inside that
declaration's own body. A declaration without a body (an assembly or external `func f()`) carries
**no** key — never `0`. The value is a pure function of the source text (same file, same value on
every platform) and is computed in the same `go/ast` walk that measures the body depth
(`GO_AST_DEPTH` guard); there is no second parse.

| Construct | Counts |
|---|---|
| `if` (each one; an `else if` is a nested `if`, a plain `else` adds nothing; `if err != nil` is an ordinary `if`) | +1 |
| `for` in any form (three-clause, condition-only, infinite, `range`) | +1 |
| each non-default `case` of a `switch` / type switch (a `case a, b:` clause is one) and of a `select` | +1 |
| `&&`, `\|\|` | +1 per operator |

Not counted: `default`, plain `else`, `defer`, `go`, `goto` and labels, `break` / `continue` / `return`.

Nested bodies: only top-level declarations are nodes, so a function literal is never a separate node
and its decision points count toward the enclosing declaration; a literal outside any function (a
package-level `var`) belongs to no node. A node that several declarations share (two `init`
functions of one file) is one node with a widened `span`; its value is `1 + D1 + D2`.

Bounds: one linear pass per body (bodies never overlap, so the total work is linear in the file size);
a larger value is capped at `100000` with no diagnostic. A body deeper than the AST depth limit is
still skipped for call extraction (`GO_AST_DEPTH`) but keeps its exact value.

### Graph facts: Test/TESTS, IMPORTS, INHERITS

These follow the TypeScript adapter conventions (node names, edge direction, evidence spans);
the resolution labels stay honest because there is no `go/types`.

**Test / TESTS.** A function is a Test node when `go test ./...` would run it as a unit test
(`cmd/go` `isTest` + `isTestFunc`): it lives in a `_test.go` file whose name does not start with
`_` or `.`, that is not gated (see Package identity) and whose directory the `./...` pattern
enters (no `testdata`, `vendor` or `_`/`.`-prefixed element in the path, and no directory that an
`ignore` directive of the governing go.mod excludes, below); it has no receiver, no type parameters and no results; its name is `Test` or `Fuzz`
followed by nothing or by a rune that is not a lowercase letter (`Test`, `Test_x`, `TestÄ` yes;
`Testfoo`, `Testé` no); and its single parameter (at most one name) is `*testing.T` (Test) or
`*testing.F` (Fuzz), where `testing` is the local name the file binds to the import path
`"testing"` (or the unqualified `*T` / `*F` under a dot import). `TestMain`, `BenchmarkXxx`
(not run by a plain `go test`) and `ExampleXxx` stay Function nodes. A function of the Test shape in a gated file or in a
directory that `./...` skips is also a Function node (a Test node carries no resolution, and the
worker cannot say that `go test` collects it); it carries the attribute
`goTestCandidate` with the reason (build-configuration or `./...` pattern, or a `TestMain`: below). A `TestMain` that can finish before `m.Run` (a `return` or `os.Exit` before the first
statement that holds `m.Run`, `m.Run` under an `if`, `switch`, loop or `select`, or a parameter that is unnamed or `_`)
turns every Test node of its directory (package and external test package) into a Function node with
the attribute `goTestCandidate` ("its package's TestMain can exit before m.Run, so `go test` may run none of its tests") and no
`TESTS` edge: `go test` runs a test only when `m.Run` is reached. A `TestMain` that hands `m` to another
function (`os.Exit(run(m))`, `goleak.VerifyTestMain(m)`) is not read, nor is a path that ends in `log.Fatal` or `panic`.
When the TestMain never calls `m.Run` itself, the first statement that hands `m` on stands for the `m.Run` statement
(`code := run(m); os.Exit(code)`, `exitCode, err := testMain(m); ...; os.Exit(exitCode)`): an exit before it is an early
exit, and the statements after it are not read. A function literal that an expression, assignment or declaration
statement calls at once
(`os.Exit(func() int { defer ...; return m.Run() }())`, `func() { code = m.Run() }()`, `code := func() int {...}()`) is read in
place, outside the right operand of `&&`/`||`; a literal called inside an `if`/`else`, `switch`, loop or `select` branch (or by a
`defer` or `go` statement) runs `m.Run` only on that path: it is not read and caps the package, as is `m.Run` deeper
(a literal that is called later). Cost: a literal called in both branches of an `if` (`m.Run` on every path) and an
`if err := func() error {...}(); err != nil {...}` init that holds `m.Run` are capped.
The helper-process idiom (`if os.Getenv("GO_WANT_HELPER") != "" { ...; os.Exit(0) }`) is capped too.
The Test node has the
declaration `span`, `File CONTAINS Test` is `verified`, and every call in the test body is a
`CALLS` edge whose `from` is the Test node. When the call resolves to an in-workspace Function or
Method (not another Test, not UnknownExternal) a `TESTS` edge Test → target is also emitted with the
resolution and ambiguity of the CALLS edge (`verified` for rows 1 and 4, `heuristic` for the
unique-method-name rule, ...) and the call expression as `ast-span` evidence.

**go.mod `ignore` (Go 1.25+).** The `ignore` directives of a go.mod (single-line `ignore ./legacy`
and the block form, quoted paths allowed; `parseGoModIgnores` in `modules.go`) are read for
the files the module governs (the deepest go.mod that contains the file; a nested module has its
own). A directory is skipped by `./...` under the rule of `cmd/go/internal/search`
`IgnorePatterns.ShouldIgnore` (read together with `modload/search.go`): the directory path
relative to the module root is wrapped in slashes (`/legacy/sub/`); a pattern `./x` ignores the
directory `x` at the module root and everything below it (a prefix test on the wrapped path); a
pattern `x` ignores any directory path that contains the wrapped pattern (`/x/`), at any depth,
element by element (`leg` does not match `legacy`); wildcards are not supported; the module root
itself is never ignored. A test in an ignored directory is a `goTestCandidate` Function node like
one in `testdata`: no Test node and no `TESTS` edge. Its `CALLS` edges are unchanged (the call is
real when the package is built by naming it, which `go build ./legacy` does).

**IMPORTS.** One edge per import spec, from the importing File (test files included), in the
following order of decisions (blank and dot imports are imports; `import "C"` is the cgo
pseudo-package and is skipped):

| Import path | resolution | Target |
|---|---|---|
| Relative (`./x`, `../x`) or not canonical (empty, `.` or `..` element, leading or trailing `/`) | `unresolved` | UnknownExternal(path) |
| Maps through go.mod to a directory with exactly one importable package name (not `main`, not `_test`) in the analysis set | `verified` | the non-test `.go` files of that directory (sorted, at most `MaxImportTargetFiles`) |
| Same, but the directory holds several importable package names (build-constraint variants) | `heuristic` + ambiguity (file candidates) | all those files (same cap) |
| Maps through go.mod to a directory holding only `package main` or test files | `unresolved` | UnknownExternal(path) |
| Maps through go.mod to a directory with no source file in the analysis set | `heuristic` + ambiguity | UnknownExternal(path) |
| Matches no go.mod module and a go.mod governs the file: standard library (dot-less first element) or third-party | `heuristic` + ambiguity | UnknownExternal(path) |
| No go.mod governs the file and the path ends with a workspace directory (longest wins) | `heuristic` + ambiguity (never `verified`) | files of that directory (same rules and cap) |
| No go.mod governs the file and nothing matches | `heuristic` + ambiguity | UnknownExternal(path) |

Standard-library and third-party paths cannot be `verified` because the worker cannot prove the
package exists (the TypeScript adapter can, through the TypeChecker). `//go:build` lines and
GOOS/GOARCH file-name suffixes are not evaluated; they only form the gate set of a file, so
every non-test file of a directory counts. One IMPORTS edge goes to each file of the imported
package, and it keeps its resolution when the gate set of the imported file is a subset of the
gate set of the importing file (an import in a gated file of a package that has ungated files is
`verified` for those files); an edge to a file with another term, and an import whose target
files are all gated from an ungated file, is at most `heuristic` (`build-constraints` in
`unsupportedConstructs`). The directory an import resolves to
follows the `replace` rules above. Edges with the same (kind, from, to) merge as
usual. A directory that holds its own go.mod belongs to that module: the outer module path does
not reach into it. A spec repeated on the same lines (same path) is processed once.

**Emission order.** The shared `MaxResponseBytes` budget is spent in priority order: CONTAINS,
then the body edges (CALLS, ROUTES_TO, TESTS), then IMPORTS, then INHERITS. A budget cut therefore
removes the later file-level edges, never the calls, and `RESPONSE_TRUNCATED` is checked after the
last phase so the cut is always reported.

**INHERITS.** Go has no classes; struct embedding and interface embedding are reported as
`INHERITS` from the embedding type (Class or Interface node) to the embedded type, with the
embedded field type as `ast-span` evidence (`T`, `*T`, `pkg.T`, `T[X]` forms; union and `~T`
elements are not embeddings and are skipped):

| Embedded type | resolution | Target |
|---|---|---|
| Bare name declared in the same directory and package (one declaration whose gate set is a subset of the embedding file's; another gate term or several competing declarations make it `heuristic` with every candidate) | `verified` | the Class/Interface/Type node |
| `pkg.T` where the import maps through go.mod to a directory with exactly one package declaring `T` | `verified` | that node |
| Same, directory holds several packages and one declares `T` | `heuristic` + ambiguity | that node |
| `pkg.T` through the go.mod-less suffix/name match, one package declares `T` | `heuristic` + ambiguity | that node |
| `pkg.T` outside the analysis set (standard library, third party, go.mod directory not analyzed) | `heuristic` + ambiguity | UnknownExternal(`pkg.T`) |
| Predeclared identifier (`error`, `any`, `comparable`; basic types in structs) | `heuristic` + ambiguity | UnknownExternal(name) |
| Anything else (unknown name, qualifier that is not an import, type not found in the package) | `unresolved` | UnknownExternal(text) |

No warning is emitted for unresolved embedding (it would turn every result with an embedded
`error` into `partial`). Whether a type satisfies an interface (`IMPLEMENTS`) needs `go/types`
and is not reported (`interface-satisfaction` in `unsupportedConstructs`).

### Route detection (L3)

A call is a route registration only when its receiver is **proven** to be a router of a claimed
framework, and a route becomes an Endpoint only when its **full path** is proven (`routes.go`, `routes_env.go`).

Recognized registration calls: a selector call `x.Name(...)` where `Name`, matched exactly and
per framework (`verbOf` in `routes.go`), is `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD` or
`OPTIONS` for gin and echo, `Get`, `Post`, `Put`, `Patch`, `Delete`, `Head` or `Options` for chi,
and `Handle` or `HandleFunc` (method `"*"`) for chi, `net/http` and gorilla/mux, at least two
arguments, and the first argument a string literal starting with `/`. Recognized registrations produce NO `CALLS` edge;
the Endpoint node and its `ROUTES_TO` edge represent them. The receiver must be an identifier
(`r.Group("/x").GET(...)` is not read, except gorilla `.Methods` chains); anything else, including a call on a
receiver that is not proven (an HTTP client, a path-keyed store, an in-house object with a
`Get`/`Put`/`Handle` method), is an ordinary call (CALLS table above) and yields no Endpoint.

**Receiver proof.** The receiver is an identifier that go/parser object resolution binds to
(1) a value created by a constructor of the framework, resolved through the file's imports
(`gin.New`, `gin.Default`, `echo.New`, `chi.NewRouter`, `http.NewServeMux`, `mux.NewRouter`;
`echo/v4`, `chi/v5` import paths bind `echo`, `chi`), or `http.HandleFunc`/`http.Handle` and
`http.DefaultServeMux` (the default mux); chi `Group`/`With` keep the router and its prefix; (2) a group, sub-router or closure parameter derived from such a value with a
literal prefix (below); (3) a function parameter declared as the framework's root router
(`*gin.Engine`, `*echo.Echo`, `*http.ServeMux`; not when a call of the function fills that position with a
router that `http.StripPrefix` serves, below); (4) a package-level variable (below); (5) the
group parameter of a helper function that every call site fills with a read prefix (below). A
local variable that is assigned more than once, or whose address is taken, is not proven. A constructor name that is bound locally, or a package
whose import path is not the framework's, proves nothing.

**Path rules.** Prefixes are joined by the rule of the framework: gin `RouterGroup.Group`
(`path.Join` of the prefix and the relative path, a trailing `/` of the relative path kept, the
root prefix `/`); echo `Group.prefix + path` (plain concatenation, no cleaning; a joined path without a leading `/` gets it, `normalizePathSlash` of v4 and v5; a route path literal on the router itself must start with `/` to be read); chi `Route`
(the closure parameter is a sub-router) and `Mount` of a literal-pattern router, and gorilla
`PathPrefix(p).Subrouter()` (`TrimRight(prefix, "/") + relative`). Gorilla `.Methods(m...)` after
`HandleFunc`/`Handle` selects the verbs of the Endpoint(s) (one Endpoint per verb, a route
without it has verb `*`); other chain calls (`Name`, `Queries`, `Headers`) do not change the
path. A chain whose route value is used otherwise (stored and restricted later) is not read.

**Handlers.** The handler of a registration is its second argument; for gin it is the last
argument (a handler chain `GET(path, mw1, mw2, h)` ends with the route's handler). An identifier naming a top-level func of the same package →
`verified` (ungated, see above); any other identifier → `unresolved` (UnknownExternal); a
selector or other expression → the CALLS table above; a func literal (inline anonymous handler)
→ the Endpoint is KEPT, no `ROUTES_TO` is produced, and a warning is added
(`inline-anonymous-route-handlers`).

**Package-level router variable (`pkg_routers.go`).** `var router = gin.Default()` (a proven
constructor read through the imports of its file, or a group of another proven package variable)
is the router of every registration whose identifier resolves to it: a local, parameter or result
of the same name hides it (go/parser scopes), and the registration may sit in any file of the
package. It is proven only when it is declared once in the package, no assignment to the name
exists in the package (`name = ...`, `name++`, `for name = range`, `&name`, an assignment in any
closure; an exported name is also not assigned through any selector `x.Name = ...` of the
analysed set). A declaring file with a non-empty gate set caps the route (Routes and gates below). A chi or
gorilla variable is also not placed when the name is used other than as a selector receiver, the
handler argument of `ListenAndServe`/`Serve`, or the result of a function that no `Mount`/`Handle`/
`Handler`/`StripPrefix` call takes (it may be mounted under a prefix that is not read); for an
exported variable the uses of `pkg.Name` in **every** analysed file are classified the same way
(`xuseOf`: `r.Mount("/users", users.Router)` in another package places the variable under `/users`).
A variable of any framework that flows into `http.StripPrefix` is not placed either (Mounted and
stripped routers below). Prefixes, groups and mounts join as for a local router. A variable that
fails a condition is not proven: its registrations are ordinary calls and yield no Endpoint.

**Router group passed to a helper (`route_helpers.go`).** The registrations in
`func registerUsers(g *gin.RouterGroup) { g.GET("/users", list) }` are placed once per call site,
with the prefix of the argument at that call site (`registerUsers(r.Group("/api"))` gives
`GET /api/users`; a root router argument gives the empty prefix). The helper qualifies when: it
is a top-level function (not a method) with exactly one parameter whose type is a group or
router type whose prefix the type does not give (`*gin.RouterGroup`, `gin.IRouter`,
`gin.IRoutes`, `*echo.Group`, `chi.Router`, `*chi.Mux`, `*mux.Router`), read through its file's
imports; the parameter is never assigned or address-taken and is used only as a selector receiver
in the helper body itself (not inside a nested function literal), or as the argument of another
helper of this form; the function is never used as a value anywhere in the analysed set (not
assigned, passed, stored, instantiated, nor called from a package-level initialiser); it has at
least one call site, each resolved `verified` to it (the same package, or another package of the
module through a go.mod import); the argument at every call site is a router or group of the
same framework with a read full prefix (rules of a local router, evaluated in the calling
function); and no helper calls itself, directly or through other helpers. A call site inside
another helper is read once for each call site of that helper; the chain may nest **3 helper
levels** (`maxHelperDepth`), a deeper chain is capped. If any condition fails for any call site,
every registration of the helper is capped (the warning names the reason: no call site, used as
a value, parameter assigned or stored, unreadable prefix at a call site, recursion, chain too
deep, a call site in a `_test.go` file). A call site, or the helper file, with a non-empty gate set
caps that call site's route (Routes and gates below). One Endpoint (and its `ROUTES_TO`) is
emitted per call site.

**Routes and gates.** The subset rule of Gate sets applies to `CALLS`, `IMPORTS`, `INHERITS`
and embedding only. A route exists only when the registration is compiled, so a `ROUTES_TO` is
at most `heuristic` (the Endpoint node is kept; the ambiguity reason names the file and its
build constraints, and says that whether the route is registered depends on the build context)
when the gate set (after the `go1.N` narrowing) is non-empty for any of: the file of the
registration call; the file that declares the router or group variable it uses, a package-level
variable included (a group derived from a gated router keeps the cap); or a call site on the
chain of helpers that leads to the registration (judged per call site: another call site of the
same helper in an ungated file keeps its `verified` route). A handler that itself sits behind a
gate follows the `CALLS` table (resolution of the handler identifier) on top of this cap.

**Mounted and stripped routers (`route_mounts.go`).** One name-based pass over every analysed
file (package-level initialisers included) reads where a router goes after it is built. Every
error of the trace is towards a cap, never towards `verified`.
- *Trace.* The operands of an argument are the functions called in it (through call arguments and
  call-valued callees such as `mw(x)(y)`; constructors and adapters of a claimed framework such as
  `chi.NewRouter` and `http.HandlerFunc` are not recorded), the local variables it names (chased to
  their declaration, aliases included), the package-level names and `pkg.Name` selectors. A
  function whose result flows into a `Mount`, `Handle`, `Handler` or `StripPrefix` argument is a
  *mounted name*; `return other(...)` closes the set (`b()` returns `c()` and `b` is mounted: `c` is).
  A chi or gorilla router created in a mounted name is not a root (its prefix is not read).
  *Mounted objects:* every local variable among the operands of a `Mount` (one literal pattern and
  a handler argument of any shape) is mounted, not only the bare identifier: `Mount("/api",
  middleware.Timeout(d)(api))`, `Mount("/api", wrapped)` with `wrapped := mw(api)`, `Mount("/api",
  http.HandlerFunc(api.ServeHTTP))`. A chi or gorilla router of such an object is not a root (no
  Endpoint, the capped-registration warning), because the wrapper may change the path. A
  bare-identifier `Mount` with a literal pattern keeps its joined path, a function literal and a
  basic literal stay traceable. The two-argument `Handle` is not extended (known open item).
- *StripPrefix.* A router of **any** claimed framework (net/http `ServeMux`, gin, echo, chi,
  gorilla) that flows into the handler argument of `http.StripPrefix` is served under a path from
  which a prefix is removed, so its registrations are not the paths that are served. This holds
  directly, through a local variable or alias, a package variable (also another package's
  `pkg.Var`), the result of a function (also through `return other()`), a wrapper call
  (`StripPrefix(p, logging(api))`), a router parameter at a position that some call fills with such
  a router (found through the call graph by function name and argument position, to a fixpoint;
  also the reverse: a function that passes a parameter to `StripPrefix` strips the argument at
  that position of every call), and a *strip middleware* (a function whose literal passes its
  handler parameter to `StripPrefix`, also `middleware.StripPrefix`): what it is applied to
  (`strip("/api")(api)`) and the receiver of `Use`/`With` that takes it are stripped. A sub-mux
  under a plain `Handle("/api/", api)` **without** `StripPrefix` is correct and is read as before.
  No path is modelled: the registrations get the capped-registration warning.
- *Untraced mounts.* A `Mount`, or a two-argument `Handle`, whose handler argument cannot be
  pinned by the trace (a parameter, a struct field, a map or slice element, a range variable, an
  index or type-assertion expression, a variable declared without a value) makes every chi or
  gorilla router that is a root only because no mount was found, and is not served directly, not
  a root: a router returned from a function, a package variable, a local variable. A router passed
  to `ListenAndServe`/`Serve`, assigned to a `Handler:` field or `x.Handler =`, or returned by a
  function whose call is such an argument (wrapper calls included) stays a root.
- *Identity.* Functions are identified by (package directory, name), methods by their
  name apart from the functions (the receiver type is not resolved), a library function by its
  import path: a name that several packages reuse (`New`, `NewRouter`, `Routes`) does not mix
  them, and a method does not mix with a function of the same name. Mounted, stripped and served
  names, the parameter index and the root test (`constructor`) use this key. The StripPrefix
  propagation is a worklist over the call sites whose arguments or callee changed, run to a
  fixed point (no round limit); the parameters of a callee are not scanned at every call. The
  operands of an argument are read only at a call site whose callee has a parameter that can hold a
  router (not a string, number, error or `context.Context`), or that is a `Use`/`With` call, and
  only when the worklist needs them.
- *Package variables.* A package-level variable named in an operand contributes what its
  initialisers read (`var api = newAPI()`), also when it is declared in another file of the
  package or is `pkg.Name` of an imported package of the analysed set (a (package, name) index of
  the `var` declarations, assignments `name = expr` of the package included). The traceability
  test follows the same edges: a variable without any reachable initialiser value, assigned
  through `pkg.Name = ...`, or whose initialiser is not traceable makes the argument untraced.
  `http.DefaultServeMux` as an operand of `Mount`/`StripPrefix` makes the `http.Handle` and
  `http.HandleFunc` registrations capped.
- *Served set.* The served operands (`Handler:`, `x.Handler =`, the arguments of
  `ListenAndServe`/`Serve`) are read result-only: the receiver of a method call and the elements of
  a composite literal are not followed (`NewServer().Routes()` serves `Routes`, not what
  `NewServer` stores in its fields), and the returns of a served function are closed with the same
  rule. A parameter that a function hands to a server serves the argument at that position of each
  call (`server.Run(addr, router.New())`). A router declared inside a function literal is never
  exempt through its function being served. A router is exempt as *returned* only when it is a
  result-only operand of a top-level `return` of a served function (`return r`, `return
  logging(r)`; not the receiver of a method call, not a slice or struct element, not a router
  that is only mounted), and never through a method name that more than one declaration in the
  package set carries (methods are keyed by name only, so `A.Routes` and `B.Routes` cannot be told
  apart: neither is served through its name). Cost of this rule: the own routes of a server whose
  only handle is such a method (`func (s *Server) Routes() http.Handler`, `Handler()`) are not
  verified when an untraced mount or strip exists. A method of a *library value* is none of the
  package set's methods: a call `x.Handler(r)` in the served chain adds no method name when `x` is a
  call or variable of an import that no `go.mod` of the request resolves (`middleware.NewCompressor(5)`,
  `cors.New(o)`, `chi.Chain(...)`), a call of a dot-imported library, a local, package variable,
  parameter or struct field (of a type declared in the same file) that is initialised from one or
  declared with a library type, or a call of a function of the package whose single result has a library
  type. So a library wrapper around the root (`return cors.AllowAll().Handler(r)`) does not give the
  user's only `Handler()` method the served exemption. The same holds for a call `x.m(...).Handler(r)` where every
  method of the analysed set named `m` returns a single library type (`s.compressor().Handler(r)`), a call of a
  function field whose type returns one, a local function value (`c := s.compressor; c().Handler(r)`, a function
  literal, a function-typed parameter) that returns one, and for a receiver whose type is not one of the set's:
  a parameter, local or struct field of an interface type (a literal, a name that any file of the package or of an
  analysed imported package declares as an interface, an embedded interface), of a type parameter, or of a struct that
  embeds an interface or a library type. These add no served method name either (a cap: the user's method keeps no
  exemption). The type index of the request answers; nothing is traced. Cost: a method name that only a library value
  calls is not a served name (two heuristic edges of the table's H01/H02 probes lose their Endpoint); a struct
  field of a type declared in another file is read only through its own (library or interface) type.
- *Constructor arguments are not served.* Reading a served operand (`ListenAndServe`/`Serve` arguments,
  `Handler:`, `x.Handler =`) does not follow the arguments of a call of an in-house constructor: a function of the
  analysed set that returns a single pointer to a plain type name, or whose every `return` is a composite literal
  (`&T{...}`, `T{...}`, a local initialised from one) of one, whatever result type it declares (`http.Handler`). `server.New(router.New(), base)`
  serves what the server's `ServeHTTP` does with its field (a `http.StripPrefix(base, s.app)` below an
  environment base path), not what `New` was given, so the router stays capped. A middleware (`logging(r)`, a
  function that returns `http.HandlerFunc(...)`, `next` or its parameter) keeps the old reading and serves what it
  wraps; so does a decorator that returns the router itself. Cost: an in-house delegating server (`s.app.ServeHTTP`
  only) next to an untraced `http.StripPrefix` loses the routes of the router it wraps (the form of the
  accepted `s.engine.Run()` cost), and so does a struct-typed middleware (`return &logger{next}`); a variable that
  `:=` or `var` initialises from such a literal counts as the literal, and so does a call of another such
  constructor of the same package (`return build(app, base)`, up to 3 levels); a constructor that returns the
  result of a function of another package, of a method or of a non-constructor is not recognised and keeps the old
  reading.
- *Run and Start.* The receiver of a gin `Run`, `RunTLS`, `RunUnix`, `RunFd`, `RunListener`,
  `RunQUIC` and of an echo `Start`, `StartTLS`, `StartAutoTLS`, `StartServer`, `StartH2CServer`
  (echo v5 `StartConfig.Start(ctx, e)`: the engine argument) serves the engine; it is read as a
  served operand, result-only, for routers of gin and echo only (a `Run` or `Start` of another type
  serves nothing). The receiver is read without the arguments of its calls (`noArgs`):
  `server.New(app, addr, base).Start()` serves what `Start` of that server does, not the router
  that `New` was given, so an in-house server that serves the engine below a base path
  (`http.StripPrefix(base, s.app)`) leaves the engine capped. The same holds for a function that is
  served only through `Run`/`Start` (a returned call's arguments do not count: `return wrap(r, base)`
  hands out the wrapper, not `r`), and for a helper parameter that is run. The echo v5 second argument is
  read only when the callee is an echo v5 `StartConfig` (a composite literal of the imported type, or a
  variable, parameter or package variable declared with it): an in-house `x.Start(ctx, h)` is not.
  The engine through a field (`s.engine.Run()`), `autotls.Run(engine, ...)`,
  `Server.ListenAndServe` and `http.Server{Handler: r.Handler()}` are not read.
- *Dot imports.* A call of a plain identifier in a file that dot-imports a package of the analysed
  set, where the identifier names no function of the current package, is a function of that
  package: it is not traced, so a `Mount` whose argument holds it is untraced.
- *Untraced strips.* A `StripPrefix` handler argument that cannot be pinned (a
  parameter, a struct field, a map element, a call of a function literal or of a function value,
  a reassigned variable whose assignments cannot be pinned, `http.DefaultServeMux`) sets a
  strip-untraced flag: every router of **every** framework that is a root only because nothing was
  found to strip it, and is not served directly, is not a root (also a `*http.ServeMux`,
  `*gin.Engine`, `*echo.Echo` parameter of a function nothing serves). A call of a function
  literal (`Mount("/x", func() http.Handler {...}())`) is not traceable. A router variable whose
  `ServeHTTP` is called inside a function literal (the request path may be changed before it) is
  not a root. A call inside a function whose result is stripped strips its arguments.
  A string or number literal is traceable (`http.FileServer(http.Dir("web"))`).
- *Test files.* A registration whose file is a `_test.go` file (`isTestFileName`) gives no
  Endpoint (the route exists only while the test runs): the warning names the test file. It is the
  same reason that caps a helper with a call site in a test file.
- *Duplicate registrations.* A router that registers one method and path at more than one call site
  (an `if` and an `else`, two helpers, a `switch`) serves one handler that the source does not
  name: every `ROUTES_TO` edge of that method and path of that router is `heuristic` with the
  registered handlers as candidates. The edges are held until every function body has been read
  (the registrations of one router may lie in several files). A chi `Handle`/`HandleFunc`
  registers every method: when the same router registers another method on that path, the `*`
  `ROUTES_TO` edge is `heuristic`, and so are the method edges registered before it (a later
  `Handle` replaces them). Net/http, gin and echo are not changed by the second rule. A router
  parameter of a helper (`func register(r *gin.Engine)`, `*echo.Echo`, `*echo.Group`,
  `*gin.RouterGroup`) is a router of its own for the registration log, so two helpers that register
  the same method and path would not meet: a (method, path) group with any parameter-derived router
  and more than one call site is a duplicate for every router of the group (heuristic; two different
  engines that register one path through two helpers are capped too). The `http.DefaultServeMux`
  is one mux per program: a (method, path) group on it is a duplicate unless every site lies in a
  `package main` file and no two sites share a directory (two `cmd/<app>` programs each registering
  `/healthz`); a site in a package that is not `main` collides with every other site (it can be
  linked into any program).

**Capped registrations (no Endpoint, one warning).** A registration on a proven router whose
full path cannot be read emits no Endpoint, only the warning `route registration '<call>'
(<file>:<line>) is on a router whose full path cannot be proven (<reason>); no Endpoint is
emitted`. Reasons: the prefix of a group or router is not a literal, or is reassigned; the
router is a parameter of a helper that does not meet the conditions above (a group, `chi.Router`,
`gin.IRouter`: no call site, used as a value, an unreadable argument prefix, recursion, ...); a chi or gorilla router is created in
a function whose result flows into `Mount`/`Handle`/`Handler`/`StripPrefix`, or is mounted through
an untraceable argument (it may be mounted under a prefix the worker does not follow); a router of
any framework is served by `http.StripPrefix`; the registration is in a `_test.go` file; the route
value is used in a way that is not read.

### `unsupportedConstructs` (not modeled)

`semantic-type-resolution` (no `go/types` — naming and path rules only),
`inline-anonymous-route-handlers`, `builtin-function-calls`, `closure-call-attribution` (calls
inside a func literal are attributed to the enclosing named function),
`interface-satisfaction` (no `IMPLEMENTS`), `build-constraints` (`//go:build` lines, GOOS/GOARCH
file-name suffixes and cgo are not evaluated: they form the gate set of a file, and a fact whose
target has a gate term that its source file lacks is at most `heuristic`, see Package identity). Local shadowing is read from the file's
own scopes; types are not (`semantic-type-resolution`): a receiver of unknown type is still
matched by the method-name rules.

## 4. Error response — `status: "error"`

```json
{
  "id": null,
  "protocolVersion": "1",
  "status": "error",
  "error": { "code": "INVALID_ARGUMENT", "message": "..." }
}
```

- Request-level problems (schema violation, absolute path, `..` escape, duplicate path, unknown
  `type`, unknown `protocolVersion`, malformed JSON) reject the whole request; the loop
  CONTINUES with the next line.
- `id` is echoed with the client's value when the line can be parsed, otherwise `null`. A
  malformed line never stops the loop.
- Error codes come only from the fixed set `INVALID_ARGUMENT`, `INTERNAL_ERROR`,
  `LIMIT_EXCEEDED`; the worker never invents its own codes. An unexpected panic is caught with
  `recover` → `INTERNAL_ERROR` response; the process keeps running.
- File-level parse problems are NOT errors → `status: "partial"` plus `diagnostics`; the graph
  is still produced from the parseable parts.

## 5. Version fields

- `protocolVersion` is optional in requests; if present it must be `"1"`.
- Responses always carry `protocolVersion: "1"`; `worker.analyzerVersion` matches the
  `AnalyzerVersion` constant in `model.go` (`0.2.0`) and is written to `Evidence.analyzerVersion`.
- A breaking change bumps the version; adding a new optional field (such as `moduleFiles`) does
  not.

## 6. Determinism contract

- Identical `files` and `moduleFiles` input → byte-identical response line (tested across two
  runs; `go run` and binary mode produce the same graph).
- Sources are sorted by relativePath; node, edge and evidence output is sorted by canonical
  keys; no clock is read; map iteration order never leaks into the output.

## 7. Acceptance runs

- **Fixture:** `examples/fixture-go-app/` (`main.go`, `services/orders_service.go`,
  `repositories/orders_repository.go`; its `go.mod` documents that the fixture is a real Go
  module). The acceptance suite `adapters/go/test/go-adapter.test.ts`
  (`npx vitest run adapters/go/test/go-adapter.test.ts`) sends the three `.go` files without
  `moduleFiles`. When Go is available its bootstrap builds the worker on every run
  (`go build ./...` and `-o bin/go-worker-test.exe`) and fails the suite explicitly on a build
  error; a skip is legitimate only when no Go toolchain is found (reported as not run).
  - **Positive:** `ordersHandler → newOrderService → OrdersService.GetOrders →
    OrdersRepository.FindAll` and `createOrderHandler → ... → Save`; same-package bare
    identifiers `verified`; package-qualified calls without `go.mod` and unique method names
    `heuristic`; untyped selector calls `unresolved`; `"* /orders"`, `"* /orders/create"` and
    `"* /health"` `ROUTES_TO` edges `verified`; node and edge kinds within the domain catalog;
    evidence lines match the fixture text.
  - **Package identity:** a multi-file package resolves cross-file calls in the same directory as
    `verified`; two `package main` directories never produce a cross-directory `verified` edge;
    with `moduleFiles`, a `<modulePath>/pkg` import resolves exactly (`verified`), and without
    `go.mod` a basename collision is never `verified` and carries explicit ambiguity.
  - **Negative:** empty / missing `files`, a `..` segment, an absolute path, a duplicate path, an
    unknown top-level field, an unknown `files[]` field, a missing `id`, an unknown `type`, an
    unknown `protocolVersion` or malformed JSON → `INVALID_ARGUMENT` with the `id` echoed; the
    worker keeps running after a malformed line. Limits: 2 MB of content and 5001 files →
    `LIMIT_EXCEEDED`; `maxNodes` out of range → `INVALID_ARGUMENT`.
  - **Partial:** syntax error → `status: "partial"` with `GOPARSE` diagnostics and the graph still
    produced; `maxNodes` truncation → `RESPONSE_TRUNCATED` without dangling edges; depth over 1000
    → `GO_AST_DEPTH`; inline anonymous handler → Endpoint kept plus a warning.
  - **Determinism:** the same request gives a byte-identical response line in two runs.
- **Go unit tests:** `go test ./...` in `native/go-worker` runs
  `internal/analyze/analyze_test.go` (multi-file packages, dual `package main` directories,
  `go.mod` exact resolution and basename-ambiguity honesty),
  `test_funcs_test.go` / `imports_test.go` / `embedding_test.go` (Test and TESTS rules, IMPORTS
  decision table, INHERITS table, caps and determinism) and `cmd/worker/main_test.go`
  (`moduleFiles` request parsing, `importEdges` capability).

When the full Causoryn indexer analyzes `examples/fixture-go-app`, it also sends the fixture's
`go.mod` (module `causoryn.fixture.go-orders`), so the package-qualified calls
`newOrderService → services.NewOrdersService` and
`newOrderService → repositories.NewOrdersRepository` resolve as `verified` through row 4.

## 8. Spawn modes (adapter side)

- **Default: `go run ./cmd/worker`** with `cwd` = `native/go-worker`. The worker source in the
  repository stays the single source of truth; builds are cached in `GOCACHE` (warm runs take
  seconds); build errors are visible on `stderr` and are recorded in the unavailable-fallback
  reason; no binary artifact has to ship. The first cold build can take over a minute, so the
  adapter's default request timeout is 120 s (`DEFAULT_REQUEST_TIMEOUT_MS` in
  `adapters/go/src/types.ts`).
- **Prebuilt binary:** the `goWorkerBinaryPath` option or the `CAUSORYN_GO_WORKER_BIN`
  environment variable → spawn `[binaryPath, []]`. Test convention:
  `go build -o native/go-worker/bin/go-worker-test.exe ./cmd/worker` (`bin/` is git-ignored).
- In both modes the command comes from configuration, the argument array is FIXED, there is no
  shell (`shell: false`), and request content travels only on stdin. The child environment is
  built from an allowlist with `GOTOOLCHAIN=local`, `GOWORK=off` and `GOPROXY=off`
  (`adapters/go/src/worker-process.ts`), so a workspace cannot trigger toolchain downloads,
  workspace-mode overrides or module fetches. On Windows in `go run` mode, the adapter kills the
  whole process tree (`taskkill /T /F`) so the compiled worker does not outlive `go`.
- When the worker is unavailable or fails, the adapter falls back to L0/L1 file-level output and
  says so in a warning.
