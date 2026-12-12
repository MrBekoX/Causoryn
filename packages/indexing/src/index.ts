/**
 * @causoryn/indexing — IndexCoordinator (Faz A dilimi, sprint-1 görev 6;
 * sprint-2 B9 çoklu dil entegrasyonu; Wave 1 ADR-014 Ring 1 port inversiyonu).
 *
 * Pipeline: dosya envanteri (WorkspaceAccessPolicy ile) → enjekte edilen
 * `IndexingAdaptersPort` dil adapter'ları (TypeScript senkron, C#/Python/Go/Rust
 * sidecar ve Java/Kotlin/PHP tree-sitter worker'lar async) → graph inşası (domain deterministik ID'leri) →
 * atomik snapshot publish (TŞ v2.1 §9, §25/4-5).
 *
 * Bağımlılık sınırları (ADR-014): bu paket yalnızca `@causoryn/domain`
 * (`@causoryn/domain/ports`), `@causoryn/graph`, `@causoryn/workspace` ve
 * `@causoryn/sidecar-ipc` paketlerine bağlıdır; somut dil adapter
 * paketlerini veya `@causoryn/mcp-server` paketini import ETMEZ. Somut
 * adapter'lar Ring 3 composition root (`packages/mcp-server/src/composition`)
 * tarafından enjekte edilir; get_capabilities metadata'sı `buildIndexedAdapters`
 * ile bu porttan türetilir.
 */
import type {
  IndexedAdapterInfo,
  IndexingAdaptersPort,
} from "@causoryn/domain/ports";

export type {
  IndexedAdapterInfo,
  IndexedAdapterLevels,
  IndexingAdaptersPort,
} from "@causoryn/domain/ports";

export { IndexingError } from "./errors.js";
export type { IndexingErrorCode } from "./errors.js";
export {
  collectInventory,
  collectInventoryAsync,
  collectInventoryForPathsAsync,
  MAX_INVENTORY_DEPTH,
} from "./inventory.js";
export type { CollectInventoryOptions, InventoryEntry } from "./inventory.js";
export { isLanguageSource } from "./inventory-planner.js";
export {
  ANALYZER_FINGERPRINT_SCHEMA_VERSION,
  buildAnalyzerFingerprint,
  extractRoslynRefPackContext,
  hasContractLayer,
} from "./fingerprint.js";
export type {
  AnalyzerFingerprintInput,
  GoFingerprintContext,
  GoIndexSettings,
  JavaFingerprintContext,
  JavaIndexSettings,
  KotlinFingerprintContext,
  KotlinIndexSettings,
  PhpFingerprintContext,
  PhpIndexSettings,
  PythonFingerprintContext,
  PythonIndexSettings,
  RoslynAdapterSettings,
  RoslynFingerprintContext,
  RoslynRefPackContext,
  RoslynRefPackEntry,
  RustFingerprintContext,
  RustIndexSettings,
  TreeSitterIndexSettings,
  WorkerRunStatus,
} from "./fingerprint.js";
export {
  clearBuildLeaseActiveLocally,
  DEFAULT_PEER_WAIT_TIMEOUT_MS,
  INDEXING_VERSION,
  IndexService,
  isBuildLeaseActiveLocally,
  markBuildLeaseActiveLocally,
} from "./index-service.js";
export type {
  AnalyzeCSharpFunction,
  BuildLeaseEvent,
  BuildLeaseHeartbeatConnection,
  BuildLeaseInfo,
  BuildLeaseLivenessOptions,
  BuildLeaseStore,
  ExternalLeaseHeartbeat,
  CsharpIndexOptions,
  FileFactRecord,
  FileFactStore,
  GoIndexOptions,
  IndexDiagnostic,
  IndexLimits,
  IndexPeerStatus,
  IndexProgressCallback,
  IndexProgressEvent,
  IndexProgressPhase,
  IndexRunOptions,
  IndexRunOutcome,
  IndexRunResult,
  IndexServiceOptions,
  IndexWorkerServiceConfig,
  InventorySource,
  PythonIndexOptions,
  RustIndexOptions,
} from "./index-service.js";
export type {
  JavaIndexOptions,
  KotlinIndexOptions,
  PhpIndexOptions,
  TreeSitterIndexOptions,
} from "./index-service-types.js";
export {
  buildInputNotesOf,
  goBuildInputs,
  isBuildInputPath,
  isCSharpBuildInputPath,
  isGoBuildInputPath,
  isPackageManifestPath,
  isPythonBuildInputPath,
  MAX_BUILD_INPUT_NOTE_CHARS,
  MAX_BUILD_INPUT_NOTES,
  pythonBuildInputs,
  selectCSharpBuildInputPaths,
  selectGoBuildInputPaths,
  selectPythonBuildInputPaths,
} from "./build-inputs.js";
export type { BuildInputFile } from "./build-inputs.js";
export {
  isCSharpSourcePath,
  isGoModFile,
  isGoSourcePath,
  isJavaSourcePath,
  isKotlinSourcePath,
  isPhpSourcePath,
  isPythonSourcePath,
  isTypeScriptSourcePath,
} from "./inventory-planner.js";
export {
  runIndexWorkerTask,
  runInventoryAnalysisTask,
  startIndexWorker,
} from "./index-worker-core.js";
export type {
  CloseableGraphRepository,
  IndexWorkerMessage,
  IndexWorkerResultSummary,
  IndexWorkerTaskInput,
  InventoryAnalysisResult,
  InventoryAnalysisTask,
  SqliteRepositoryConstructor,
} from "./index-worker-core.js";
export {
  InventoryAnalysisWorkerError,
  runInventoryAnalysisInWorker,
  terminateAllInventoryAnalysisWorkers,
} from "./index-worker-analysis.js";
export type {
  InventoryAnalysisWorkerFailure,
  InventoryAnalysisWorkerInput,
  InventoryAnalysisWorkerOptions,
} from "./index-worker-analysis.js";
export {
  DEFAULT_MAX_PENDING_INDEX_JOBS,
  IndexJobManager,
  isTerminalIndexJobStatus,
  validateWorkerEntryPath,
} from "./job-manager.js";
export type {
  IndexJobError,
  IndexJobOutcome,
  IndexJobManagerOptions,
  IndexJobMode,
  IndexJobProgress,
  IndexJobRecord,
  IndexJobStatus,
} from "./job-manager.js";
export {
  hashWorkspaceFile,
  WATCHER_DEBOUNCE_DEFAULT_MS,
  WATCHER_DEBOUNCE_MAX_MS,
  WATCHER_DEBOUNCE_MIN_MS,
  WorkspaceWatcher,
} from "./watcher.js";
export type {
  WatchFactory,
  WatchHandle,
  WorkspaceWatcherOptions,
  WorkspaceWatcherState,
  WorkspaceWatcherStats,
} from "./watcher.js";

/**
 * Derives the eight registered language adapter descriptors (`get_capabilities`
 * surface contract) from an injected `IndexingAdaptersPort` (or its eight
 * adapter ports during composition-root construction) without importing any
 * concrete language adapter package inside `@causoryn/indexing`.
 */
export function buildIndexedAdapters(
  adapters: Pick<
    IndexingAdaptersPort,
    "typescript" | "csharp" | "python" | "go" | "rust" | "java" | "kotlin" | "php"
  >,
): readonly IndexedAdapterInfo[] {
  const frameworkLinkersLabel =
    adapters.typescript.frameworkLinkers.length === 0
      ? "none"
      : adapters.typescript.frameworkLinkers.join("+");

  return [
    {
      language: "typescript",
      analyzerId: adapters.typescript.analyzerId,
      version: adapters.typescript.version,
      levels: {
        astParse: "L1",
        symbolResolution: "L2",
        frameworkLinkers: frameworkLinkersLabel,
      },
      source: "adapters/typescript",
    },
    {
      language: "csharp",
      analyzerId: adapters.csharp.analyzerId,
      version: adapters.csharp.version,
      levels: {
        astParse: "L1",
        symbolResolution: "L2",
        frameworkLinkers: "aspnet-core-route-attributes (L3)",
      },
      source: "adapters/csharp-roslyn",
    },
    {
      language: "python",
      analyzerId: adapters.python.analyzerId,
      version: adapters.python.version,
      levels: {
        astParse: "L1",
        symbolResolution: "L2",
        frameworkLinkers: "decorator-route-pattern (L3)",
      },
      source: "adapters/python",
    },
    {
      language: "go",
      analyzerId: adapters.go.analyzerId,
      version: adapters.go.version,
      levels: {
        astParse: "L1",
        symbolResolution: "heuristic-only (no semantic L2)",
        frameworkLinkers: "http-router-registration (L3)",
      },
      source: "adapters/go",
    },
    {
      language: "rust",
      analyzerId: adapters.rust.analyzerId,
      version: adapters.rust.version,
      levels: {
        astParse: "L1",
        symbolResolution: "heuristic-heavy",
        frameworkLinkers: "attribute-macro-route (L3)",
      },
      source: "adapters/rust",
    },
    {
      language: "java",
      analyzerId: adapters.java.analyzerId,
      version: adapters.java.version,
      levels: {
        astParse: "L1",
        symbolResolution: "L2",
        frameworkLinkers: "spring-jaxrs-route-annotations (L3)",
      },
      source: "adapters/jvm-php",
    },
    {
      language: "kotlin",
      analyzerId: adapters.kotlin.analyzerId,
      version: adapters.kotlin.version,
      levels: {
        astParse: "L1",
        symbolResolution: "L2",
        frameworkLinkers: "spring-route-annotations (L3)",
      },
      source: "adapters/jvm-php",
    },
    {
      language: "php",
      analyzerId: adapters.php.analyzerId,
      version: adapters.php.version,
      levels: {
        astParse: "L1",
        symbolResolution: "L2",
        frameworkLinkers: "laravel-symfony-route-pattern (L3)",
      },
      source: "adapters/jvm-php",
    },
  ];
}
