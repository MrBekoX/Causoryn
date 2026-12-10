# Rust Worker stdin/stdout Protocol — v1

> Field names match the `createSnapshot` INPUT contract in
> `packages/domain/src/snapshot.ts` (`SnapshotNodeInput` / `SnapshotEdgeInput` /
> `SnapshotEvidenceInput` — ID-less, with `NodeRef` endpoints). The wire pattern is the same as
> the Roslyn worker's (`native/roslyn-worker/PROTOCOL.md`); the differences are the parser —
> `syn` 3 from crates.io (`Cargo.lock` version `3.0.10`) — and the HONEST RESOLUTION LIMITS
> below. The source of truth for these rules is `src/analyzer/`.

**Causoryn Rust sidecar worker** — a local, deterministic Rust analyzer that runs no LLM. The
process reads requests line by line from stdin, answers each request with exactly one JSON line,
and never writes to the user's workspace (analysis is entirely in memory).

- **Transport:** local stdio; line-delimited JSON (every message is exactly one line).
- **Encoding:** UTF-8 without BOM; newlines inside JSON are `\n` escapes, so framing never breaks.
- **stdout discipline:** stdout carries ONLY protocol lines; all logs go to `stderr` (prefix
  `[rust-worker] `).
- **Encoding rule:** JSON keys are the domain field names (camelCase); optional fields are
  omitted instead of `null`. The only exception is `id`, which is an explicit `null` in error
  responses when the request line could not be parsed.
- **Dependency contract:** `syn` 3 for the AST, `serde_json` for JSON framing, and
  `proc-macro2` with the `span-locations` feature for source-line evidence. SHA-256 is
  implemented without a dependency (`src/sha256.rs`) and checked against the Node `crypto`
  digest in the acceptance tests.

## 1. Message framing

```
stdout ← {"id":...,"status":"ready",...}\n     (exactly one line per request)
stderr ← [rust-worker] ...                     (logs; not part of the protocol)
```

- The client starts the worker process and writes request lines to its stdin.
- Every non-empty line is a request; empty lines are skipped silently.
- The process exits with code `0` when the client closes stdin (EOF), and with `1` only if the
  stdio pipe itself breaks.
- The request loop runs on a separate thread with a 256 MB stack, and a linear pre-parse scan
  rejects a file with a `PARSE_ERROR` diagnostic ("nesting limit exceeded") when its bracket /
  angle-bracket nesting or prefix-operator chain exceeds 2000 levels (spaced `<` such as
  `a < b` count against a looser 10 000, except after `for` or before a lifetime, where it is
  a generic binder and counts as an angle bracket), or when the token runs that are open at
  one moment sum to more than 20 000 (`return return …`, `|a| |a| …`, `fn(u8,) -> fn(u8,) -> …`).
  Tokens are counted per bracket level: `;`, `{` and `}` end the run of their level, and a `,`
  ends it unless it sits inside an open angle bracket (`for<'a, 'b> fn() -> …`) or inside a
  closure parameter list. A lone `|` opens a parameter list when the token before it is not an
  operand (identifier other than an expression-starting keyword, literal, `)`, `]`, `}`, `?`)
  and the next lone `|` of the level closes it; after an operand it is a binary `|` and opens
  nothing (`[A | B, 1, 1, …]` is accepted at any length). There is no comma-blind token limit.
  Accepted tradeoff: a chain whose only separators sit inside brackets (`fn(u8,) -> …`) is
  bounded by the 20 000-token run of its own level, about 5 000 links. A block body restarts
  the run, so closures are also counted per bracket level since its last `,`, `;` or `=>` (a
  `,` inside a parameter list or angle bracket is no separator; `||` counts as a closure unless
  it follows an operand): more than 2 000 on one level end in the same diagnostic
  (`|| {} | || {} | …` overflowed the stack at 38 800 to 41 600 links). Closures in arrays and
  calls, match arms, `let` statements and iterator chains (`.map(|x| x)`, one pair of
  parentheses each) stay far below it. Deeply nested input thus ends up as a diagnostic or as
  a completed analysis instead of a stack overflow (the counterpart of the Roslyn worker's
  two-layer defense).

## 2. Request — `type: "analyze"`

```json
{
  "id": "fixture-rust-1",
  "type": "analyze",
  "protocolVersion": "1",
  "files": [
    { "path": "main.rs", "content": "... source code ..." }
  ]
}
```

| Field | Type | Rule |
|---|---|---|
| `id` | string \| number | **Required.** Echoed verbatim in the response. |
| `type` | string | **Required.** Only `"analyze"` is supported. |
| `protocolVersion` | string | Optional. If present it must be `"1"`. |
| `maxNodes` | integer | Optional. Response node budget; must be within `1..MaxResponseNodes`, otherwise `INVALID_ARGUMENT`. Defaults to `MaxResponseNodes`. Booleans are rejected (JSON `true`/`false` are not numbers). |
| `files` | array | **Required, at least 1.** In-memory bag of Rust sources. |
| `files[].path` | string | **Required.** Workspace-relative POSIX path. Absolute paths and `""` / `.` / `..` segments are rejected. The same path cannot appear twice. |
| `files[].content` | string | **Required.** Full source text. |

An unknown field in the request object → `INVALID_ARGUMENT` (strict schema, the same discipline
as Zod `strictObject`); an unknown field in a `files[]` entry is rejected the same way.

### Resource limits (size limits only)

| Limit | Value | Behavior when exceeded |
|---|---|---|
| `MaxRequestLineBytes` | 64,000,000 bytes (a pessimistic upper bound for UTF-8) | The line is DISCARDED up to its newline; a response with `id: null` and `LIMIT_EXCEEDED` is written and the loop continues. |
| `MaxFileCount` | 5,000 files per request | Request rejected: `LIMIT_EXCEEDED`. |
| `MaxFileContentBytes` | 2,000,000 bytes per file (matches the server's default `maxFileBytes`) | Request rejected: `LIMIT_EXCEEDED`. |
| `MaxResponseNodes` | 250,000 nodes per response (can be lowered with `maxNodes`) | The extra nodes are NOT emitted and edges whose endpoints were not emitted are dropped too (no dangling edges). The response gets a `RESPONSE_TRUNCATED` diagnostic and `status: "partial"` — truncation is never silent. |

The limits are fixed (not configurable per request in protocol v1) and keep the behavior
deterministic for identical input.

## 3. Response — `status: "ready" | "partial"`

When the analysis completes:

```json
{
  "id": "fixture-rust-1",
  "protocolVersion": "1",
  "status": "ready",
  "worker": { "analyzerId": "rust-worker", "analyzerVersion": "0.2.0" },
  "capabilities": {
    "astParse": true, "symbolResolution": true, "containsEdges": true,
    "callEdges": true, "importEdges": true,
    "routeDetection": "rust-attribute-macro-route-pattern",
    "frameworkLinkers": false
  },
  "coverageRatio": 0.7419,
  "unsupportedConstructs": [...],
  "warnings": [],
  "diagnostics": [{ "relativePath": "...", "code": "PARSE_ERROR", "message": "...", "line": 3 }],
  "nodes": [...], "edges": [...], "evidence": [...]
}
```

- `status: "ready"` → no diagnostics; `"partial"` → at least one diagnostic (when a parser fails,
  only what can be proven is reported). Diagnostic codes are analysis-level: `PARSE_ERROR` (`syn`
  parse error, or a file that exceeds the nesting bounds above and is not handed to the parser),
  `IMPL_UNKNOWN_TYPE` (an `impl` for a type not declared in the set, or one that resolves
  outside the set, is not modeled), `IMPL_AMBIGUOUS_TYPE` (several types share the name and the
  module tree cannot choose; not modeled), `MACRO_ITEM_SKIPPED` (a top-level item defined by a
  macro is skipped), `MOD_FILE_AMBIGUOUS` (`mod x;` matches both `x.rs` and `x/mod.rs`; no file
  is chosen), `FACT_BUDGET_EXCEEDED` (IMPLEMENTS / INHERITS / IMPORTS edges beyond the response
  budget were not emitted, see "Graph facts"), `RESPONSE_TRUNCATED` (the response node budget —
  `maxNodes` / `MaxResponseNodes` — was exceeded; edges whose endpoints were not emitted are
  dropped, no dangling edges; placeholders that only graph-fact edges point at are dropped
  first). `line` is 1-based, `0` if unknown.
- `coverageRatio` = verified edges / all edges (4 decimals, the TypeScript adapter rule); `0`
  when there are no edges.
- `evidence` = de-duplicated list of the evidence carried by the edges; each edge also carries
  the same records in its own `evidence` field.
- `capabilities.symbolResolution: true` refers to the deterministic name tables described below;
  there is no semantic resolver (no type checking, no trait dispatch). `use` paths and heritage
  paths are resolved only through the syntactic module tree (see "Graph facts" below).
- `warnings` lists (at most 50, then one summary line) unresolved IMPORTS / IMPLEMENTS /
  INHERITS targets and `RUST_PATH_ATTR_SKIPPED` / `RUST_USE_LIMIT` / `RUST_INLINE_MOD_DEPTH`
  notes, plus the three honesty notes of the build-configuration, route and test rules:
  `RUST_TEST_NOT_COLLECTED` (a fn marked `#[test]` that `cargo test` does not list stays a
  Function), `RUST_ROUTE_CFG_GATED` (a route handler that exists only in some build
  configurations gets no route) and `RUST_ROUTE_NOT_REGISTERED` (a handler that no readable
  registration of the request serves gets no route); warnings never change `status`. Source
  text echoed into warnings is clipped.

### Node fields (domain GraphNode equivalent — no IDs)

```json
{
  "kind": "Class",
  "qualifiedName": "crate::services::OrdersService",
  "language": "rust",
  "relativePath": "services.rs",
  "attributes": {},
  "span": { "startLine": 4, "endLine": 9 }
}
```

- `span` — optional (protocol v1 stays compatible: clients ignore an unknown field, and an older
  worker simply omits it). The 1-based, inclusive line range of the declaration from the syn
  span of the item (`proc-macro2` `span-locations`, the same `span_lines` the evidence uses):
  the `fn` item for Function nodes, the `struct` / `enum` item for Class, the `trait` item for
  Interface, the `fn` inside an `impl` or `trait` for Method. syn item spans include the outer
  attributes and doc comments (`#[derive(..)]`, `///`), so the range starts at the first of them;
  it is the same range as the node's CONTAINS `ast-span` evidence. A node declared more than once
  in one file (one method name in two `impl` blocks of a type, for example `fmt` in `impl Display`
  and `impl Debug`) gets the smallest range that covers every declaration, so the result does
  not depend on visit order; `impl` blocks do not widen the `struct` / `enum` node itself. File,
  Endpoint and UnknownExternal nodes carry no `span`. The adapter
  (`adapters/rust/src/node-span.ts`) accepts it only as positive integers with
  `startLine <= endLine` inside the analyzed file and binds it to that file's `relativePath` and
  source hash as the node `location`; anything else is dropped with one warning and the node
  keeps its file anchor.
- `kind` — limited to the domain node catalog. Used kinds: `File`, `Class`, `Interface`,
  `Function`, `Method`, `Endpoint`, `UnknownExternal`.
- `qualifiedName` rules (deterministic, derived from the source):
  - Module path: take `relativePath`, drop the `.rs` suffix, split on `/`, drop a leading `src`
    segment, drop a trailing `main` / `lib` / `mod` segment, join the rest with `::` and prefix
    `crate::` (just `crate` when no segment is left). Example: `services.rs` → `crate::services`;
    `main.rs` → `crate`.
  - Free `fn` → `Function`: `<module>::<fn>`.
  - `struct` and `enum` → `Class`: `<module>::<Name>`.
  - `trait` → `Interface`: `<module>::<Trait>`.
  - `fn` inside an `impl` → `Method`: `<module>::<Type>::<fn>`; a method declaration inside a
    `trait` → `Method`: `<module>::<Trait>::<method>`.
  - UnknownExternal: the call text as written (for example `std::env::var`), the method name for
    an unresolved method call, or `(anonymous-call)` for a call whose callee is not a path (for
    example calling a closure or a returned function value).
  - Endpoint: `"METHOD PATH"` (for example `"GET /orders"`).
- `attributes` — File: `sourceHash` (SHA-256 of the UTF-8 content, 64 hex); Endpoint: `method`
  and `path` (with a leading `/`); Function, Method and Test with a body: `cyclomatic` (see
  "Cyclomatic complexity" below); other kinds: an empty object.
- Endpoint and UnknownExternal nodes carry no `relativePath`.

### Edge fields (domain GraphEdge equivalent — no IDs)

```json
{
  "kind": "CALLS",
  "from": { "kind": "Function", "qualifiedName": "crate::list_orders", "relativePath": "main.rs" },
  "to":   { "kind": "Method", "qualifiedName": "crate::services::OrdersService::list", "relativePath": "services.rs" },
  "resolution": "heuristic",
  "evidence": [ { "kind": "semantic-symbol", "span": {...}, "analyzerId": "rust-worker", "analyzerVersion": "0.2.0", "rationale": "..." } ]
}
```

- `from` / `to` use the domain **NodeRef** shape (kind + qualifiedName + relativePath); there is
  NO ID field. IDs are derived deterministically by the domain normalizer (`createSnapshot`).
  **The worker never generates identities.**
- Edge kinds produced: `CONTAINS`, `CALLS`, `ROUTES_TO`, `TESTS`, `IMPLEMENTS`, `INHERITS`,
  `IMPORTS` (`capabilities.importEdges: true`); node kinds: File, Class, Interface, Function,
  Method, Test, Endpoint, UnknownExternal.
- `ambiguity` (`{ candidates, reason }`) is present only where the resolution table says so.
- Edges with the same (kind, from, to, resolution) key are merged; their evidence lists are
  de-duplicated and sorted.

### Evidence fields (domain Evidence equivalent — no IDs)

```json
{
  "kind": "semantic-symbol",
  "span": { "relativePath": "main.rs", "startLine": 12, "endLine": 12, "sourceHash": "<sha256-hex>" },
  "analyzerId": "rust-worker",
  "analyzerVersion": "0.2.0",
  "rationale": "CALLS: ... (verified; syn AST, no semantic resolver)."
}
```

- `span` is always present; lines are 1-based and match the source file content exactly (the
  acceptance tests compute them from the file text).
- Evidence kinds: `ast-span` (CONTAINS and `unresolved` CALLS), `semantic-symbol` (`verified` and
  `heuristic` CALLS), `route-attribute` (ROUTES_TO).
- **Honesty note:** `syn` has no SEMANTIC resolver. The `semantic-symbol` evidence kind only fills
  the matching slot of the domain evidence kinds; the basis is always the AST plus deterministic
  name tables, and the rationale text says so.

### Resolution rules — honesty table

The worker builds four name tables from the declarations of the whole request: free functions
per module, free functions keyed by (last module segment, name), free functions by bare name,
and methods keyed by (owning type or trait name, method name) plus by bare method name. Calls
are resolved against these tables only; candidates are sorted. When several candidates exist,
no edge is drawn to any of them: the call is `unresolved`, its target is an UnknownExternal node,
and every candidate is listed in `ambiguity.candidates` and in the rationale.

| Call shape | Candidates | resolution | Target / ambiguity |
|---|---|---|---|
| Bare call `foo()` | a free `fn foo` in the SAME module (file) | `verified` | that Function |
| Bare call `foo()` | none in the same module, exactly one `fn foo` elsewhere in the set | `heuristic` | that Function (no import evidence) |
| Bare call `foo()` | none in the same module, several elsewhere | `unresolved` + ambiguity | UnknownExternal (no edge to any candidate); `candidates` lists all of them |
| Path call `a::B::c()` / `B::c()` | exactly one match on the LAST TWO segments (`B::c`: a method of type/trait `B`, or a free fn `c` in a module whose last segment is `B`) | `heuristic` + ambiguity | that symbol; `candidates` = `[it]`, `reason` starts with `unverified-module-prefix-suffix-match` because module prefixes and `use` imports are not checked |
| Path call | several matches on the last two segments | `unresolved` + ambiguity | UnknownExternal (no edge to any candidate); `candidates` lists all of them |
| Method call `x.foo()` | exactly one method named `foo` in the set | `heuristic` | that Method (the receiver type is not resolved) |
| Method call `x.foo()` | several methods named `foo` (for example a trait declaration and its `impl`) | `unresolved` + ambiguity | UnknownExternal (no edge to any candidate); `candidates` lists all of them |
| Any of the above | no candidate (for example `std::env::var`, `Vec::new`) | `unresolved` | UnknownExternal (call text or method name); **no invented target** |
| Callee that is not a path (closure call, `f()()`, ...) | — | `unresolved` | UnknownExternal `(anonymous-call)` |
| Bare call `foo()` where a local binding named `foo` is in scope (see "Local scopes") | — | `unresolved` | UnknownExternal `(anonymous-call)`; never an edge to the module-level `fn foo` |
| Path call `T::f()` whose first segment is a type parameter of the fn, its `impl` or its trait | — | `unresolved` | UnknownExternal (call text); never a workspace type named `T` |
| Qualified-self call `<X>::f()`, `<X as Trait>::f()` | `<Type>::f` is matched as `Type::f` and `<X as Trait>::f` as `Trait::f` (last two segments, as a path call); a self type that is no path (`<[T]>::f`, `<_>::f`, `<(A, B)>::f`) has no name to match | `heuristic` + ambiguity for one match, `unresolved` otherwise | never the module's own bare `fn f` (a qualified-self path is type-relative, whatever its segments after the `>` look like); `<T>::f()` on a type parameter is `unresolved` like `T::f()` |
| Any call whose gates (see "Build configuration") do not all hold wherever its caller exists | as above | at most `heuristic` | `ambiguity.reason` states the gate; a `verified` candidate becomes `heuristic` |

`verified` CALLS edges come only from same-module bare calls to a function that no local binding
hides and that exists in every configuration the call exists in. Qualified paths are never
`verified`, even with a single candidate, because the match ignores the module prefix (the unit
test `two_segment_suffix_match_emits_heuristic_with_explicit_ambiguity_never_verified` in
`src/analyzer/tests.rs` pins this). CONTAINS edges are always `verified`.

**Local scopes.** A bare name is looked up the way rustc does (Reference `names.scopes`): the
parameters of the fn (patterns included) and of closures, `let` bindings (visible after the
statement, not in their own initializer), the bindings of `if let`, `while let`, `for`, `match`
arms (including guards) and `let ... else`, and the items of a block (`fn`, `const`, `static`,
block-level `use`; visible in the whole block, also before their declaration) hide the module
function of the same name. A block that holds a glob `use` or a pattern macro the worker cannot
read may bind any name: every bare call in it is not `verified`. A binding that ended with its
block does not hide the function after the block. Statement macros that expand into items (a
macro call in a block that defines a `fn`) are not modelled: the worker does not expand macros,
so a name such a macro binds is not known (`unsupportedConstructs`: `macro-defined-items`). The
route scan (see "Route detection") applies the same scopes to the handler and `configure` names
of a registration.

**Build configuration.** The graph is a view of the code in every configuration. A fact keeps its
resolution when it holds in every configuration in which its source exists (`cfgs.rs`). Let `G(x)`
be the set of normalised cfg predicates (the text of the predicate, compared as text only) on an
item and on every enclosing module and file. Every `#[cfg(P)]` contributes `P` except `cfg(test)`
exactly (the test build compiles it, and Test intelligence needs it); so do a `#![cfg(P)]` file
attribute, a `cfg_attr` that can add `cfg` or `path`, and the gates of every enclosing module
(gating propagates to the file a gated `mod x;` loads). Let `G(F)` be the gates on the syntax that
creates the fact: the statement, expression or match arm around a call, the `mod` item of an
IMPORTS edge, the `use` item, the `impl` item of an IMPLEMENTS edge, the trait item of a
supertrait bound. The gates of the syntax around a call are read from every position that carries
an outer attribute: any expression (`syn::Expr` has an `attrs` field on every variant but the
unparsed `Verbatim`: a `return`, a `break` with a value, an operand, an array or tuple element, a
block, a method call), a statement macro (`#[cfg(f)] assert_eq!(g(), 1);`, `debug_assert!`,
`assert_ne!`), a `let` statement, a match arm and a struct-literal field (`S { #[cfg(f)] a: g() }`,
`Self { .. }`). A `#[cfg(P)] return a();` next to `#[cfg(not(P))] return b();` is a pair of
statements, each with its own gate; only the text of the predicate is compared, so the
calls of such a pair are `heuristic` (the worker does not add that the pair is exhaustive for
statements). `TESTS` edges follow the capped `CALLS`. A fact from `S` to `T` is capped to `heuristic` (with `ambiguity.reason`) only
when `G(F) ∪ G(T)` is not a subset of `G(S)`, or when competing gated declarations of the called
name exist. So a call inside a feature-gated module to a function of the same module, or of a
module with the same or a weaker gate, stays `verified`; `#[cfg(windows)] mod win;` in an ungated
`main.rs` is capped; `#[cfg(feature = "x")] impl Tr for S` is capped for an ungated `S` and
`verified` when `S` carries the same gate. For INHERITS the source gates are those of the trait's
module (a gate on the trait item itself is part of the fact), so a gated trait with a supertrait
stays capped. Predicates are never evaluated: the only logic beyond subset of predicate sets is
that a declaration pair `#[cfg(P)]` / `#[cfg(not(P))]` of one name is exhaustive (the call to it
stays `verified`). The worker reads no `Cargo.toml`, so a cargo feature is a gate like any other
predicate.

Competing declarations. A name that several items or `use` items declare under different gates is
bound to none of them in particular:

- A `use` leaf whose gates are not all held wherever its module exists (`#[cfg(a)] use x::T;`
  next to `#[cfg(not(a))] use y::T;`) and a name bound by more than one `use` entry (the same
  alias twice) are inexact: a path, trait, type, handler or called name that goes through the
  alias is not resolved to either declaration (never `verified`; a handler falls back to the
  by-name match). A single ungated `use` stays exact.
- A gated `use` leaf that binds the called name counts, for a bare call, as a competing
  declaration of that name next to a `fn` of the same module (`#[cfg(not(test))] use hw::read;`
  with `#[cfg(test)] fn read() {}`): the call is `heuristic`.
- A caller declared under competing alternatives (`#[cfg(a)] fn go()` and `#[cfg(not(a))] fn go()`)
  has one node. A call it makes keeps its resolution when its target exists wherever the
  alternatives' common gates hold, and only when every alternative makes that call; a call made by
  some alternatives only is `heuristic` with the gate stated. A declaration whose own gates equal
  the gates shared by all declarations (an inherent `fn fmt` next to a `#[cfg(feature = "display")]
  impl Display ... fn fmt`) exists wherever the node does, so its calls keep their resolution;
  only declarations that carry extra gates are held to the calls every alternative makes.
  "Makes that call" counts a call only when it exists in every configuration of the declaration:
  a call inside a subtree that carries an in-body gate (an expression of any kind, a `let`, a
  match arm or a struct-literal field under `#[cfg(..)]`) is not counted, unless every gate of
  that subtree is already one of the declaration's own gates (`#[cfg(unix)] fn go()` with a
  `#[cfg(unix)] let ..` inside; a gate repeating the enclosing module's gate). So a plain call to
  `f` next to another declaration that calls `f` only under `#[cfg(feature = "x")]` is
  `heuristic`. A `#[cfg(P)]` / `#[cfg(not(P))]` pair of statements inside one declaration stays
  `heuristic` for both calls (the statement-pair rule, as everywhere).
  "Makes that call" also excludes a name the declaration binds locally anywhere in its signature
  or body (a parameter, a `let` or other pattern binding, a closure parameter, a nested `fn` or
  other block-level item, a block-level `use`; a glob `use` or a pattern macro excludes every
  name): the bare call may reach that binding, not the module's fn, so the other declaration's
  plain call to the module's fn is `heuristic` (the walk ignores positions: a binding in an
  unrelated block also excludes the name, a cap and never a fact). A trait method declared
  with a default body under one alternative and without a body under another counts as a
  declaration that makes no call, so the default body's calls are `heuristic`; the same holds
  when the trait itself is declared once per alternative.

**Route detection (L3):** an attribute whose last path segment is `get`, `post`, `put`, `delete`,
`patch`, `head`, `options`, `connect` or `trace` (case-insensitive; `actix_web::get` works too)
with a string-literal path, or `#[route("…", method = …)]` / `method(…)` (axum / actix / rocket
patterns), declares a route handler. The framework serves the handler only when a registration
passes it on, under the path the registration builds, so the worker reads the registrations of
the request (`route_scan.rs`, `route_emit.rs`). A qualified-self path (`<X>::scope(..)`) is type-relative and matches none of the registration forms below, as a handler or `configure` argument it is an unread registration (the route stays `heuristic`/absent):

- Actix-Web: `App::new().service(h)`, `web::scope("/p")` (nested, also in `configure(f)` where
  `f(cfg: &mut web::ServiceConfig)` is a function of the request; a bare `scope("/p")` only when
  the module imports `actix_web::web::scope`; `.service((a, b, ..))` registers each member of
  the tuple); the path is
  `scope prefix(es) + handler path`, each part given a leading `/` (`scope("api")` is `/api`,
  `scope("/")` and `get("/p")` give `//p`). A handler registered under two scopes serves two
  routes. A route attribute of a fn that stands directly in an inline module carrying
  `#[actix_web::scope("/p")]` (or `#[scope("/p")]`) has the module prefix put before its path by
  plain concatenation, as the macro does (`scope("/api")` with `get("users")` is `/apiusers`),
  but only when the macro rewrites the attribute: its path is exactly one of `connect`, `delete`,
  `get`, `head`, `options`, `patch`, `post`, `put`, `query`, `trace`, `route`, `ROUTE` (one
  segment, no leading `::`, exact case; actix-web-codegen 4.6.0 `scope.rs` / `route.rs`
  `Path::is_ident`). `#[actix_web::get("/p")]`, `#[::actix_web::get("/p")]`, an alias such as
  `#[GET("/p")]` or `#[Route(..)]` keeps its own path (the framework serves it without the
  prefix) and stays `verified`; the bare inner verbs of `#[routes]` are prefixed. Nested modules
  do not inherit the prefix. A scope argument the macro rejects (a trailing `/`, a
  non-literal) gives no route and a `RUST_ROUTE_PREFIX_UNREADABLE` warning.
- Rocket: `rocket::build().mount("/base", routes![h, ...])`; the path is the base joined with the
  route path, empty segments dropped (`/api/` + `/p` is `/api/p`), the query part (`?<a>&<b>`)
  removed. A handler mounted under two bases serves two routes.
- `verified`: the handler resolves exactly (module tree) to a registration whose every prefix is
  a string literal and whose chain ends at `App::new()` / `rocket::build()` / `rocket::custom(..)`
  (or at a `configure` function applied to such a chain). A Rocket `mount` whose receiver is a
  parameter, a call result or any other value not built from `rocket::build()` / `rocket::custom(..)`
  in the same function (a `let` that holds such a chain counts) is `heuristic`: the value may have
  been mounted elsewhere or by a caller the worker does not follow. A name that a block-level
  `use`, a nested `fn` or a local item hides is not read as the module item: the handler is
  matched by name only (`heuristic`) and a `configure` function so hidden is opaque. The `route-attribute` evidence is the attribute.
- `heuristic` + `ambiguity`: the registration sits in code that exists only in some build
  configurations (a gated item, or a statement, block, `match` arm or `if` branch under
  `#[cfg(..)]` or an `if cfg!(..)` condition), the handler path in the registration matched by name only, the handler is a
  method, or the request holds no registration of the framework at all (a library crate whose
  handlers an application mounts) or one the worker cannot read (a router returned by a call, a
  closure given to `configure`). The path of such a route is the attribute's own.
- No edge: the registration's prefix cannot be read (a non-literal `scope` or `mount` base, a
  router built elsewhere, a `configure` function applied from a place the worker does not read,
  such as a public one that nothing in the request applies): a partial path would name a route
  the framework does not serve, so the worker emits no `Endpoint` and a warning
  `RUST_ROUTE_PREFIX_UNREADABLE` naming the file and line of the registration (the Go worker
  does the same); the request registers handlers through readable registrations and this one is
  in none (`RUST_ROUTE_NOT_REGISTERED`, also for a handler registered only in a private
  `configure` function that nothing applies); or the handler exists only in some build
  configurations (`RUST_ROUTE_CFG_GATED`, e.g. `#[cfg(feature = "x")]`). A handler with other
  readable registrations keeps those routes.

### Cyclomatic complexity (`attributes.cyclomatic`)

Every Function, Method and Test node whose declaration has a body carries `attributes.cyclomatic`:
a JSON integer `1 + D` in `1..100000`, where `D` is the number of decision points inside that
node's own body. A trait method without a default body carries **no** key — never `0`. The value is
a pure function of the source text (same file, same value on every platform). It is counted inside
the existing call-extraction walk (`CallVisitor`): no second walk, no second parse, and no recursion
beyond the existing one, so the nesting guard of `nesting.rs` still bounds the stack.

| Construct | Counts |
|---|---|
| `if` (each one; an `else if` is a nested `if`, an `if let` is an `if`, a plain `else` adds nothing) | +1 |
| `let PAT = EXPR else { .. }` | +1 |
| `while` (including `while let`), `loop`, `for` | +1 each |
| each `match` arm except an arm whose pattern is exactly `_` (an or-pattern `A \| B` is one arm; an identifier catch-all such as `other =>` is an ordinary arm) | +1 |
| an arm guard (`pat if cond =>`) | +1 more |
| `&&`, `\|\|` | +1 per operator |

Not counted: `?`, `break` / `continue` / `return`, plain `else`.

Nested bodies: closures and `async` blocks are not nodes, so their decision points count toward the
enclosing node. Nested `fn` / `impl` / `trait` / `mod` items inside a body are neither nodes nor walked
(`nested-fn-items`), so their decision points are counted nowhere. Only the `assert*!` macros are parsed
by the walk (their decision points count); every other macro body is opaque and counts nothing. A node
that several bodies share (one method name in two impl blocks) is one node with a widened `span`; its
value is `1 + D1 + D2`.

Bounds: one linear pass per body (bodies never overlap); a larger value is capped at `100000` with no
diagnostic and no extra error code.

### Graph facts: Test / TESTS, IMPLEMENTS / INHERITS, IMPORTS

All three mirror the TypeScript adapter conventions (CD2): same node kinds, edge direction,
resolution labels and evidence spans.

**Module tree.** The worker receives only `.rs` files, so crate roots follow Cargo's layout:
`src/lib.rs`, `src/main.rs` (or at the workspace top), `src/bin/*.rs`,
`tests|examples|benches/*.rs` and `tests|examples|benches/<dir>/main.rs` (no `src` ancestor); a
`main.rs` / `lib.rs` deeper under those directories (`tests/ui/pass/main.rs`) is a root of a
fixture, not a Cargo target; a `lib.rs` / `main.rs` anywhere else is a root
only when no root reaches it through `mod` (a module file named `main.rs` keeps its crate). From
each root the tree follows `mod x;` (`x.rs` or `x/mod.rs`; children of a non-mod-rs file live in
`<stem>/`; Rust Reference "Modules"). `#[path = "…"]` is honoured only when the normalized path
stays inside the crate root's directory (not absolute, no backslash, no escape); otherwise the
module file is not followed and a `RUST_PATH_ATTR_SKIPPED` warning is emitted. Files no root
reaches are *orphans*: they get a pseudo root, and `crate::` / `super::` beyond that root is
never claimed `verified`.

**Test / TESTS.** A `fn` whose attribute path is `test`, `tokio::test`, `async_std::test`,
`rstest` or `rstest::rstest` (any module, inline `mod tests`, `tests/*.rs`) is a `Test` node
(qualifiedName `module::name`, like Functions; it is not also a Function) with a `verified`
`CONTAINS` edge from its File. Calls in the test body produce the usual CALLS edges from the Test;
every CALLS edge that is `verified` or `heuristic` and targets a non-Test workspace symbol also
yields a `TESTS` edge (Test → target) with the same resolution and ambiguity. Unresolved calls and
UnknownExternal targets yield no TESTS edge. The arguments of `assert!`, `assert_eq!`,
`assert_ne!` and the `debug_assert*` forms are walked as expressions; other macro bodies are not.

A `fn` marked as a test is a `Test` node only when `cargo test` lists it in its default
configuration; otherwise it stays a Function and a `RUST_TEST_NOT_COLLECTED` warning gives the
reason: the fn or a module around it carries a configuration gate (`#[cfg(windows)]`,
`#[cfg(feature = "slow")]`, `#![cfg(unix)]`; `cfg(test)` alone is not one), its file is an
orphan (no `mod` declaration and no Cargo target layout reaches it: a file under `src/` that
nothing declares, `tests/sub/helper.rs` next to a `tests/sub/main.rs`), its crate root is an
`examples/` or `benches/` target (`cargo test` builds examples and does not run them), or a
`main.rs` / `lib.rs` more than one directory below `tests/`, `examples/` or `benches/` (a fixture
crate, not an auto-discovered Cargo target), or a plain `#[test]` takes arguments (rustc rejects
it; when another attribute macro sits on the fn (`#[test_case(..)]`, `#[test_matrix(..)]`, `#[rstest]`,
`#[serial]` or any attribute the worker does not know) the warning says "another attribute macro rewrites
the fn; the tests it generates are not modelled", because such a macro may turn the arguments into cases
and generate the tests itself; no fact differs). The warning for the last two cases reads "its crate root lies inside a `tests/`,
`examples/` or `benches/` folder, and without Cargo.toml it cannot be told whether `cargo test`
builds and runs it". Known gap: a workspace member crate under `examples/<name>/` or
`tests/<name>/` (listed in `[workspace] members`, so `cargo test --workspace` runs its tests) is
indistinguishable from a fixture crate of the same shape without `Cargo.toml`; its tests stay
Functions. A `Cargo.toml` is not read: `test = false`,
`harness = false`, `autotests = false`, `[[test]] path = ...` and the features of a run are
runner settings the worker does not see, and a module declared by a macro (`automod::dir!`) is
not followed; the tests of such files are Functions, never listed as tests.

**IMPLEMENTS / INHERITS.** `impl Trait for Type` → `IMPLEMENTS` (type → trait); `trait A: B + C` →
`INHERITS` (trait → supertrait). The trait path is resolved through the module tree (`crate::`,
`self::`, `super::`, child modules, `use` aliases and glob imports of known modules):

| Situation | resolution | Target |
|---|---|---|
| exact path to an in-set trait and the type resolved exactly | `verified` | that Interface |
| exact trait, type matched by name only / trait name matched by name (single) | `heuristic` + ambiguity | that Interface |
| several same-named traits and no path evidence | `unresolved` + ambiguity | UnknownExternal (no edge to any candidate) |
| `std`/`core`/`alloc` path or std prelude trait (`Default`, `Send`, …) | `heuristic` + ambiguity | UnknownExternal (`std::fmt::Display`) |
| path rooted at a name that is not defined in the workspace (external crate) | `heuristic` + ambiguity | UnknownExternal (`serde::Serialize`) |
| nothing matches | `unresolved` | UnknownExternal (written path) + warning |

The owner type of an `impl` is the struct/enum the module tree proves; a name match is used only
when the path is not provable AND exactly one struct/enum has that name. A type that resolves
outside the set (`use std::io::Error; impl Display for Error`) is `IMPL_UNKNOWN_TYPE` and several
same-named types are `IMPL_AMBIGUOUS_TYPE`; neither draws an IMPLEMENTS edge or binds methods.
An `impl` or a trait whose gates do not all hold wherever its source exists (see "Build
configuration") draws its edge as `heuristic` with the gate in `ambiguity.reason`; so does a trait
whose only declarations are gated. An `impl`
whose self type is a generic parameter of the impl (`impl<T: Marker> Tr for T` next to a
`struct T`) is not an impl for the struct: it emits no IMPLEMENTS edge and binds no methods.
Negative impls and impls for non-path self types (`&T`, `[T]`) emit no IMPLEMENTS edge;
`#[derive]` generated impls and `where Self: Trait` bounds are not modeled. Trait-dispatch call
resolution is NOT implemented. Ambiguity blocks of IMPLEMENTS, INHERITS and of unresolved
multi-candidate CALLS edges list at most 20 candidate names, sorted, and `ambiguity.reason`
states the total (for CALLS it ends with "(20 of N candidates shown)" when more matched, and
the CALLS rationale states N and spells out only the first 3 names). The edge never points at
any candidate.

**Bounded output.** Declarations that map to the same IMPORTS target share one edge with one
rationale (the total count is stated) and at most 8 evidence spans. At most 4096 `use` leaves
per item and 10 000 per file are recorded (`RUST_USE_LIMIT`), paths longer than 64 segments and
brace groups nested deeper than 64 are dropped, and inline `mod` nesting beyond 128 is not
analyzed (`RUST_INLINE_MOD_DEPTH`). `assert*!` macros nested inside walked macros are re-parsed
at most 2 levels deep.

**Emission priority and response budget (K-036).** CALLS, ROUTES_TO and TESTS are emitted first
(declaration and body passes); IMPLEMENTS / INHERITS and then IMPORTS are emitted afterwards and
only while the estimated response size is under 54 MB (on real code the estimate is 1-3% below
the real size, so about 55 MB, 17% under the adapter's 64 MiB limit), so graph facts never push
a response over that limit and CALLS is never starved. Within the graph facts, those that point
into the workspace are emitted before the heuristic ones to `UnknownExternal` nodes (std /
external crates, about 1 KB each), so the budget drops those first. Past the budget the
remaining graph-fact edges are not emitted and one `FACT_BUDGET_EXCEEDED` diagnostic is raised
after the last phase. The budget covers graph facts only: a workspace whose CALLS facts alone
exceed the limit is not made smaller by it.

**IMPORTS (File → File).** `mod x;` → the module file (`verified`; `Missing` file → `unresolved`
+ UnknownExternal `module::x`). `use crate|self|super::…` and `use child::…` → the file of the module
the path reaches: `verified` when the path ends at a module or the imported item is declared there,
`heuristic` when only the module is proven (the item may be re-exported / macro-generated),
`unresolved` when the path leaves the tree earlier. A `mod x;`, a `use` or a `use` through a
module whose gates do not all hold wherever the importing file exists (see "Build configuration")
are `heuristic` with the gate in `ambiguity.reason` (two `#[cfg]` alternatives of one `mod sys;` both stay `heuristic`).
`std`/`core`/`alloc` and unknown first segments
(external crates; `Cargo.toml` is not read, so workspace crates are not matched by name) become an
UnknownExternal named by the crate with `heuristic` + ambiguity. Self edges are skipped. A module
with more than 32 glob imports is "blind": names no explicit binding provides stay unresolved.

### `unsupportedConstructs` (not modeled)

`trait-method-dispatch` (the receiver type of a method call is not resolved → heuristic),
`macro-defined-items` (macro bodies other than the assert family and macro-defined items are not
walked; a diagnostic is emitted), `use-reexport-resolution` (re-export chains, `cfg_attr(path)`),
`cross-crate-symbol-resolution` (symbols outside the set become UnknownExternal),
`nested-fn-items` (bodies of nested fn/trait/impl items inside a function are not walked; the
names they declare do hide module functions, see "Local scopes"),
`struct-literal-references` (`Order { .. }` produces no edge), `derive-generated-impls`,
`where-clause-heritage`.

Two limits are not in that list because the worker has no diagnostic for them: it reads no
`Cargo.toml` (features, `test = false`, `harness = false`, `[[test]]` paths are not seen), and a
module declared by a macro (`automod::dir!`, `include!`) is not followed, so the files it brings in
count as orphans.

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
  `LIMIT_EXCEEDED` (resource limits, table above); the worker never invents its own codes.
- File-level parse problems are NOT errors → `status: "partial"` plus `diagnostics` (above).

## 5. Version fields

- `protocolVersion` is optional in requests; if present it must be `"1"`.
- Responses always carry `protocolVersion: "1"`; `worker.analyzerVersion` is kept in sync with
  `[package].version` in `Cargo.toml` (the acceptance test reads it from the manifest) and is
  written to `Evidence.analyzerVersion`. It is the internal analyzer version and is independent
  of the Causoryn package release version.
- A breaking change (field name or meaning) bumps the version; adding a new field does not.

## 6. Determinism contract

- Identical `files` input → byte-identical response line (the acceptance test compares two runs
  byte for byte).
- Sources are sorted by relativePath (ordinal); nodes are sorted by the canonical key
  (kind, qualifiedName, relativePath) and edges by (kind, from, to, resolution); no clock is
  read; only `BTreeMap` / `BTreeSet` ordered structures are used.

## 7. Acceptance run (fixture)

`examples/fixture-rust-app/` (3 files: `main.rs`, `services.rs`, `repositories.rs`) is sent over
stdin; acceptance tests are `tests/rust-worker.test.ts`
(`npx vitest run tests/rust-worker.test.ts`) and `adapters/rust/test/rust-adapter.test.ts`. When
`cargo` is available, the test bootstrap runs the (incremental) build on EVERY run and fails the
suite explicitly on a build error; a Rust build regression never passes as a silent skip. A skip is
legitimate only when `cargo` is not found (reported as not run). Rust unit tests: `cargo test` in
`native/rust-worker`.

- **Positive:** `GET /orders → list_orders` and `POST /orders → create_order` `ROUTES_TO` edges
  are `heuristic` (the fixture holds no registration: a library crate; the path is the
  attribute's own, see "Route detection"); `list_orders → create_audit_entry` (same module) is a `verified` CALLS edge; the
  qualified-path calls `list_orders → OrdersService::new` and
  `OrdersService::new → OrderRepository::new` are `heuristic` with
  `ambiguity.candidates = [<the single match>]` and a reason containing
  `unverified-module-prefix-suffix-match`; the method call `service.list()` is `heuristic`; the
  `save` call is `unresolved` (no edge to either candidate) with ambiguity over the trait and
  `impl` candidates (`OrderRepository::save`, `OrderStore::save`); `std::env::var` is `unresolved` with an
  UnknownExternal target; a bare call that matches a single function in another file is
  `heuristic`; evidence lines match the fixture text; node and edge kinds stay within the domain
  catalog.
- **Negative:** empty / missing `files`, a `..` segment, an absolute path, a duplicate path, an
  unknown top-level field, an unknown `files[]` field, a missing `id`, an unknown `type`, an
  unknown `protocolVersion`, malformed JSON, or `maxNodes` out of range (0, 250001) or not an
  integer (1.5, `true`) → `INVALID_ARGUMENT` with the `id` echoed; the worker keeps running after
  a malformed line. Limits: 3 MB of content and 5001 files → `LIMIT_EXCEEDED`.
- **Partial:** a syntax error → `status: "partial"` with diagnostics carrying file and line; the
  graph is still produced.
- **Node budget:** `maxNodes` range and integer rejections give `INVALID_ARGUMENT`; the upper bound
  (`250000`) is accepted; `maxNodes: 5` on a 13-node set emits 5 nodes, drops edges whose endpoints
  were not emitted (no dangling edges), adds `RESPONSE_TRUNCATED` with `status: "partial"`, keeps
  only the evidence of emitted edges, and the truncated response repeats byte for byte. A
  symbol-heavy input (8,000 distinct same-module calls) finishes within the time budget in one run
  (`push_edge` uses a `BTreeMap` index — no O(E²) linear scan).
- **Determinism:** the same request gives a byte-identical response line in two runs.
- **Standard table:** `tests/rust-worker-standard.test.ts` runs every row of the Rust rules table
  (`tests/fixtures/standard/rust/<ROW-ID>/`: the example files and an `expected.json` with the
  rule, its source, the oracle command with the literal output it printed, and the model the
  worker owes: `positive`, `outside` or `negative`) through the built worker, one NDJSON request
  per fixture. The worker emits nothing the oracle (rustc, `cargo test -- --list`, the framework)
  does not register; `positive` rows are proven, `outside` rows are never claimed `verified`.
