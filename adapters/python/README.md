# @causoryn/adapter-python

Python language adapter managing the stdlib-only `native/python-worker` (`ast`) sidecar over NDJSON IPC with isolated interpreter flags, decorator L3 route detection, and L0/L1 fallback.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter (Sidecar)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-python`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/sidecar-ipc`, and Node.js process/path built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run adapters/python/test`

### Key Modules

- `src/analyzer.ts`, `src/node-span.ts`, `src/types.ts` — `analyzePythonWorkspace`, ID-less `SnapshotNodeInput`/`SnapshotEdgeInput`/`SnapshotEvidenceInput` mapping, and L0/L1 fallback.
- `src/worker-process.ts` — `resolvePythonWorkerCommand` and `runWorkerAnalyze` executing `worker.py` in isolated mode via `@causoryn/sidecar-ipc`.

---

## Usage

```ts
import { analyzePythonWorkspace } from "@causoryn/adapter-python";

const result = await analyzePythonWorkspace({
  workspaceId: "ws-1",
  files: [{ path: "app.py", content: sourceCode }],
});
// result.nodes / result.edges / result.evidence feed directly into createSnapshot
```

The adapter never generates canonical IDs; output uses ID-less `SnapshotNodeInput` / `SnapshotEdgeInput` / `SnapshotEvidenceInput` records normalized by `@causoryn/domain`.

## Process Policy & Spawn Security

- **Fresh process per request:** Never runs as a long-lived daemon; crashes or timeouts cannot leak state into subsequent requests.
- **Graceful L0/L1 fallback:** On startup failure, crash, timeout (`requestTimeoutMs` default `30,000` ms), or malformed output, the engine stays up and returns `workerAvailable: false`, `state: "partial"`, `coverageRatio: 0`, preserved `File` nodes (with `sourceHash`), explicit `warnings`, and a `stderr` log.
- **Command resolution & fixed flags:** Resolves `python3` then `python` on POSIX (`python` on Windows, overridable via `pythonCommand`) to an absolute path strictly outside analyzed roots. Always spawns with fixed arguments `["-I", "-B", "-X", "utf8", workerScriptPath]` (isolated mode, no `__pycache__` bytecode writes, UTF-8 stdio), `cwd` set to `dirname(workerScriptPath)`, and `shell: false`. The worker script path must be absolute and can be overridden via `CAUSORYN_PYTHON_WORKER_SCRIPT`. Source code travels strictly over stdin JSON.
- **Environment allowlist:** Forwards only `PATH`, `SystemRoot`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, and `HOME`. Intentionally omits `PYTHONPATH` (pure stdlib determinism) and forces `PYTHONIOENCODING=utf-8` regardless of parent locale settings.
- **Framing budget:** Exceeding `responseMaxChars` or `stderrMaxChars` (default `64 MiB`) kills the worker and falls back to L0/L1.

## Capabilities

Detailed message schemas, limits, and resolution rules are documented in `native/python-worker/PROTOCOL.md`.

- **Cyclomatic complexity (`analyzer` `0.2.0`):** every `Function`, `Method` and `Test` node that has a body carries `attributes.cyclomatic`, an integer `1..100000` (`1 + decision points inside the node's own body`; a nested `def`/`class` that is its own node keeps its own count; body-less declarations carry no key). The adapter maps it unchanged, so it reaches the published snapshot; the analyzer version `0.2.0` enters the fingerprint, so snapshots without the metric are not reused. Tests: `test/python-complexity.test.ts`, `tests/python-worker-complexity.test.ts`.

| Field | Value | Notes |
|---|---|---|
| `astParse` | `true` | Stdlib `ast` L1 declarations (`File`, `Function`, `Method`, `Class`, `Test`, `Endpoint`) |
| `symbolResolution` | `true` | L2 name binding: same-module calls `verified`; imported calls `heuristic` (with ambiguity handling); unresolved -> `UnknownExternal` + `unresolved`; no full type inference |
| `containsEdges` / `callEdges` | `true` | `CONTAINS` + `CALLS`, every edge backed by `>= 1` evidence record |
| graph facts | always | `Test` nodes + `TESTS` edges (pytest default discovery and `unittest.TestCase`) and `INHERITS` edges for class bases (in-workspace `verified`, external/builtin `heuristic`, otherwise `unresolved`); rules in `native/python-worker/PROTOCOL.md` ("Graph facts") |
| `importEdges` | `true` | File-level `IMPORTS` edges: `verified` File -> File for modules found in the request, `heuristic` `UnknownExternal` for modules outside it, `unresolved` for missing workspace submodules and relative imports that find no file |
| `routeDetection` | `"python-decorator-route-pattern"` | L3 FastAPI (`@app.get`/`@app.post`...) and Flask (`@app.route` + `methods`, default `GET`) -> `Endpoint` + verified `ROUTES_TO` |
| `frameworkLinkers` | `false` | No separate JS-style framework linker layer |

## Unsupported Constructs

Reported explicitly in `unsupportedConstructs`: monkey-patching, runtime DI, dynamic `importlib`/`__import__` imports, local-variable type inference, caller-less module-level calls, non-literal decorator paths, function-local imports, and `pytest.ini`/`pyproject.toml` discovery overrides (`python_files`, `python_classes`, `python_functions`).
