# @causoryn/adapter-csharp-roslyn

C#/.NET language adapter managing the `native/roslyn-worker` sidecar over NDJSON IPC, read-only MSBuild project modeling, bounded NuGet reference discovery, and `createSnapshot` input mapping.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter (Sidecar)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-csharp-roslyn`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/sidecar-ipc`, and Node.js process/fs built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run adapters/csharp-roslyn/test`

### Key Modules

- `src/analyzer.ts`, `src/worker-response.ts`, `src/node-span.ts`, `src/types.ts` — `analyzeCSharpWorkspace`, ID-less `SnapshotNodeInput`/`SnapshotEdgeInput`/`SnapshotEvidenceInput` mapping, and L0/L1 fallback.
- Graph facts produced by `native/roslyn-worker` and mapped unchanged by `src/worker-response.ts` (protocol v1, additive; see `native/roslyn-worker/PROTOCOL.md`): `Test` nodes + `TESTS` edges for xUnit/NUnit/MSTest test methods (attribute type resolved by the `SemanticModel`; `heuristic` by attribute simple name when the framework package is not restored; the `Test` node replaces the method's `Method` node, is contained by its class and is the only caller of its body, as in the Go/Python/Rust sidecars), file-level `IMPORTS` edges (`importEdges: true`; a file imports the in-workspace files that declare the types it references; `using` alone creates none; a region deeper than the shared 1000-level bound or a file past the name/work limit is skipped with a mandatory `ADAPTER_INTERNAL` diagnostic, so the result is `partial`), and `INHERITS`/`IMPLEMENTS`, all following the TypeScript adapter's conventions. Tests: `test/csharp-graph-facts.test.ts`, `packages/mcp-server/test/csharp-graph-facts-consumers.test.ts` (symbol resolution, impact and test plan on a C# result).
- Cyclomatic complexity (`roslyn-worker` `0.2.0`): every `Function`, `Method` (including properties and constructors) and `Test` node that has a body carries `attributes.cyclomatic`, an integer `1..100000` (`1 + decision points inside the node's own body`; a local function that is its own node keeps its own count, and same-named local functions of one type that share a node take the maximum of their bodies, not the sum; interface / `abstract` / `extern` / auto-property declarations carry no key), mapped unchanged by `src/worker-response.ts`. The analyzer version `0.2.0` enters the fingerprint, so snapshots without the metric are not reused. Tests: `test/csharp-complexity.test.ts`, `tests/roslyn-worker-complexity.test.ts`.
- `src/worker-process.ts` — Isolated `dotnet exec` execution via `@causoryn/sidecar-ipc`, `DOTNET_ROOT` validation, and timeout/buffer enforcement.
- `src/project-model.ts`, `src/msbuild-{xml,eval}.ts`, `src/sdk-global-usings.ts` — Read-only `.csproj`, `Directory.Build.props`, `Directory.Build.targets`, and root-confined `<Import>` evaluation, implicit global usings, and `ProjectReference` graphs.
- `src/nuget-{discovery,assets,roots}.ts`, `src/safe-fs.ts` — Link-safe, probe-bounded `obj/project.assets.json` compile-time DLL discovery.
- `src/project-file-source.ts`, `src/package-references.ts`, `src/nuget-restore-match.ts`, `src/build-inputs.ts` — Commit analysis: the project model is built from the commit's in-memory project files (`ProjectFileSource`), and a working-tree restore output is used only when its target frameworks and its direct package and project references equal the commit's declarations (otherwise it is skipped with a `build inputs:` warning). Each assets file is read once; the restore-state fingerprint (`fingerprintRestoreOutputs`) lists at most 50,000 directory entries and throws beyond that, so the history cache is not used rather than keyed by a guess.

---

## Process Lifecycle & Spawn Isolation

The adapter spawns a fresh `native/roslyn-worker` process per analysis request (never a long-lived daemon) and communicates over line-delimited stdin/stdout JSON (`native/roslyn-worker/PROTOCOL.md`). Canonical IDs, deduplication, and dangling-edge checks stay centralized in `@causoryn/domain` (`createSnapshot`).

- **Prebuilt DLL via `dotnet exec`:** Invokes `dotnet` with fixed arguments `["exec", workerDllPath]` and `cwd` set to `dirname(workerDllPath)` (`shell: false`, `windowsHide: true`). Source contents travel exclusively over stdin JSON and never on the command line.
- **Environment allowlist & isolation:** Only `PATH`, `DOTNET_ROOT` (dropped unless fully qualified, non-UNC/device, and outside analyzed roots), `DOTNET_CLI_HOME`, `SystemRoot`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, and `HOME` are forwarded, with forced overrides `DOTNET_STARTUP_HOOKS=""`, `DOTNET_ADDITIONAL_DEPS=""`, `DOTNET_EnableDiagnostics="0"`, `DOTNET_CLI_TELEMETRY_OPTOUT="1"`, `DOTNET_NOLOGO="1"`, and `DOTNET_SKIP_FIRST_TIME_EXPERIENCE="1"`.
- **Per-request isolation & timeout:** Base `requestTimeoutMs` is `30,000` ms and scales adaptively with request payload size (`resolveRequestTimeoutMs`, overridable via `CAUSORYN_ROSLYN_TIMEOUT_MS` or explicit `requestTimeoutMs`), while `responseMaxChars` / `stderrMaxChars` default to `64 MiB`. On timeout or overflow, the worker is terminated and the next request starts clean.

## Graceful Fallback

If the worker fails to start, crashes, times out, or returns a malformed response, the engine does not crash:

- Returns `workerAvailable: false`, `state: "partial"`, and `coverageRatio: 0`.
- Preserves L0/L1 `File` nodes (with `sourceHash`) and emits zero fabricated symbols or edges.
- Reports explicit `warnings` (unavailable reason, L0/L1 degradation notice, and worker stderr excerpt) and logs to `stderr` with the `[csharp-roslyn-adapter]` prefix.
- Invalid file inputs (absolute paths, `..`, duplicates) are still rejected with `DomainError`.

## Usage

```ts
import { analyzeCSharpWorkspace } from "@causoryn/adapter-csharp-roslyn";
import { createSnapshot } from "@causoryn/domain";
import {
  buildAnalyzerFingerprint,
  extractRoslynRefPackContext,
} from "@causoryn/indexing";

const result = await analyzeCSharpWorkspace({
  workspaceId: "ws-1",
  files: [{ path: "Controllers/OrdersController.cs", content: "..." }],
  options: { requestTimeoutMs: 30_000 },
});

const refPacks = result.workerAvailable
  ? extractRoslynRefPackContext(result.warnings)
  : null;
const analyzerFingerprint = buildAnalyzerFingerprint({
  typescript: null,
  csharp: {
    analyzerId: result.analyzerId,
    version: result.analyzerVersion,
    discovery: !result.workerAvailable
      ? "worker-unavailable"
      : refPacks === null
        ? "discovery-unknown"
        : "performed",
    refPacks,
    settings: {
      dotnetCommand: "dotnet",
      requestTimeoutMs: 30_000,
      workerDllPath: "<effective DLL path>",
    },
  },
});

const snapshot = createSnapshot({
  workspaceId: "ws-1",
  revision: { id: "rev-1", sequence: 0 },
  configHash: "...",
  analyzerFingerprint,
  state: result.state,
  createdAt: "<ISO 8601>",
  nodes: result.nodes,
  edges: result.edges,
  evidence: result.evidence,
});
```

## Configuration

| Option | Default | Notes |
|---|---|---|
| `workerDllPath` | `<repo>/native/roslyn-worker/bin/Debug/net10.0/Causoryn.RoslynWorker.dll` | Overridable via `CAUSORYN_ROSLYN_WORKER_DLL` |
| `dotnetCommand` | `"dotnet"` | Resolved from `PATH` outside analyzed roots |
| `requestTimeoutMs` | `30000` (adaptive) | Scales with payload size unless overridden (`CAUSORYN_ROSLYN_TIMEOUT_MS`); exceeding kills the worker and falls back to L0/L1 |
| `responseMaxChars` | `67108864` (64 MiB) | Exceeding kills the worker and falls back to L0/L1 |
| `spawnProcess` | `node:child_process.spawn` | Test injection only |

## MSBuild Project Model

When `rootDir` is provided, `resolveCSharpProjects` (`src/project-model.ts`) reads `.csproj`, the nearest `Directory.Build.props`, the nearest `Directory.Build.targets`, and root-confined static `<Import>` targets (never above `rootDir`) strictly read-only and sends a `projects` payload to the worker (`native/roslyn-worker/PROTOCOL.md`, "Projects"):

- **Ownership:** Each source belongs to the nearest ancestor directory containing a `.csproj` and compiles in its own compilation; sources outside all projects share one compilation.
- **Global usings:** `<ImplicitUsings>` (`enable`/`true`, case-insensitive) applies SDK defaults for `Microsoft.NET.Sdk`, `.Web`, `.Worker`, and `.WindowsDesktop` (`UseWPF` / `UseWindowsForms`; `System.Net.Http` omitted for .NET Framework targets). `<Using Include/Remove>` with `Alias`/`Static` metadata is applied in MSBuild order (`Directory.Build.props` -> SDK defaults -> `.csproj`). At most `512` directives per project (`MAX_GLOBAL_USINGS_PER_PROJECT`) are sent (SDK defaults kept first, excess dropped with a warning). Invalid names, invalid aliases, combined static+aliased items, and non-BMP UTF-16 surrogate pairs are skipped with warnings matching Roslyn's UTF-16 rules.
- **Project references:** Resolved to owning projects in the analysis set (transitive closure referenced by the worker), capped at `512` per project (`MAX_PROJECT_REFERENCES_PER_PROJECT`).
- **Not evaluated (explicit warning when affecting a modeled setting):** MSBuild conditions beyond `'$(P)' == 'v'` / `!=` / `Exists(...)` (Release-conditional `<Import>` and `Exists(...)` uncertainty are tracked explicitly), property functions or unmodeled `$(...)` expansions, `<Choose>`, `Using Update`, and SDKs outside the documented table (such as `Microsoft.NET.Sdk.Razor` or `MSTest.Sdk`).

## NuGet Reference Discovery Bounds

When `rootDir` is provided, `discoverNugetReferenceDirs` (`src/nuget-discovery.ts`, re-exported from `src/analyzer.ts`) reads `obj/project.assets.json` files inside `rootDir` read-only (up to `MAX_PROJECT_ASSETS_BYTES = 8 MB`, up to `MAX_NUGET_REFERENCE_DIRS = 64` directories) with strict probe budgets:

- Global budget of `20,000` filesystem probes (`MAX_NUGET_PROBES`, lstat/realpath/readlink) across all assets files, warning when exhausted.
- Fair per-file share (`remaining / remainingFiles`, capped at `MAX_NUGET_PROBES_PER_ASSETS_FILE = 10,000`) so crafted files cannot starve legitimate projects.
- Memoized `(packageFolder, packageDir)` lookups.
- `packageFolders` entries with more than `256` path components (`MAX_PACKAGE_FOLDER_COMPONENTS`) are ignored before probing with a warning.
- At most `8` usable `packageFolders` entries are inspected per assets file (`MAX_NUGET_PACKAGE_FOLDERS`); remaining entries are skipped with a warning.

## `fp4` `analyzerFingerprint` Ref-Pack Contract

Because loaded .NET / ASP.NET Core reference packs affect semantic resolution, `@causoryn/indexing` (`packages/indexing/src/fingerprint.ts`) encodes C# reference-pack state in the pipe-delimited `fp4` fingerprint:

```text
fp4|<ts-adapter>@<ver>|roslyn-worker@<ver>|refpack=<pack>@<version>@<tfm>;...|refsrc=<source>|opts=<sha256-16>
```

- **`refpack`:** Derived from worker healthy warnings (`reference pack loaded: <pack> <version> (<tfmDir>)`), recording only the leaf `<tfm>` directory name (never an absolute user path). Uses `fallback-corelib` when no ref pack is found, or `unavailable` when discovery metadata is absent.
- **`refsrc`:** `env-dotnet-root` when the loaded TFM directory lies under `DOTNET_ROOT`, `worker-discovered` otherwise, or explicit non-discovery labels (`worker-unavailable`, `discovery-unknown`, `sync-run-degraded`).
- **`opts`:** First 16 hex chars of the canonical JSON SHA-256 of effective `IndexService` C# settings (`dotnetCommand`, `requestTimeoutMs`, `workerDllPath`).
