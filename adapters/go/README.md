# @causoryn/adapter-go

Go language adapter managing the `native/go-worker` (`go/parser` + `go/ast`) sidecar over NDJSON IPC with toolchain isolation, `go.mod` package keying, L3 HTTP route extraction, and L0/L1 fallback.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter (Sidecar)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-go`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/sidecar-ipc`, and Node.js process/path built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run adapters/go/test`

### Key Modules

- `src/analyzer.ts`, `src/node-span.ts`, `src/types.ts` — `analyzeGoWorkspace`, ID-less `createSnapshot` input mapping, capability honesty (`symbolResolution: false`, `importEdges: true`; the catalog-checked mapping passes `Test`, `TESTS`, `IMPORTS` and `INHERITS` through unchanged), and L0/L1 fallback.
- `src/worker-process.ts` — `runGoWorkerAnalyze` managing `go run ./cmd/worker` or prebuilt binary mode (`CAUSORYN_GO_WORKER_BIN`), Go env isolation, and Win32 process-tree termination.

---

## Process Lifecycle & Spawn Modes

The adapter spawns a fresh `native/go-worker` process per analysis request (never a long-lived daemon) and speaks line-delimited stdin/stdout JSON (`native/go-worker/PROTOCOL.md`). Canonical IDs, deduplication, and dangling-edge checks stay centralized in `@causoryn/domain` (`createSnapshot`).

- **Default (`go run ./cmd/worker`):** Runs the configured Go binary (`goBinaryPath`, default `"go"`, resolved outside analyzed roots) with fixed arguments `["run", "./cmd/worker"]` and fixed `cwd` = `native/go-worker`. Because a cold `GOCACHE` build can exceed 30s, `requestTimeoutMs` defaults to `120,000` ms.
- **Prebuilt binary mode:** Passing `goWorkerBinaryPath` or setting `CAUSORYN_GO_WORKER_BIN` spawns `[binaryPath, []]` directly without invoking `go run`. For local tests, a binary can be built via `go build -o native/go-worker/bin/go-worker-test.exe ./cmd/worker` (`bin/` is gitignored).
- **Command security:** Executables come strictly from static config; source contents travel only over stdin JSON and `shell: false` is always enforced.

## Environment Allowlist & Toolchain Isolation

Worker processes never inherit the full parent environment. Only Go toolchain variables are forwarded: `PATH`, `SystemRoot`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `GOPATH`, `GOROOT`, `GOCACHE`, and `GOMODCACHE`.

Forced overrides keep execution offline and read-only: `GOTOOLCHAIN=local`, `GOWORK=off`, `GOPROXY=off`, `GOENV=off`, `GOFLAGS=-mod=readonly`, and `CGO_ENABLED=0`. On Windows, `NoDefaultCurrentDirectoryInExePath=1` is set and `go run` timeouts invoke `taskkill /T /F` before direct kill to terminate grandchild worker processes.

## Graceful Fallback

If the worker fails to start, crashes, times out, exceeds the 64 MiB response/stderr budget, or returns a malformed response:

- Returns `workerAvailable: false`, `state: "partial"`, and `coverageRatio: 0`.
- Preserves L0/L1 `File` nodes (with `sourceHash`) with zero fabricated symbols or edges.
- Emits explicit `warnings` (including protocol `status: "error"` codes such as `LIMIT_EXCEEDED`) and logs to `stderr` with the `[go-adapter]` prefix.
- Invalid file inputs (absolute paths, `..`, duplicates) are rejected with `DomainError`.

## Capability Honesty

`symbolResolution` is `false` — semantic `go/types` resolution is not used. Full resolution table is in `native/go-worker/PROTOCOL.md`:

| Call Pattern | Resolution |
|---|---|
| Bare-identifier call to a top-level function in the same package | `verified` (`go/ast`) |
| `pkg.Func` where `pkg` is in the analysis set and `Func` is defined | `heuristic` |
| External package call (import-based, including chained calls) | `heuristic` -> `UnknownExternal` |
| Unique method name (`x.M()`, `x.field.M()`) | `heuristic` |
| Ambiguous method name or unresolved selector | `unresolved` -> `UnknownExternal` |

**Graph facts (WP3-Go):** `capabilities.importEdges` is `true`. The worker also emits `Test` nodes and `TESTS` edges for `go test` unit tests and fuzz targets (`TestXxx(*testing.T)` / `FuzzXxx(*testing.F)` in `_test.go` files; the `TESTS` edge keeps the resolution of the call), file-level `IMPORTS` edges (`verified` only for exact `go.mod` module-path matches to analyzed package directories; standard-library, third-party and go.mod-less matches are `heuristic`) and `INHERITS` edges for struct/interface embedding. No `IMPLEMENTS` (interface satisfaction needs `go/types`). Rules and limits: `native/go-worker/PROTOCOL.md`, "Graph facts".

**Cyclomatic complexity (WP9c):** every `Function`, `Method` and `Test` node with a body carries `attributes.cyclomatic` (integer `1 + decision points`, capped at 100000; no key for a body-less declaration). Function literals are not nodes, so their decision points count toward the enclosing declaration. The adapter passes the attribute through unchanged; the analyzer version (and so the fingerprint segment `go-worker@<version>`) is `0.2.0`. Rules: `native/go-worker/PROTOCOL.md`, "Cyclomatic complexity".

**L3 routes:** `http.HandleFunc`/`Handle` (`*` method) and gin/echo/chi HTTP verb registrations (`GET`/`POST`/..., case-insensitive) emit `Endpoint` nodes and `ROUTES_TO` edges (named handlers `verified`, selector handlers per the table above, func-literal handlers preserve `Endpoint` with a warning and no edge).

## Usage & Verification

```ts
import { analyzeGoWorkspace } from "@causoryn/adapter-go";
import { createSnapshot } from "@causoryn/domain";

const result = await analyzeGoWorkspace({
  workspaceId: "ws-1",
  files: [{ path: "cmd/app/main.go", content: "package main ..." }],
  options: { requestTimeoutMs: 120_000 },
});

const snapshot = createSnapshot({
  workspaceId: "ws-1",
  revision: { id: "rev-1", sequence: 0 },
  configHash: "cfg",
  analyzerFingerprint: `go-worker@${result.analyzerVersion}`,
  state: result.state === "partial" ? "partial" : "ready",
  createdAt: new Date().toISOString(),
  nodes: result.nodes,
  edges: result.edges,
  evidence: result.evidence,
});
```

```bash
cd native/go-worker && go build ./...
npx vitest run adapters/go/test
```
