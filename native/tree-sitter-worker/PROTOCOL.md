# Tree-sitter Worker stdin/stdout Protocol — v1

The tree-sitter worker is the local, deterministic, LLM-free analyzer for Java, Kotlin and PHP. It parses source with `web-tree-sitter` (a WebAssembly build of the tree-sitter runtime) and three vendored grammar files, and it never writes to the analyzed workspace: all analysis happens in memory. The message framing, error envelope, node, edge and evidence shapes follow `native/python-worker/PROTOCOL.md` (protocol v1); this file lists what is specific to the tree-sitter worker. Field names match the snapshot input contract in `packages/domain/src/snapshot.ts` (node, edge and evidence records with node references and no identifiers).

- **Transport:** local stdio, line-delimited JSON, exactly one JSON object per line.
- **Encoding:** UTF-8 without BOM. Newlines inside JSON strings are `\n` escapes, so framing cannot break.
- **stdout discipline:** stdout carries protocol lines only. Every log line goes to stderr with the prefix `[tree-sitter-worker] `.
- **Optional fields** are omitted instead of written as `null`. The only exception is `id`, which is an explicit `null` in error responses when the request line could not be parsed.
- **One language per process.** The worker is started once per language and request. The `--language` argument selects the grammar; every request must repeat the same language.

## 1. Process model

The host starts the worker as a child process. The command and arguments are fixed; source text and paths travel only over stdin and are never part of the command line.

```
<node executable> [V8 flags] --max-old-space-size=1024 --permission --allow-fs-read=<worker directory> <worker bundle> --language <java|kotlin|php>
```

| Part | Rule |
|---|---|
| Executable | The absolute path of the running Node binary (`process.execPath`). It is never looked up through the current directory or the analyzed workspace. The adapter reports the worker unavailable when the host runtime is not Node. |
| V8 flags | Per language. Every language starts with `--max-semi-space-size`, which caps the young generation: 8 for Java and PHP, 4 for Kotlin (measured on Windows, peak resident memory on a generated 1 MB input without and with the flag: Java 250 and 204 MiB, Kotlin 384 and 272 MiB, PHP 267 and 195 MiB; on 20 MB of source it saves 100-140 MiB, with no change in time beyond the run-to-run noise). Every language also starts with `--max-old-space-size=1024` and `--optimize-for-size`; on a `node:24` Linux container the latter together with the chunked response writer below lowers the 1 MB peaks to Java 156-161 MiB, Kotlin 176-177 MiB and PHP 142-149 MiB (Windows: 154, 175 and 128 MiB; the Windows figures above are from before that change). Kotlin also starts with `--liftoff-only` (the grammar's generated lexer otherwise makes V8 compile for a long time and use about 580 MiB; with the flag the parse alone peaks at about 116 MiB). The flags have to be on the command line: setting them from inside the process does not help. |
| Heap | `--max-old-space-size=1024`. A crash from heap exhaustion is reported as an unavailable worker. |
| Permission model | `--permission` with read access to the worker directory only. Writing files, spawning processes, worker threads and native addons are denied (`ERR_ACCESS_DENIED`) while parsing keeps working. The permission model is a seat belt, not a sandbox: it does not cover the network on Node 24. The worker imports no network module. |
| Environment | Only `SystemRoot`, `TEMP` and `TMP` of the host environment reach the worker (those that are set). There is no `PATH`, no `NODE_OPTIONS` and no secret: the host starts the runtime by its absolute path and the worker starts nothing. |
| Working directory | The worker directory. |
| Assets directory | `<worker directory>/tree-sitter/`, a fixed name next to the worker bundle. It holds the runtime wasm (`web-tree-sitter.wasm`) and the grammar files (`tree-sitter-java.wasm`, `tree-sitter-kotlin.wasm`, `tree-sitter-php.wasm`). The worker finds it from the location of its own bundle (`import.meta.url`), never from an argument, an environment variable or the analyzed workspace, so the permission grant above (read access to the worker directory) covers it in a development tree and in an installed package alike. The build (`scripts/build-tree-sitter-worker.mjs`) copies the verified files there. |
| Spawn | `shell: false`; arguments are passed as an array. |

The worker reads no environment variable and no flag for its limits; the constants in section 3 are fixed. A test-only entry point may pass a smaller wasm memory limit to the same code path.

## 2. Framing and lifecycle

```
stdout <- {"id":...,"protocolVersion":"1","status":"ready",...}\n   (one line per request; the process may write it in several consecutive pieces, so a reader joins the bytes up to the newline before it parses and decodes UTF-8 across piece boundaries)
stderr <- [tree-sitter-worker] ...                                     (logs, not part of the protocol)
```

- Each non-empty line on stdin is one request; empty lines are skipped.
- The worker exits with code `0` when stdin reaches EOF. It exits with `1` only when stdout or stdin breaks (`EPIPE`).
- The host starts a fresh process for every analysis request and for every retry after an abort. The worker is never a long-lived daemon.

## 3. Request — `type: "analyze"`

```json
{
  "id": "req-1",
  "type": "analyze",
  "protocolVersion": "1",
  "language": "java",
  "files": [
    { "path": "src/main/java/app/Orders.java", "content": "... source ..." }
  ],
  "skipPaths": ["src/main/java/app/Huge.java"],
  "incomplete": true,
  "maxNodes": 250000,
  "deadlineMs": 24000
}
```

| Field | Type | Rule |
|---|---|---|
| `id` | string or number | Required. Echoed in the response (booleans are rejected). |
| `type` | string | Required. Only `"analyze"` is supported. |
| `protocolVersion` | string | Optional. When present it must be `"1"`. |
| `language` | string | Required. `"java"`, `"kotlin"` or `"php"`. It must equal the `--language` argument of the process, otherwise `INVALID_ARGUMENT`. A language that has no registered support in the worker is also answered with `INVALID_ARGUMENT`. |
| `files` | array | Required, at least one entry. The in-memory source bag. |
| `files[].path` | string | Required. Workspace-relative POSIX path of at most 4,096 bytes. Absolute paths, drive letters, control or Unicode format characters, `\`, and empty, `.` or `..` segments are rejected. A path may appear only once. |
| `files[].content` | string | Required. The full source text; it must be valid Unicode (a lone surrogate is rejected). |
| `skipPaths` | array of strings | Optional. Request paths that get a `File` node and a `FILE_SKIPPED` diagnostic only; they are not parsed. Every entry must be one of the request's `files[].path` values. |
| `incomplete` | boolean | Optional. The host sets it to `true` when it withheld at least one file of this language from the request (a path that breaks the per-file rules, a file that is too large), so the worker cannot see every declaration of the workspace. Only the boolean `true` is accepted: `false`, `null`, a string, a number, an object or an array is `INVALID_ARGUMENT`; an absent field means the request holds every file. See "Incomplete requests" below. |
| `maxNodes` | integer | Optional. The node budget of the response, `1..250000`; anything else is `INVALID_ARGUMENT`. Defaults to `MAX_RESPONSE_NODES`. |
| `deadlineMs` | integer | Optional. The time the worker may spend on this request, in milliseconds, counted from the moment it receives the request line, `1..3600000`; anything else (zero, a negative or fractional number, a string, `null`) is `INVALID_ARGUMENT`. Absent means no deadline. See section 3.2. |

An unknown field on the request or on a `files[]` entry is `INVALID_ARGUMENT` (strict schema).

**Incomplete requests.** The worker treats a request as incomplete when `incomplete` is `true`, when `skipPaths` is not empty, or when it received a file and ended it without its whole outline. That last case covers a file cut by the request deadline (`REQUEST_DEADLINE_EXCEEDED`: the file being parsed, the file whose outline walk the deadline interrupted, and every later file), a parse that ran out of its time or tick budget (`PARSE_TIME_EXCEEDED`, `PARSE_BUDGET_EXCEEDED`), a file that the parser could not read or ran out of memory on (`ADAPTER_INTERNAL`, `PARSE_ABORTED`), an outline that could not be extracted, a subtree or the tail of a file that the depth cap or the work budget skipped, and an outline cut for the request's allowance of analyzed declarations (`ADAPTER_INTERNAL`). Such a file is as invisible as a withheld or skipped one: a declaration that is closer than the one the worker found may live in it. The decision is made when phase A ends, before any fact is resolved, so it does not depend on the order of the files. In that mode every resolution whose proof is the absence of a closer declaration is `heuristic` instead of `verified`, with the ambiguity reason "the request is incomplete; a closer declaration may be in a file that was not analyzed". The rungs this applies to are: a function of the global namespace reached from a namespace (PHP), a function of a wildcard import, a member of a static wildcard import, and a type bound through a wildcard import (for a call on the type, a constructor call and an INHERITS / IMPLEMENTS edge). A resolution that does not rest on an absence keeps its level: an explicit import or static import that names the target, a function of the same namespace, a member of the type itself, a type of the same package or of an explicit import, and a type that the file names by its qualified name (each unless an open supertype chain, below, applies).

**Open supertype chains.** A supertype outside the request is invisible in every mode, complete or incomplete: it may declare the name a call uses. In an incomplete request a supertype bound through a wildcard import is unknown as well (a file that was not analyzed may declare a type of that name in the package, which would win), so a member reached through it is not proven either. A call is then `heuristic` with the ambiguity reason "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer" in these cases, and in no other:

- A member is found in a supertype and an unknown supertype lies nearer to the type than the declaring type, or at the same distance when it can win: against a member of an interface or trait (a class method beats a default method), and in PHP against any inherited member (a trait beats the parent class). The scan counts every type on the way, at most 512 (a longer chain counts as open). A member of the type itself, and a member of a supertype with no unknown supertype between the two, keep their level; an unknown supertype only above the declaring type does not cap.
- A member of an outer type is found and a nearer enclosing type has any unknown supertype (that supertype may declare the name itself).
- The explicit import, static import, same namespace, wildcard import, static wildcard import and global function rungs are reached only because no enclosing type has the member. When any enclosing type has an unknown supertype anywhere in its chain, that absence is not proven and these rungs are `heuristic`, in a complete request as well. A bare PHP call never reaches a member, so for PHP these rungs are not affected.
- An inherited PHP `__construct`: the constructors found are capped as the first case, and a type whose chain has none is capped when the chain holds an unknown supertype.

When several caps apply to one call the first one in this order sets the reason: the lambda or anonymous body guard, the open supertype chain, the incomplete request.

### 3.1 Limits

All limits are fixed in protocol v1. Except for the three time rows (the parse time budget, the request deadline and the request time) they are deterministic: the same input produces the same output. The time rows are described in section 3.2.

| Limit | Value | Behavior on excess |
|---|---|---|
| `MAX_FILE_CONTENT_BYTES` | 2,000,000 bytes per file (UTF-8) | The request is rejected with `LIMIT_EXCEEDED`. |
| `MAX_FILE_COUNT` | 5,000 files per request | The request is rejected with `LIMIT_EXCEEDED`. |
| `MAX_REQUEST_LINE_BYTES` | 64,000,000 bytes per request line | The line is discarded up to the next newline; a response with `id: null` and `LIMIT_EXCEEDED` is written and the loop continues. |
| `MAX_RESPONSE_NODES` | 250,000 nodes per response | Nodes beyond the budget are not emitted, and edges whose end was not emitted are dropped, so no edge dangles. A `RESPONSE_TRUNCATED` diagnostic is added and the status is `partial`. |
| `MAX_RESPONSE_BYTES` | 40,000,000 bytes per response | Nodes, edges, evidence and warnings are charged at their serialized size. When the budget is spent nothing else is accepted (except one `File` node per file), and a `RESPONSE_TRUNCATED` diagnostic is added. |
| `MAX_RESPONSE_LINE_BYTES` | 60,000,000 bytes per response line | A `LIMIT_EXCEEDED` line that echoes the request `id` replaces the response. |
| Emission order | declarations, then `CALLS` and `TESTS`, then `IMPORTS`, `INHERITS` and `IMPLEMENTS` | Under a node or byte budget the later groups are cut first. The truncation diagnostic is last. |
| Outline items | 1,500,000 per request (symbols, supertypes, imports, tests, routes, call sites and referenced names of all files together) | Files are processed in path order. The outline of the file that crosses the budget is cut (declarations are kept first, references last) and gets one `ADAPTER_INTERNAL` diagnostic; later files get no items. This bounds memory; the status is `partial`. |
| Tree walk depth | 10,000 nodes deep | Every walk uses an explicit cursor stack and never recurses. A deeper subtree is skipped; the file keeps the facts found so far and gets one `ADAPTER_INTERNAL` diagnostic. The status is `partial`. |
| Parse tick budget | `10,000 + bytes / 16` progress callbacks per file | A tick is one call of the parser's progress callback. The callback returns `true` past the budget, which cancels the parse. The file keeps its `File` node and gets `PARSE_BUDGET_EXCEEDED`. Realistic generated sources of 1 MB need one tick per 70-90 bytes, which is 16-20 % of the budget (the calibration test caps realistic sources at 34 %), so the budget is a margin of about 5 times over them; the share that the worst adversarial shapes use grows with the file size, because the budget has a fixed part of 10,000 ticks that counts for less in a large file: a long chain of generic calls in Kotlin needs one tick per 15.3 bytes, which is 68 % of the budget at 300 KB and 97 % at the file cap of 2,000,000 bytes (the Java cast chain uses 79 % and the PHP heredoc shape 81 % at that size). These figures were measured with the approach of the calibration test, at 300,000 and at 2,000,000 bytes, in one run alone on one machine; tick counts do not depend on the wall clock. The calibration test itself measures at 300 KB only. A tighter budget would turn a 2 MB file of that shape into `PARSE_BUDGET_EXCEEDED`. The number of ticks does not depend on the wall clock. The value may be tightened by future measurements, never loosened without a test. |
| Parse time budget | `5,000 ms + bytes / 64` ms of wall-clock time per file (64 bytes per millisecond is 64 KiB per second) | The parse is cancelled at the next progress callback after the budget. The file keeps its `File` node and gets `PARSE_TIME_EXCEEDED`; the rest of the request is analyzed. The tick budget above is checked first. See section 3.2. |
| Request deadline | `deadlineMs` of the request, from the receipt of the request line | Parsing and outlining stop after half of it, and the fact resolution after all of it. Files that were not finished get `REQUEST_DEADLINE_EXCEEDED`; the answer is `partial` and is sent before the host's kill. See section 3.2. |
| Wasm linear memory | initial 512 pages (32 MiB), maximum 4,096 pages (256 MiB) | A memory abort is handled as described in section 6. |
| Request time | `max(30 s, 20 s + totalSourceBytes / 64 KiB per second)` | Enforced by the host, which kills the process when the time is spent. A caller value equal to the port default (30 s) means "scale with the request" and uses this formula; any other caller value is used as given. This is infrastructure protection and is not part of the deterministic output. The result is an unavailable worker with an explicit warning. The two time guards above exist so that this kill is not the normal way a slow request ends. |

### 3.2 Time guards and determinism

The output of the worker for an input is byte-identical across runs, with one exception: **the two wall-clock guards**. Every other limit counts things (bytes, nodes, ticks, depth) and never reads a clock. The tick budget stays the clock-free guard for the parse. A time guard can only change the output by firing, and when it fires, each file it touched carries a diagnostic with the code below, so a response without one of these two codes did not depend on the clock.

**Parse time budget.** The progress callback also cancels the parse when the wall-clock time of the file's parse exceeds `5,000 ms + bytes / 64` ms (`bytes` is the UTF-8 size of the file). The pinned Kotlin grammar parses a file that is only top-level declarations with annotation arguments (`@A(1) class C0`, repeated) in time that grows with the square of the number of declarations: 4,000 of them (71 KB) take 9.9 s, 8,000 (143 KB) take about 30 s. It makes about one progress callback per 13 bytes, so the tick budget (`10,000 + bytes / 16`) never fires, while the time per callback grows. The time budget ends such a parse (8,000 declarations: after 7.2 s) and the file gets `PARSE_TIME_EXCEEDED`. The message names the budget, which depends only on the size (`the parse took longer than its time budget of 7232 ms and was cancelled`), never the time that was measured. The cancel point is a progress callback; the longest gap between two callbacks measured on that hostile shape is 75 ms.

Margin against normal files, measured as the pure parse time of the worker's grammars on a quiet machine (five runs, generated sources and block-repeating sources, production V8 flags):

| Language | Size | Parse time (median / slowest of 5) | Budget | Margin (median / slowest) |
|---|---|---|---|---|
| Java | 1 MB | 0.44-0.47 s / 0.50-0.60 s | 20.6 s | 44-47x / 34-41x |
| Java | 2 MB | 0.74-0.89 s / 1.0 s | 36.1 s | 40-49x / 34-36x |
| Kotlin | 1 MB | 0.60-0.74 s / 0.69-0.94 s | 20.6 s | 28-34x / 22-30x |
| Kotlin | 2 MB | 1.26-1.28 s / 1.45-1.53 s | 36.1 s | 28-29x / 24-25x |
| PHP | 1 MB | 0.39-0.61 s / 0.44-0.71 s | 20.6 s | 34-53x / 29-47x |
| PHP | 2 MB | 0.67-1.0 s / 0.81-1.07 s | 36.1 s | 36-54x / 34-45x |

The smallest margin is 22x, so a machine would have to be more than twenty times slower than the measuring machine for a normal file to hit the budget.

**Request deadline.** The host sends `deadlineMs`: the request time minus a reserve for serializing and sending the response (the larger of 5 s and 20 % of the request time; the worker always keeps at least half of the request time; writing a 27 MB response took about 1.6 s). The host clamps the value to 3,600,000 ms (one hour), the largest `deadlineMs` the worker accepts, so a request time of 4,500,000 ms (75 minutes) or more still gets one hour and the host keeps the rest as reserve. The worker counts it from the moment it receives the request line, so request validation and the start of the parser runtime are part of it. It is checked:

- before every file, at every progress callback of a parse, and every 4,096 nodes of the syntax walk that extracts the outline (phase A, parse and outline);
- before every file of the declaration, route, import and supertype stages, before every import statement and every file of a wildcard import, every 256 tests of the test acceptance, and at every call site (phase B, fact resolution; these loops are the only fact work that can run long). The heritage list of a file is grouped by owner once, the functions and members a name reaches are selected once per name and argument count, and the names a file refers to are collected once per file, so the declaration, route, import, supertype and test stages are linear in the size of the request. The call stage is not strictly linear: each call site that gets past the members of its enclosing types, the explicit imports and its own namespace is looked up in every wildcard import and static wildcard import of its file, so its cost is the number of such call sites times the number of those imports in their file (each single lookup is memoized and cheap, the loop is not); the deadline check at every call site is what bounds it. The Kotlin outline also reads the supertypes of the top-level type declarations of a file once before its walk (declarations only, no bodies and no function bodies), under its own depth and work caps, and decides whether a class may be a spec from them. A class that reaches more than 512 types of the file, the class itself counted, answers "maybe"; this does not depend on which class was decided first. A "no" is kept for every type a walk looked at, together with a bound of the number of types it reaches, so the next class or `init` block that reaches them is answered without a walk while that bound stays within the cap; when it does not, the class is walked again without the kept answers, which counts exactly. One decision therefore looks at at most twice 512 types of the file and their supertype lists (each list holds at most 256 names), so it costs a constant bound, not time linear in the size of the file, and the request deadline bounds the sum.

Phase A may use half of the deadline. The rest is for phase B, which was measured at 0.3 to 0.9 times the parse and outline time of the same files (fact resolution and response assembly, without serialization); without that split a deadline that cuts a parse would leave no time to resolve the files before it. When phase A reaches its half:

1. the parse in progress is cancelled, or the outline walk in progress ends and its partial outline is discarded;
2. that file and every later file get `REQUEST_DEADLINE_EXCEEDED` and only their `File` node, with no further parsing or fact work (a file in `skipPaths` still gets `FILE_SKIPPED`);
3. phase B runs on the outlines of the files that were finished, so their declarations, calls, imports and supertypes are kept.

If phase B itself reaches the deadline, the resolution stops where it is, the facts emitted so far are kept, and every file with facts of its own that was not already marked gets `REQUEST_DEADLINE_EXCEEDED` with the message that its facts may be incomplete. The response is `partial` and is written before the host's kill. Neither code sets `abortedPath`, so neither starts a restart.

The deadline cannot interrupt the steps that have no checkpoint: building the index of declarations and the hierarchy (4-120 ms measured for 1-2 MB of source), sorting and serializing the response, and a single progress-callback interval of the parser. The host's reserve covers them.

## 4. Response — `status: "ready" | "partial"`

```json
{
  "id": "req-1",
  "protocolVersion": "1",
  "status": "partial",
  "worker": { "analyzerId": "java-worker", "analyzerVersion": "0.1.0" },
  "capabilities": {
    "astParse": true, "symbolResolution": true, "containsEdges": true,
    "callEdges": true, "importEdges": true,
    "routeDetection": "...", "frameworkLinkers": false
  },
  "coverageRatio": 0.5,
  "unsupportedConstructs": ["..."],
  "warnings": ["..."],
  "diagnostics": [{ "relativePath": "src/Big.java", "code": "PARSE_BUDGET_EXCEEDED", "message": "...", "line": 0 }],
  "abortedPath": "src/Huge.java",
  "nodes": [], "edges": [], "evidence": []
}
```

- `status` is `"ready"` only when there is no diagnostic. A language is never reported `ready` when a file was skipped, cancelled, aborted or cut.
- `coverageRatio` is the number of `verified` edges divided by all edges (four decimals); it is `1.0` when there are no edges.
- `abortedPath` is present only after a wasm memory abort (section 6).
- `unsupportedConstructs` lists what the analyzer does not model; it never guesses. The list is part of the claimed capability level and is pinned by tests.
- `worker.analyzerId` is `java-worker`, `kotlin-worker` or `php-worker`; `worker.analyzerVersion` is the adapter version and is copied to every evidence record.

### 4.1 Nodes, edges and evidence

Shapes are the same as in `native/python-worker/PROTOCOL.md`, with these language-specific points:

- **Node kinds used:** `File`, `Class`, `Interface`, `Function`, `Method`, `Test`, `Endpoint`, `UnknownExternal`. `language` is `java`, `kotlin` or `php` on every node, including `UnknownExternal`.
- **Qualified names:** `File` uses the relative path. Types use the package or namespace plus the type name (`pkg.Outer.Inner` for Java and Kotlin, `Ns\Class` for PHP); members append `.name`. `Endpoint` is `"{VERB} {path}"`.
- **`File.attributes.sourceHash`:** the SHA-256 of the file's UTF-8 content, 64 hex digits.
- **`Function`, `Method` and `Test` nodes with a body** carry `attributes.cyclomatic`, an integer `1..100000` (`1 + decision points` of the node's own body, counted by an iterative walk with a work budget of 4,000,000 visited nodes per body; above either limit the value is 100000). Abstract and interface members carry no key.
- **Edges:** `CONTAINS`, `CALLS`, `TESTS`, `IMPORTS`, `INHERITS`, `IMPLEMENTS`, `ROUTES_TO`. `IMPORTS` is `File -> File` (`verified`) or `File -> UnknownExternal` (`heuristic`, or `unresolved` with a warning when a root that is in the request has no matching file).
- **Resolution labels:** `verified` means the target is proven by the request; `heuristic` means name- or declared-type-based, with the ambiguity attached; `unresolved` means an `UnknownExternal` target and no invented symbol. No type inference and no overload resolution beyond arity is claimed.
- **Names built from source text:** control characters are removed and Unicode format characters are rejected; a name longer than 200 characters is cut and suffixed with `...#<12 hex digits of its SHA-256>`.
- **Comments and string contents never produce facts.**
- **Determinism:** the same `files` produce the same response line byte for byte, independent of the order of `files`. Nodes, edges and evidence are sorted by canonical keys. No wall-clock value reaches the output: the two time guards of section 3.2 can decide which files are cut, and then the files they cut carry `PARSE_TIME_EXCEEDED` or `REQUEST_DEADLINE_EXCEEDED`; a response without those codes does not depend on the clock.

## 5. Diagnostics and error responses

### 5.1 Per-file diagnostics

A file-level problem is never an error response. The file keeps its `File` node, the rest of the request is analyzed, and the status is `partial`.

| Code | Meaning |
|---|---|
| `PARSE_BUDGET_EXCEEDED` | The parse tick budget was spent and the parse was cancelled. |
| `PARSE_TIME_EXCEEDED` | The parse of the file took longer than its time budget (section 3.2) and was cancelled. |
| `REQUEST_DEADLINE_EXCEEDED` | The request deadline was reached (section 3.2) before the file was analyzed, while it was being analyzed, or while the facts of the request were being resolved (then the message says the facts of the file may be incomplete). |
| `PARSE_ABORTED` | The parser aborted (wasm memory exhausted) while parsing this file, or the file was not parsed because an earlier file aborted. |
| `FILE_SKIPPED` | The file was listed in `skipPaths` and was not parsed. |
| `ADAPTER_INTERNAL` | A walk hit the depth cap, or an unexpected failure was isolated to this file. |
| `RESPONSE_TRUNCATED` | The node or byte budget cut the response. `relativePath` is `""` and `line` is `0`. |

Diagnostic shape: `{ "relativePath": string, "code": string, "message": string, "line": number }`, with `line` 1-based and `0` when unknown. Messages are plain English.

### 5.2 Error responses — `status: "error"`

```json
{ "id": null, "protocolVersion": "1", "status": "error", "error": { "code": "INVALID_ARGUMENT", "message": "..." } }
```

| Code | When |
|---|---|
| `INVALID_ARGUMENT` | Schema violation, unknown field, bad path (absolute, drive letter, `\`, `..`, duplicate), wrong or unregistered `language`, unknown `type` or `protocolVersion`, `maxNodes` or `deadlineMs` out of range, malformed or too deeply nested JSON, invalid UTF-8, a lone surrogate, a `skipPaths` entry that is not a request path. |
| `LIMIT_EXCEEDED` | More than 5,000 files, a file over 2,000,000 bytes, a request line or response line over its limit. |
| `GRAMMAR_INTEGRITY_FAILED` | The SHA-256 of a grammar file or of the runtime wasm differs from the lock embedded in the worker at build time. It is reported before any parse and before the grammar is loaded. The language is then unavailable. |
| `ADAPTER_INTERNAL` | Any other failure of a request. The message is fixed and names no install path. |

A request-level error rejects the whole request; the loop continues with the next line. `id` is echoed when the line could be parsed, otherwise `null`.

## 6. Abort and retry contract

A tree-sitter parse that exhausts the wasm memory ends in a catchable `RuntimeError` whose message starts with `Aborted`. That error poisons the module: the next parse fails, and initializing the runtime again in the same process fails too. Recovery therefore needs a fresh process.

1. At the first abort the worker stops parsing. It still completes the pure-JavaScript resolution phase for the files that were already parsed.
2. It marks the aborting file and every file that was not parsed afterwards with `PARSE_ABORTED`, keeps their `File` nodes, sets the status to `partial` and returns `abortedPath` (the aborting file).
3. The host re-sends the whole request to a fresh process with `skipPaths` containing `abortedPath`. That file then gets only its `File` node and a `FILE_SKIPPED` diagnostic. The host repeats this at most 3 times.
4. Cross-file facts stay complete for every other file. The result is deterministic because the same file aborts for the same input and the same limits.

With the 2,000,000-byte file cap and the 256 MiB wasm limit the measured data say this path is a defense, not a normal event.

## 7. Integrity and assets

- `native/tree-sitter-worker/grammars.lock.json` pins, for the runtime and for each grammar, the version, the source URL, the SHA-256, the byte size and the licence. The three grammars are vendored under `native/tree-sitter-worker/grammars/`.
- At build time the lock is embedded in the worker bundle. At run time the worker hashes each grammar file (and the runtime wasm) and compares it with the embedded lock before loading it.
- Missing or unreadable asset files are an integrity failure too: the worker answers `GRAMMAR_INTEGRITY_FAILED`, and its message names the file, never an install path.
- Grammar and runtime files are loaded from bytes only (`Parser.init({ wasmBinary })` and `Language.load(Uint8Array)`). Nothing is loaded from a URL or from a path chosen by the analyzed workspace, and the worker makes no network call.
- The runtime accepts grammars whose language ABI is in the window 13 to 15. The vendored grammars are ABI 14 (Java, Kotlin) and 15 (PHP).
- Grammar files are untrusted downloaded data until their hash matches the lock: they are executed only by the WebAssembly engine.

## 8. Versioning

- `protocolVersion` is `"1"` in every request and response.
- A breaking change (a renamed or re-purposed field) needs a new protocol version; adding an optional field does not.
- `worker.analyzerVersion` is kept equal to the adapter version (`TREE_SITTER_ADAPTER_VERSION`).

## 9. Java (`--language java`)

Grammar `tree-sitter-java`. The analyzer id is `java-worker`, `routeDetection` is `java-spring-and-jaxrs-annotation-routes`, and the qualified-name separator is `.`. One walk over each syntax tree collects every fact; comments, string literals (text blocks included) and `module-info` declarations are never entered, so code-like text in them produces nothing.

**Declarations.** `class`, `enum` and `record` declarations are `Class` nodes; `interface` and `@interface` declarations are `Interface` nodes; methods and constructors are `Method` nodes (a constructor is named `Type.Type`). Types nest: `pkg.Outer.Inner`. Fields, enum constants, initializer blocks, annotation elements and the members of anonymous classes and enum constant bodies produce no node. A file without a `package` declaration uses the empty package. Overloads share one node; their cyclomatic values are added (`sum - 1` per extra overload) and capped at 100000. At most 256 overloads of one name in one type are analyzed; the rest are skipped and one warning per name (first 20 names) says so. A file with syntax errors keeps the facts of its intact parts and adds one warning.

**CONTAINS.** `File -> top-level type`, `type -> nested type`, `type -> member`; all `verified`.

**CALLS.** Call sites are `method_invocation`, `new T(...)`, and `this(...)` / `super(...)`. A method reference (`a::b`) is not a call; the body of a lambda or an anonymous class belongs to the enclosing method. A call outside a method or constructor body (field initializer, initializer block, enum constant argument) has no caller and produces no edge. Resolution ladder, stopping at the first step that finds candidates, with arity (and varargs) as the only overload filter: unqualified name in the enclosing type and its supertypes in the request, then the outer types, then single static imports, then static wildcard imports (a static import of a name outside the request gives a `heuristic` edge to an `UnknownExternal`); `this.m()` and `super.m()` use the enclosing type and its supertype; `Type.m()` uses the named type (found by the imports and the package of the file; a type outside the request that the file imports gives a `heuristic` external target, a type that is neither declared nor imported is `unresolved`); `x.m()` uses the declared class type of the parameter, local variable or field `x` when it is explicit (`typed` receiver, `heuristic`). `var`, a call result, an array element, a cast or any other expression gives an unknown receiver and an `unresolved` edge to an `UnknownExternal` named after the written callee (for example `repo.save`). A name declared twice with different types in one body is untyped. Inside an anonymous class body or an enum constant body the names and `this` are first those of the anonymous object and its supertypes, which the request may not declare: `this.m()` and `super.m()` are `unresolved`, and an unqualified call is only `heuristic` (with a reason) whatever it reaches: a member of the enclosing named type, a single static import or a static wildcard import (the anonymous object inherits members that shadow them). A call on a named type or on a typed receiver is not affected. A lambda body does not rebind names in Java. Constructors are not inherited: `new T(...)` and `this(...)` / `super(...)` resolve to the constructors of the type itself by argument count; a type that declares no constructor gets a `verified` edge to the type node (its implicit constructor), and a type that declares constructors none of which accepts the argument count gets a `heuristic` edge to the type node with a reason. Overloads share one node, so they count as one candidate. A member found through a supertype, and every later rung of the ladder, is capped at `heuristic` where a supertype outside the request may declare the name nearer (see "Open supertype chains" in section 3).

**IMPORTS.** Single-type, wildcard and static imports; `File -> File` (`verified`) when the request declares the type (a static import points to the file of the declaring type), `File -> UnknownExternal` (`heuristic`) otherwise, and `unresolved` with a warning when the package of the import is in the request but the type is not. A wildcard import links only the files whose type names the importing file refers to.

**INHERITS / IMPLEMENTS.** `extends` of a class and `extends` of an interface are `INHERITS`; `implements` (class, enum, record) is `IMPLEMENTS`; generic arguments are removed (`Comparable<Order>` is `Comparable`); `permits` is ignored. At most 300 supertypes per clause. A supertype outside the request is a `heuristic` edge to an `UnknownExternal`.

**Test and TESTS.** A method with a test annotation becomes a `Test` node (it replaces the `Method` node of the same name) with `attributes.framework`: `junit5` (`org.junit.jupiter.api.Test`, `RepeatedTest`, `TestFactory`, `TestTemplate`, `org.junit.jupiter.params.ParameterizedTest`), `junit4` (`org.junit.Test`) or `testng` (`org.testng.annotations.Test`). `verified` needs import evidence (a single-type import, a wildcard import of the owning package, or a qualified annotation name); a simple name without evidence is `heuristic` and defaults to `junit5`; an explicit import of the same simple name from another package means the annotation is not a test annotation. `@Disabled` does not change anything. `TESTS` edges are derived from the calls in a test body to in-request code that is not a test; externals and other tests are never targets.

**Routes.** Spring (`@RestController`, `@Controller` or a class-level `@RequestMapping` makes a type a controller; `@GetMapping`, `@PostMapping`, `@PutMapping`, `@DeleteMapping`, `@PatchMapping`, `@RequestMapping(method = ...)`; `value` and `path` are aliases; arrays of paths; a `@RequestMapping` without `method` is `ANY`) and JAX-RS (a class-level `@Path`, the verb annotations `@GET`, `@POST`, `@PUT`, `@DELETE`, `@PATCH`, `@HEAD`, `@OPTIONS`, an optional method-level `@Path`). The route is `Endpoint` `"{VERB} {path}"` with `ROUTES_TO` to the handler method; the class prefix and the method path are joined with one `/`. A route is `verified` when the annotations are proven by imports from `org.springframework`, `javax.ws.rs` or `jakarta.ws.rs`, and `heuristic` when only simple names are known. Only literal paths are read: a path that is a constant or an expression gives a warning and no `Endpoint`. At most 64 routes per method. The mapping from annotation data to routes is language-neutral (`java/spring-routes.ts`) and is shared with Kotlin.

**Complexity.** `1 +` the number of `if`, `?:`, `for`, enhanced `for`, `while`, `do`, `case` labels except `default` (an arrow rule with several constants counts once), a switch guard (`when`), `catch` (a multi-catch counts once), `&&` and `||`. `else`, `finally`, `try`, `break` and lambdas do not count; lambdas and anonymous-class bodies count for the enclosing method. Members without a body (abstract, interface, native) carry no `cyclomatic` key.

**`unsupportedConstructs`** (exact text, in this order): `reflection-and-dynamic-dispatch`, `annotation-processors-and-generated-sources (Lombok, MapStruct, Dagger)`, `overload-resolution-beyond-argument-count`, `local-variable-type-inference (var, lambda parameter types, generic return types)`, `calls-outside-method-and-constructor-bodies (field initializers, initializer blocks, enum constant arguments)`, `junit3-naming-convention-tests (extends TestCase)`, `route-paths-built-from-constants-or-expressions`, `spring-functional-endpoints (RouterFunction)`, `composed-route-annotations (meta-annotations)`, `jaxrs-sub-resource-locators`.

## 10. Kotlin (`--language kotlin`)

Grammar `tree-sitter-kotlin` 1.1.0. The analyzer id is `kotlin-worker`, `routeDetection` is `kotlin-spring-annotation-and-ktor-dsl-routes`, and the qualified-name separator is `.`. The host starts this process with the V8 flags `--liftoff-only` (the Kotlin grammar compiles to a very large parser; the flag keeps the memory of the child bounded) and `--max-semi-space-size=4`; the golden test asserts that the child stays below 300 MiB on a generated 1 MB file (measured about 272 MiB; the parse alone peaks at about 116 MiB). One walk over each syntax tree collects every fact; comments and string contents are never entered, so code-like text in them produces nothing, while an interpolation inside a string (`"${call()}"`) is code and is walked.

**Declarations.** `class`, `data class`, `sealed class`, `enum class`, `annotation class`, `object` and `companion object` are `Class` nodes (a companion without a name is `Outer.Companion`); `interface` and `fun interface` are `Interface` nodes. A top-level function is a `Function` node; a member function and an extension function are `Method` nodes (an extension is `pkg.Receiver.name` and is contained by the file, not by the receiver type). Types nest: `pkg.Outer.Inner`. A class gets one constructor `Method` named `Type.Type` when it has a primary constructor, or property initializers and no secondary constructor; secondary constructors merge into the same node as overloads do (their cyclomatic values are added and capped at 100000). Quoted names (`` `adds two numbers` ``) lose their backticks. `typealias`, properties, enum entries, anonymous objects (`object : T { }`), local functions and lambdas produce no node. `expect` and `actual` declarations are read like any other declaration; they are not matched with each other (see `unsupportedConstructs`). A file without a `package` header uses the empty package. A file with syntax errors keeps the facts of its intact parts and adds one warning; the grammar can produce an error subtree for a one-line class body that is followed by another declaration on the same line.

**CONTAINS.** `File -> top-level declaration`, `type -> nested type`, `type -> member`; all `verified`.

**CALLS.** Call sites are `call_expression`s (a trailing lambda counts as one argument), constructor calls `Type(...)`, and `this(...)` / `super(...)` of a secondary constructor. A callable reference (`::f`, `T::f`) is not a call; the body of a lambda and of a local function belongs to the enclosing function. Calls in property accessors and object initializers have no caller and produce no edge; a call in a property initializer or `init` block of a class belongs to its constructor. Resolution uses the shared ladder with arity (and defaults, also those of primary-constructor parameters, and `vararg`) as the only overload filter: an unqualified name in the enclosing type and its supertypes in the request, then the companion object of that type and its supertypes (a call without a receiver reaches the companion; `this.f()` does not), then the same two steps for each outer type, then imports, the package of the file and wildcard imports; `this.f()` and `super.f()` use the enclosing type and its supertype; `Type.f()` uses the named type, and a companion declared in the same file is reached through the type name; `x.f()` uses the declared class type of the parameter, property or local `x` (a local initialized with `Type(...)` has that type), as `heuristic`. An upper-case call that names a function of the same file and no type of the file is a call, not a constructor. Constructors are not inherited: `Type(...)` and `this(...)` / `super(...)` resolve to the constructors of the type itself by argument count; a class without a constructor symbol gets a `verified` edge to the class node (its implicit constructor), and a class whose constructors none accepts the argument count gets a `heuristic` edge to the class node with a reason. Inside an object expression (`object : T { }`) `this.f()` and `super.f()` are `unresolved`, and an unqualified call is only `heuristic` whatever it reaches (the same rule as for a lambda below). Inside any lambda an unqualified call is at most `heuristic` whatever it reaches (a member of the enclosing type, an explicitly imported function, a function of the same package, of a wildcard import or of a static wildcard import), and so is a `this.f()` that matches a member of the enclosing type, with the reason that a lambda receiver (`with`, `apply`, `buildString`, a DSL) may bind the name; the syntax cannot tell a lambda with a receiver from one without. A call with an explicit receiver (`Type.f()` on a named type, `x.f()` on a typed receiver) is not affected and keeps its own level. A call result, an untyped variable or any other expression gives an `unresolved` edge to an `UnknownExternal` named after the written callee (`repo.save`, `...map`). A call on a literal produces no call site. A name declared twice with different types in one scope is untyped. The type of an expression is never inferred. A member found through a supertype, and every later rung of the ladder, is capped at `heuristic` where a supertype outside the request may declare the name nearer (see "Open supertype chains" in section 3).

**IMPORTS.** `import a.b.C`, `import a.b.C as D` and `import a.b.*`; resolution and edges as for Java (`File -> File` `verified` when the request declares the name, `File -> UnknownExternal` `heuristic` otherwise, `unresolved` with a warning when the package is in the request but the name is not; a wildcard import links only the files whose declarations the importing file refers to). A top-level function or an object member is imported with the same syntax and found by name; so is an extension function, which is named by its receiver but imported by its plain name, and a top-level property, constant or type alias (no node of their own) that a file of the package declares: the import then links to the file that declares it.

**INHERITS / IMPLEMENTS.** A supertype written with a constructor call (`: Base(args)`) is `INHERITS`; a bare supertype of a class or object is decided by its target (an interface of the request is `IMPLEMENTS`, anything else `INHERITS`, `heuristic` when the target is outside the request); every supertype of an interface is `INHERITS`; `: Foo by expr` is a `heuristic` `IMPLEMENTS`. Generic arguments are removed. At most 256 supertypes per declaration.

**Test and TESTS.** A member function with a test annotation becomes a `Test` node (it replaces the `Method` node of the same name) with `attributes.framework`: `junit5` (`org.junit.jupiter.api.Test`, `RepeatedTest`, `TestFactory`, `TestTemplate`, `org.junit.jupiter.params.ParameterizedTest`), `junit4` (`org.junit.Test`), `testng` (`org.testng.annotations.Test`) or `kotlin-test` (`kotlin.test.Test`); import aliases (`import kotlin.test.Test as KTest`) are followed. `verified` needs import evidence or a qualified annotation name; a simple name without evidence is `heuristic` and defaults to `junit5`. Kotest specs (`StringSpec`, `FunSpec`, `ShouldSpec`, `DescribeSpec`, `BehaviorSpec`, `FreeSpec`, `WordSpec`, `FeatureSpec`, `ExpectSpec`, `AnnotationSpec`) declare tests as builders inside the constructor lambda (`class S : FunSpec({ ... })`) or an `init` block: `"name" { }`, `test`, `it`, `should`, `then`, `scenario`, `expect` (and their `x` variants) are tests; `describe`, `context`, `given`, `when`, `and`, `feature` and the infix `"name" - { }` (FreeSpec) open a suite; BehaviorSpec's capitalised forms (`Given`, `When`, `Then`, `And`, `Context`, with their `x` variants) count like the lowercase ones; a test is a `Test` node named `Suite > name` (the suite path joined with ` > `), `attributes.framework` is `kotest`, and it only counts when its class reaches a spec supertype of the request or a supertype named like one (`verified` needs the import of `io.kotest.core.spec.style`). The calls and decisions inside a builder lambda belong to its test. A builder-shaped call in a class that is not a spec is a plain call: in an `init` block or a constructor lambda, builders are only read when the class may be a spec. A top-level class may not be one when every supertype is a top-level class of the same file that leads to no spec style; its builders then stay ordinary calls, whichever of the classes is declared first in the file, because the supertypes of the top-level types are read before the walk. A class that may be a spec (a candidate) has its builders read as tests first; the request-wide hierarchy settles it later, and if the class turns out not to be a spec they are dropped, and they are not call edges either. A class is a candidate when a supertype is named like a spec style, or is not a top-level class of this file: a type of another file or a library, a name that two top-level types of the file share, a name qualified by another package (a name qualified by this file's package is read as the top-level type), a name that only a nested type or a type declared inside a function has (such a type is not visible at the class and never stands in for a top-level type), or a graph that reaches more than 512 types of the file (the class itself counted). A class that is not at the top level (nested in a type or declared inside a function) with any supertype is a candidate too, because the names visible inside a type are not modelled. `TESTS` edges are derived from the calls in a test body to in-request code that is not a test.

**Routes.** Spring annotations on Kotlin controllers use the same implementation as Java (`java/spring-routes.ts`): the same controller markers, mapping annotations, `value` / `path` arguments, arrays, joined prefixes, `verified` and `heuristic` rules, and literal-path-only reading (a constant or an expression gives a warning and no `Endpoint`). Ktor routes are `routing { get("/p") { } }` with nested `route("/prefix") { }` and the verbs `get`, `post`, `put`, `delete`, `patch`, `head`, `options`, also inside extension functions of `Route` or `Routing`; the paths are joined. Each is an `Endpoint` `"{VERB} {path}"` without a `ROUTES_TO` edge (the handler is an inline lambda) and with one warning, so the contract layer reads it as an unproven registration and caps it at `heuristic`. The route is `verified` when an import from `io.ktor.server.routing` proves the DSL, `heuristic` otherwise. Only literal paths are read.

**Complexity.** `1 +` the number of `if` (an `else if` is a nested `if`), `when` entries that have a condition (`else` has none; an entry with several conditions counts once), `for`, `while`, `do..while`, `catch`, `&&` and `||`. `else`, `finally`, `try`, the Elvis operator, `?.` and `!!` do not count; lambdas count for the enclosing function, except the lambda of a Kotest test, which counts for that test. Members without a body (abstract, interface, `expect`) carry no `cyclomatic` key.

**Bounds.** Child lists are inspected up to 512 children per node and every walk goes through the shared depth cap and work budget; names built from source text are bounded.

**`unsupportedConstructs`** (exact text, in this order): `kotlin-type-inference`, `extension-receiver-resolution`, `expect-actual-declarations`, `inline-anonymous-route-handlers`, `annotation-processors-and-generated-sources`, `reflection-and-dynamic-dispatch`, `calls-in-property-accessors-and-object-initializers`, `companion-member-calls-across-files`.

## 11. PHP (`--language php`)

Grammar `tree-sitter-php` (the `php` variant, with HTML text). The analyzer id is `php-worker`, `routeDetection` is `php-laravel-route-facade-and-symfony-route-attribute-pattern`, the qualified-name separator is `\` and a call to an unknown function inside a namespace falls back to the global namespace. One walk over each syntax tree collects every fact. Text outside `<?php ... ?>` (HTML, also after `?>`) is never entered; `<?php`, the short tag `<?` and `<?=` open code. Comments, string literals, heredoc text and nowdoc text are never searched for code, so `Route::get(...)` or a class declaration written in them produces nothing; a call inside an interpolation (`"{$o->render()}"`) is code and is walked.

**Declarations.** `class` and `enum` (pure and backed) are `Class` nodes; `interface` and `trait` are `Interface` nodes; methods are `Method` nodes; a function is a `Function` node, also when it is nested in another body or declared conditionally. Names are `Ns\Type`, members `Ns\Type.method`. Both namespace forms are read (`namespace A;` for the rest of the file, `namespace A { }`, and the global block `namespace { }`); the first named namespace is the namespace of the file, and a symbol in another namespace carries its own. A file without a `namespace` statement uses the global namespace. Properties, constants and enum cases produce no node. Anonymous classes (`new class { }`) and closures have no node: their calls and decision points belong to the enclosing function or method, and `$this`, `self` and `static` inside an anonymous class are not taken for the enclosing class. A constructor is `__construct`; `arity` counts all parameters, `minArity` those without a default, a variadic parameter sets `variadic`. A method without a body (abstract, interface) carries no `cyclomatic` key.

**CONTAINS.** `File -> top-level type or function`, `type -> member`; all `verified`.

**IMPORTS.** `use A\B;`, `use A\B as C;`, group `use A\{B, C\D as E};`, `use function A\f;` and `use const A\X;` give one entry per name (`use const` entries are kept for parity; a constant is no graph node, so such an entry is `heuristic` to an `UnknownExternal`, or `unresolved` with a warning when its namespace is in the request). `File -> File` (`verified`) when the request declares the name, `File -> UnknownExternal` (`heuristic`) otherwise. `require`, `require_once`, `include` and `include_once` are `file` imports. The path is known when it is a string literal without interpolation, optionally joined with `.` to `__DIR__`, `__FILE__` or `dirname(...)` of those: `require 'lib/a.php'` is read relative to the workspace root, `__DIR__ . '/../lib/b.php'` relative to the directory of the including file, and the result is normalized. A path that is absolute, leaves the workspace, or is any other expression (`$path`, `"{$x}.php"`, a function call) gives no edge and one warning per statement; `vendor/autoload.php` and other paths outside the request are `heuristic` edges to an `UnknownExternal`.

**INHERITS / IMPLEMENTS.** `extends` of a class is `INHERITS`; `implements` (class, enum), `extends` of an interface and `use Trait;` inside a class are `IMPLEMENTS` (a trait is an interface of the graph; the rules of `insteadof` and `as` are not read). `namespace\Foo` names are made absolute. A supertype outside the request is a `heuristic` edge to an `UnknownExternal`. At most 256 supertypes per owner.

**CALLS.** Call sites are `f(...)`, `$o->m(...)`, `$o?->m(...)`, `A::m(...)`, `self::`, `static::`, `parent::m(...)` and `new T(...)`, and only inside a function or method body (a call in file-level code, in a class constant or in a property default has no caller and produces no edge). The first-class callable syntax `f(...)`, `$o->m(...)` and `A::m(...)` creates a closure and is not a call; `isset`, `empty`, `unset`, `list`, `exit` and `die` are not calls; a callee that is computed (`$f()`, `$o->$m()`, `new $class`, `$class::m()` with a variable class) is skipped or `unresolved`. Receivers: `$this`, `self::` and `static::` use the enclosing type and its supertypes and traits in the request; `parent::` uses the parent chain only (it skips the calling class and its traits); `Name::m()` uses the named type (found by the `use` statements and the namespace of the file); `$x->m()` uses the declared class type of a parameter (also `?T`, and `self`) as a `typed` receiver (`heuristic`), and `$this->prop->m()` uses the declared type of the property (also a promoted constructor parameter). Any other receiver (an untyped variable, a call result) gives an `unresolved` edge to an `UnknownExternal` named after the written callee (`$o->render`). A call without a receiver (`f()`) is a function call, never a method call, because a method needs `$this->`, `self::` or `static::`: it is looked up in the namespace of the caller and then in the global namespace (a match there is `heuristic` when the request is incomplete: the function of the namespace may be in a file that was not sent), so `trim($v)` inside a method named `trim` is not a call of that method. A constructor is inherited, so `new T(...)` reaches the `__construct` of the first type in the request that has one in the lookup order of members (each class of the parent chain, then the traits it uses; the first declaring type wins; a type and its supertypes without any gives a `verified` edge to the type node), and `parent::__construct(...)` reaches the `__construct` of the nearest supertype in the request (`unresolved` when the parent is outside the request). A function called with a qualified name (`\A\f()`, `A\f()`) is `unresolved`. The type of a local variable is never inferred. A function that makes the same call more than 64 times keeps the first 64 call sites and adds one warning. A member found through a supertype, and every later rung of the ladder, is capped at `heuristic` where a supertype outside the request may declare the name nearer (see "Open supertype chains" in section 3).

**Test and TESTS.** In a concrete class that has a parent class, a public, non-static method with a body is a PHPUnit test when its name starts with `test` (`verified`), when it has `#[PHPUnit\Framework\Attributes\Test]` (`verified` with the import or the full name, `heuristic` with the simple name only), or when its doc comment contains `@test` (`heuristic`). It becomes a `Test` node (it replaces the `Method` node of the same name) with `attributes.framework` `phpunit`, and counts only when its class reaches `PHPUnit\Framework\TestCase`, `Illuminate\Foundation\Testing\TestCase`, `Orchestra\Testbench\TestCase`, `Symfony\Bundle\FrameworkBundle\Test\KernelTestCase` or `Symfony\Bundle\FrameworkBundle\Test\WebTestCase`, directly or through classes of the request (at most 16 hops). `setUp`, `tearDown` and other helpers are never tests, and neither is a method that the class names as a data provider (`#[DataProvider('name')]`, `@dataProvider name`) unless it carries an explicit `#[Test]` or `@test`. `TESTS` edges are derived from the calls in a test body to in-request code that is not a test; a `heuristic` test gives `heuristic` edges. Pest tests are not read (see `unsupportedConstructs`).

**Routes.** Laravel: `Route::get`, `post`, `put`, `patch`, `delete`, `options` and `any` (`ANY`), also chained after other `Route::` calls (`Route::middleware('auth')->get(...)`), with the handler forms `[X::class, 'm']`, `X::class` (invokable, `__invoke`), `'Fully\Qualified\X@m'`, and `'m'` inside `Route::controller(X::class)->group(...)`. A closure or arrow function is an `Endpoint` without `ROUTES_TO` and one warning (the handler is inline). `Route::prefix('p')->group(...)`, `Route::group(['prefix' => 'p'], ...)` and `->prefix('p')` in front of a verb add a path prefix; nested groups add up (a superset of one level). The `Route` class is `verified` when a `use` statement or the full name proves `Illuminate\Support\Facades\Route`, `heuristic` when only the simple name `Route` (or the global alias `\Route`) is written, and ignored when `Route` stands for another class. A path or prefix that is not a string literal, or a handler of another form, gives one warning (`line N: ...`) and no `Endpoint`. Chains are followed at most 32 links, and a file adds at most 100 warnings. Symfony: the attribute `#[Route]` (`Symfony\Component\Routing\Attribute\Route` or `...\Annotation\Route`) on a method, with the `#[Route]` path of the class as prefix (joined without adding a slash); `path:` or the first argument is the path, `methods: ['GET', 'POST']` gives one route per verb, the single string form `methods: 'POST'` gives that verb (upper-cased), and no `methods` (or a value that is not made of string literals) gives `ANY`; `verified` with the import, `heuristic` with the simple name. The `Endpoint` has a `ROUTES_TO` edge to the annotated method.

**Complexity.** `1 +` the number of `if`, `elseif` (an `else if` is an `if` in an `else`), `?:` and `? :`, `for`, `foreach`, `while`, `do`, `case` (not `default`), `match` arms (not `default`), `catch`, and `&&`, `||`, `and`, `or`. `else`, `finally`, `??`, `?->` and `xor` do not count; closures, arrow functions and anonymous-class bodies count for the enclosing function or method. The value is capped at 100000.

**Bounds.** Every walk goes through the shared depth cap and work budget; arguments, attributes, group arrays and doc comments are read with fixed limits (32 attributes, 16 arguments per attribute, 16 array elements, 100000 characters of a doc comment); names built from source text are bounded.

**`unsupportedConstructs`** (exact text, in this order): `reflection-and-dynamic-dispatch`, `magic-call-and-callstatic`, `variable-function-and-method-names`, `compact-extract-and-variable-variables`, `dynamic-include-paths`, `dependency-injection-container-wiring`, `laravel-facades-other-than-route`, `route-files-built-by-loops`, `route-groups-loaded-from-other-files`, `laravel-route-match-view-redirect-and-fallback`, `route-resource-and-api-resource`, `pest-tests`, `qualified-function-calls`, `calls-outside-function-and-method-bodies`, `local-variable-type-inference`.
