/**
 * @causoryn/adapter-csharp-roslyn — sözleşme tipleri (TŞ v2.1 §7, §7.1;
 * sprint-2 / B2).
 *
 * Bu adapter, native/roslyn-worker (B1) süreç yönetir: stdin/stdout satır
 * bazlı JSON protokol (PROTOCOL.md v1). Çıktı, packages/domain
 * createSnapshot GİRDİ sözleşmesiyle (SnapshotNodeInput / SnapshotEdgeInput /
 * SnapshotEvidenceInput) birebir uyumludur — ID üretmez, normalizer
 * merkezi kuraldır (TŞ §7.1).
 *
 * Güvenlik (proje kırmızı çizgisi 6): süreç yalnızca LİTERAL "dotnet"
 * komutu + SABİT argüman dizisi ["exec", workerDllPath] ile başlatılır;
 * kaynak içerikleri asla komut satırına gitmez — yalnızca stdin JSON'da
 * taşınır.
 */
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import type {
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotNodeInput,
} from "@causoryn/domain";

/** TŞ §8 Evidence.analyzerId karşılığı — B1 worker sabitiyle aynı. */
export const CSHARP_ROSLYN_ADAPTER_ID = "roslyn-worker";

/** Adapter sürümü; analyzerFingerprint kurgusunda kullanılır. */
export const CSHARP_ROSLYN_ADAPTER_VERSION = "0.2.0";

/** Tek analyze isteği için varsayılan taban süre sınırı (TŞ §9 resource budget). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Adaptive Roslyn timeout scaling upper cap (large multi-project cold-start solutions). */
export const MAX_ADAPTIVE_REQUEST_TIMEOUT_MS = 180_000;

/** Incremental adaptive timeout allowance per analyzed C# file (ms). */
export const REQUEST_TIMEOUT_PER_FILE_MS = 150;

/** Incremental adaptive timeout allowance per modeled MSBuild project (ms). */
export const REQUEST_TIMEOUT_PER_PROJECT_MS = 5_000;

/** Floor and ceiling for `CAUSORYN_ROSLYN_TIMEOUT_MS` environment variable overrides (ms). */
export const MIN_ENV_REQUEST_TIMEOUT_MS = 5_000;
export const MAX_ENV_REQUEST_TIMEOUT_MS = 600_000;

/**
 * Güvenlik bulgusu 4: tek yanıt satırı için varsayılan üst sınır (char).
 * Protocol.cs MaxRequestLineChars'ın (64M) ayna değeridir — istek ve yanıt
 * bacakları aynı bütçeyi paylaşır. Aşım → süreç kill + L0/L1 fallback
 * (sınırsız buffer + sınırsız JSON.parse yerine).
 */
export const DEFAULT_RESPONSE_MAX_CHARS = 64 * 1024 * 1024;

/** Default "dotnet" komutu — PATH'ten çözülür; opsiyonla override edilebilir. */
export const DEFAULT_DOTNET_COMMAND = "dotnet";

/**
 * Worker DLL repo-relative sabit bölümü — repo kökü import.meta.url'den
 * türetilir (dist/ ve src/ aynı derinlikte olduğundan iki derleme modunda
 * da aynı köke çözülür). Ortam değişkeniyle override edilebilir (config
 * kuralı): CAUSORYN_ROSLYN_WORKER_DLL.
 */
export const WORKER_DLL_RELATIVE_PATH = join(
  "native",
  "roslyn-worker",
  "bin",
  "Debug",
  "net10.0",
  "Causoryn.RoslynWorker.dll",
);

/**
 * Worker alt sürecine geçilen ortam değişkeni allowlist'i (güvenlik
 * bulgusu 1, savunma derinliği): stdio tek-kullanıcı modelinde worker
 * parent'ın TÜM env'ini miraslamamalı — anahtar/token gibi allowlist dışı
 * değerler süreç listesinden/çökme dump'ından okunabilir. Listenin amacı
 * dotnet'in ÇALIŞMASI için gereken küçüktür:
 * - PATH: çalıştırılabilir çözümleme + dotnet runtime konumu,
 * - DOTNET_ROOT: ReferenceResolver'ın okuduğu tek açık değişken
 *   (ReferenceResolver.cs CandidateDotNetRoots),
 * - DOTNET_CLI_HOME, USERPROFILE, HOME: dotnet ilk-çalıştırma/nuget konumları,
 * - SystemRoot, COMSPEC, TEMP, TMP: Windows yükleyici/süreç altyapısı.
 */
export const WORKER_ENV_ALLOWLIST = [
  "PATH",
  "DOTNET_ROOT",
  "DOTNET_CLI_HOME",
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
] as const;

export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: {
    readonly stdio: ["pipe", "pipe", "pipe"];
    readonly env: Readonly<Record<string, string>>;
    readonly cwd?: string;
    readonly shell?: false;
    readonly windowsHide?: true;
  },
) => ChildProcess;

/** Adapter'a verilen tek kaynak dosya (bellek-içi, salt-okunur). */
export interface RoslynSourceFile {
  /** Workspace-relative POSIX yolu; ".." ve mutlak yol DomainError ile reddedilir. */
  readonly path: string;
  readonly content: string;
}

export interface RoslynAdapterOptions {
  /** Worker DLL mutlak yolu — SABİT/config'den; kullanıcı girdisi değildir. */
  readonly workerDllPath: string;
  /** dotnet çalıştırılabilirinin yolu/adı. */
  readonly dotnetCommand: string;
  /** Tek istek üst sınırı (ms); aşım → süreç kill + L0/L1 fallback. */
  readonly requestTimeoutMs: number;
  /**
   * Güvenlik bulgusu 4: tek yanıt satırı üst sınırı (char). Aşım → süreç
   * kill + L0/L1 fallback. Varsayılan DEFAULT_RESPONSE_MAX_CHARS.
   */
  readonly responseMaxChars: number;
  /** Spawn enjeksiyonu (yalnızca testler); default node:child_process.spawn. */
  readonly spawnProcess?: SpawnFunction;
}

/** Maximum allowed size for read-only `obj/project.assets.json` parsing (8 MB). */
export const MAX_PROJECT_ASSETS_BYTES = 8 * 1024 * 1024;

/** Maximum number of local NuGet reference directories forwarded to Roslyn. */
export const MAX_NUGET_REFERENCE_DIRS = 64;

/** Maximum size of one `.csproj` / `Directory.Build.props` file read by the project model (1 MiB). */
export const MAX_PROJECT_FILE_BYTES = 1024 * 1024;

/** Maximum number of MSBuild projects forwarded to the worker (mirrors Protocol.cs MaxProjectCount). */
export const MAX_CSHARP_PROJECTS = 1024;

/**
 * Maximum `globalUsings` entries of one project (mirrors Protocol.cs
 * MaxGlobalUsingsPerProject). The worker rejects a whole request above it, so
 * the project model keeps at most this many and drops the rest with a warning.
 */
export const MAX_GLOBAL_USINGS_PER_PROJECT = 512;

/** Maximum `projectReferences` entries of one project (mirrors Protocol.cs MaxProjectReferencesPerProject). */
export const MAX_PROJECT_REFERENCES_PER_PROJECT = 512;

/** Maximum `preprocessorSymbols` entries of one project (mirrors Protocol.cs MaxPreprocessorSymbolsPerProject). */
export const MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT = 1024;

/** One `global using` directive the .NET SDK generates for a project (MSBuild `Using` item). */
export interface CSharpGlobalUsing {
  /** Dotted namespace or type name (`Include`). */
  readonly name: string;
  /** `Alias` metadata: `global using Alias = global::Name;`. */
  readonly alias?: string;
  /** `Static="true"`: `global using static global::Name;`. */
  readonly static?: boolean;
}

/** One SDK-style project of the analysis set, as sent in the worker `projects` field. */
export interface CSharpProjectSpec {
  /** Workspace-relative POSIX path of the `.csproj` file. */
  readonly path: string;
  /** `AssemblyName` property when set to a plain name (InternalsVisibleTo matching). */
  readonly assemblyName?: string;
  readonly globalUsings: readonly CSharpGlobalUsing[];
  /** Workspace-relative paths of referenced projects that own analyzed sources. */
  readonly projectReferences: readonly string[];
  /**
   * Conditional compilation symbols of the configuration the worker parses the project's
   * files with (Debug: `DefineConstants`, `DEBUG`, the target framework symbols).
   */
  readonly preprocessorSymbols?: readonly string[];
  /**
   * Analysed sources of this project that it does not compile (`Compile Remove`, `EnableDefaultCompileItems=false`,
   * the SDK's default excludes). The worker leaves them out of the analysis. Absent: none.
   */
  readonly excludedSources?: readonly string[];
  /** A `Compile` item or a property it depends on could not be evaluated: the worker keeps the project's tests as `heuristic`. */
  readonly compileItemsUncertain?: boolean;
  /** Request files an unevaluated `Compile Remove` (literal spec, unknown condition) may remove: their tests and routes are not `verified`. */
  readonly compileUncertainSources?: readonly string[];
  /** True when the `.csproj` declares a test project (`IsTestProject=true`, test SDK, or xUnit/NUnit/MSTest package references). */
  readonly isTestProject?: boolean;
}

/** Result of the read-only MSBuild project model discovery. */
export interface CSharpProjectDiscoveryResult {
  readonly projects: readonly CSharpProjectSpec[];
  readonly warnings: readonly string[];
}

/** Result of read-only NuGet `obj/project.assets.json` reference directory discovery. */
export interface NugetReferenceDiscoveryResult {
  readonly referenceDirs: readonly string[];
  readonly warnings: readonly string[];
}

export interface AnalyzeCSharpWorkspaceInput {
  /** Opaque workspace kimliği; boş/boşluk DomainError ile reddedilir. */
  readonly workspaceId: string;
  readonly files: readonly RoslynSourceFile[];
  /**
   * Optional workspace root directory on disk (strictly read-only).
   * When present and containing valid `obj/project.assets.json` file(s),
   * local compile-time NuGet DLL directories are discovered safely and
   * passed via `referenceDirs` to the Roslyn worker.
   */
  readonly rootDir?: string;
  /** Optional explicit local reference directories (validated, bounded <= 64). */
  readonly referenceDirs?: readonly string[];
  readonly options?: Partial<RoslynAdapterOptions>;
}

/** Tek dosya tanısı (TS adapter DiagnosticOut kuralıyla aynı). */
export interface RoslynAdapterDiagnostic {
  readonly relativePath: string;
  readonly code: string;
  readonly message: string;
  /** Bilinmiyorsa 0. */
  readonly line: number;
}

/**
 * Adapter yetenek beyanı (TŞ §7: "Her adapter çıktısında capabilities,
 * unsupportedConstructs, coverageRatio, warnings bulunur") — TS adapter
 * sözleşmesinin karşılığı; alanlar B1 worker CapabilitiesOut ile birebir.
 */
export interface RoslynAdapterCapabilities {
  readonly astParse: boolean;
  readonly symbolResolution: boolean;
  readonly containsEdges: boolean;
  readonly callEdges: boolean;
  readonly importEdges: boolean;
  readonly routeDetection: string;
  readonly frameworkLinkers: boolean;
}

/** L0/L1 fallback durumundaki yetenek beyanı — hiçbir sembol düzeyi yok. */
export const WORKER_UNAVAILABLE_CAPABILITIES: RoslynAdapterCapabilities = {
  astParse: false,
  symbolResolution: false,
  containsEdges: false,
  callEdges: false,
  importEdges: false,
  routeDetection: "worker-unavailable",
  frameworkLinkers: false,
};

/** analyzeCSharpWorkspace çıktısı — createSnapshot girdisiyle birebir uyumlu. */
export interface RoslynAdapterResult {
  readonly analyzerId: typeof CSHARP_ROSLYN_ADAPTER_ID;
  readonly analyzerVersion: string;
  /** Worker sağlıklı yanıt verdiyse true; değilse L0/L1 fallback. */
  readonly workerAvailable: boolean;
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: RoslynAdapterCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly RoslynAdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}
