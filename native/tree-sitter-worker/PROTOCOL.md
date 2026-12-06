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
| V8 flags | Per language. Kotlin starts with `--liftoff-only` (the grammar's generated lexer otherwise makes V8 compile for a long time and use about 580 MiB; with the flag the peak is about 116 MiB). Java and PHP start without extra V8 flags. The flag has to be on the command line: setting it from inside the process does not help. |
| Heap | `--max-old-space-size=1024`. A crash from heap exhaustion is reported as an unavailable worker. |
| Permission model | `--permission` with read access to the worker directory only. Writing files, spawning processes, worker threads and native addons are denied (`ERR_ACCESS_DENIED`) while parsing keeps working. The permission model is a seat belt, not a sandbox: it does not cover the network on Node 24. The worker imports no network module. |
| Environment | Allowlisted by the host (no secrets; `PATH` only as needed to start the runtime). |
| Working directory | The worker directory. |
| Assets directory | `<worker directory>/tree-sitter/`, a fixed name next to the worker bundle. It holds the runtime wasm (`web-tree-sitter.wasm`) and the grammar files (`tree-sitter-java.wasm`, `tree-sitter-kotlin.wasm`, `tree-sitter-php.wasm`). The worker finds it from the location of its own bundle (`import.meta.url`), never from an argument, an environment variable or the analyzed workspace, so the permission grant above (read access to the worker directory) covers it in a development tree and in an installed package alike. The build (`scripts/build-tree-sitter-worker.mjs`) copies the verified files there. |
| Spawn | `shell: false`; arguments are passed as an array. |

The worker reads no environment variable and no flag for its limits; the constants in section 3 are fixed. A test-only entry point may pass a smaller wasm memory limit to the same code path.

## 2. Framing and lifecycle

```
stdout <- {"id":...,"protocolVersion":"1","status":"ready",...}\n   (one line per request)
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
  "maxNodes": 250000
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
| `maxNodes` | integer | Optional. The node budget of the response, `1..250000`; anything else is `INVALID_ARGUMENT`. Defaults to `MAX_RESPONSE_NODES`. |

An unknown field on the request or on a `files[]` entry is `INVALID_ARGUMENT` (strict schema).

### 3.1 Limits

All limits are fixed in protocol v1. Except for the last two rows they are deterministic: the same input produces the same output.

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
| Parse tick budget | `10,000 + bytes / 16` progress callbacks per file | A tick is one call of the parser's progress callback. The callback returns `true` past the budget, which cancels the parse. The file keeps its `File` node and gets `PARSE_BUDGET_EXCEEDED`. Typical source needs about one tick per 184 bytes, so the budget is about 11 times the typical ratio. The number of ticks does not depend on the wall clock. The value may be tightened by future measurements, never loosened without a test. |
| Wasm linear memory | initial 512 pages (32 MiB), maximum 4,096 pages (256 MiB) | A memory abort is handled as described in section 6. |
| Request time | `max(30 s, 20 s + totalSourceBytes / 256 KiB per second)` | Enforced by the host, which kills the process when the time is spent. This is infrastructure protection and is not part of the deterministic output. The result is an unavailable worker with an explicit warning. |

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
- **Determinism:** the same `files` produce the same response line byte for byte, independent of the order of `files`. Nodes, edges and evidence are sorted by canonical keys. No wall-clock value reaches the output.

## 5. Diagnostics and error responses

### 5.1 Per-file diagnostics

A file-level problem is never an error response. The file keeps its `File` node, the rest of the request is analyzed, and the status is `partial`.

| Code | Meaning |
|---|---|
| `PARSE_BUDGET_EXCEEDED` | The parse tick budget was spent and the parse was cancelled. |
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
| `INVALID_ARGUMENT` | Schema violation, unknown field, bad path (absolute, drive letter, `\`, `..`, duplicate), wrong or unregistered `language`, unknown `type` or `protocolVersion`, `maxNodes` out of range, malformed or too deeply nested JSON, invalid UTF-8, a lone surrogate, a `skipPaths` entry that is not a request path. |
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
