export {
  analyzeCSharpWorkspace,
  discoverNugetReferenceDirs,
  resolveRequestTimeoutMs,
} from "./analyzer.js";
export type { CommitBuildInputsField } from "./build-inputs.js";
export { resolveCSharpProjects, resolveCSharpProjectsFrom } from "./project-model.js";
export { declaredInputsOf, normalizeNuGetVersion, type DeclaredProjectInputs } from "./package-references.js";
export { discoverCommitNugetReferenceDirs, fingerprintRestoreOutputs } from "./nuget-restore-match.js";
export {
  createDiskProjectFileSource,
  createMemoryProjectFileSource,
  type InMemoryProjectFile,
  type ProjectFileSource,
} from "./project-file-source.js";
export { trustedNugetPackageRoots, type NugetTrustOptions, type TrustedNugetRoot } from "./nuget-roots.js";
export {
  CSHARP_ROSLYN_ADAPTER_ID,
  CSHARP_ROSLYN_ADAPTER_VERSION,
  DEFAULT_DOTNET_COMMAND,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_ADAPTIVE_REQUEST_TIMEOUT_MS,
  MAX_CSHARP_PROJECTS,
  MAX_ENV_REQUEST_TIMEOUT_MS,
  MAX_NUGET_REFERENCE_DIRS,
  MAX_PROJECT_ASSETS_BYTES,
  MAX_PROJECT_FILE_BYTES,
  MIN_ENV_REQUEST_TIMEOUT_MS,
  REQUEST_TIMEOUT_PER_FILE_MS,
  REQUEST_TIMEOUT_PER_PROJECT_MS,
  WORKER_DLL_RELATIVE_PATH,
  WORKER_UNAVAILABLE_CAPABILITIES,
} from "./types.js";
export type {
  AnalyzeCSharpWorkspaceInput,
  CSharpGlobalUsing,
  CSharpProjectDiscoveryResult,
  CSharpProjectSpec,
  NugetReferenceDiscoveryResult,
  RoslynAdapterCapabilities,
  RoslynAdapterDiagnostic,
  RoslynAdapterOptions,
  RoslynAdapterResult,
  RoslynSourceFile,
  SpawnFunction,
} from "./types.js";
export {
  runWorkerAnalyze,
} from "./worker-process.js";
export type { WorkerRunOutcome } from "./worker-process.js";
