export {
  asCanonicalRootPath,
  asRelativePath,
  asSnapshotId,
  asWorkspaceId,
  isCanonicalRootPath,
  isRelativePath,
  isSnapshotId,
  isWorkspaceId,
} from "../branded.js";
export type {
  CanonicalRootPath,
  RelativePath,
  SnapshotId,
  WorkspaceId,
} from "../branded.js";

export { deriveBuildId } from "../build-id.js";
export type { BuildIdInput } from "../build-id.js";

export {
  nodeIdentityRelativePath,
  requireNonEmptyField,
  requireTimestamp,
  validateEdgeIdentity,
  validateEdgeShape,
  validateEvidence,
  validateNode,
  validateSpan,
} from "../validation.js";

export { finalizeSnapshotGraph } from "../finalize.js";

export {
  buildSafeFts5OrQuery,
  buildSymbolFtsDocument,
  tokenizeSymbolText,
} from "../symbol-tokens.js";

export { GraphRepositoryError } from "./graph-repository.js";
export type {
  BuildContent,
  FileRecord,
  GraphRepository,
  PruneSnapshotsResult,
  PublishableState,
  SnapshotBuildInfo,
  SnapshotBuildInput,
  SnapshotMetaInput,
  SnapshotMetaSummary,
  SnapshotRead,
  SymbolIndexEntry,
  SymbolSearchHit,
  SymbolSearchStore,
  WorkspaceLanguageCoverageMeta,
  WorkspaceRecord,
  WorkspaceSummaryMeta,
} from "./graph-repository.js";

export { CONTRACT_SPEC_EXTENSIONS, isContractSpecPath } from "./contract-indexing.js";
export {
  ATTACH_POINT_NODE_KINDS,
  HANDLER_NODE_KINDS,
  MAX_CARRIED_ROUTES_PER_FILE,
  MAX_CARRIED_ROUTE_CHARS,
  UNPROVEN_ROUTES_ATTRIBUTE,
  carriedRegistrationsOf,
  registrationsOf,
  symbolKey,
} from "./contract-registrations.js";
export type {
  ContractRouteCarrierFile,
  ContractRouteEndpoint,
  ContractRouteLink,
  ContractRouteSpan,
  UnprovenRouteSite,
} from "./contract-registrations.js";
export type {
  ContractIndexEndpoint,
  ContractIndexInput,
  ContractIndexLimits,
  ContractIndexResult,
  ContractIndexSourceFile,
  ContractIndexSpecFile,
  ContractIndexStats,
  ContractIndexSymbol,
  ContractIndexingPort,
} from "./contract-indexing.js";

export type {
  ExecutableResolver,
  ExecutableSearchEnv,
  GitReader,
  GitTreeEntry,
  GitTreeEntryType,
  ReadGitTreeOptions,
  ResolveExecutableOptions,
  RunGitOptions,
  RuntimePlatform,
  SourceRevision,
  SourceRevisionReader,
  SourceRevisionResolution,
  WikiArtifactWriter,
  WikiOutputAllow,
  WikiOutputDecision,
  WikiOutputDeny,
} from "./io-ports.js";

export { BUILD_INPUT_NOTE_PREFIX } from "./indexing-adapters.js";
export type {
  AdapterDiagnostic,
  AdapterLanguage,
  AdapterRelativeSourceFile,
  AdapterSourceFile,
  AnalyzeCSharpWorkspacePortInput,
  AnalyzeGoWorkspacePortInput,
  AnalyzePythonWorkspacePortInput,
  AnalyzeRustWorkspacePortInput,
  AnalyzeTreeSitterWorkspacePortInput,
  CSharpAdapterPort,
  CSharpAdapterPortOptions,
  CSharpAdapterPortResult,
  GoAdapterPort,
  GoAdapterPortOptions,
  GoAdapterPortResult,
  IndexedAdapterInfo,
  IndexedAdapterLevels,
  IndexingAdaptersPort,
  PythonAdapterPort,
  PythonAdapterPortOptions,
  PythonAdapterPortResult,
  RustAdapterPort,
  RustAdapterPortOptions,
  RustAdapterPortResult,
  SidecarWorkerCapabilities,
  TreeSitterAdapterPort,
  TreeSitterAdapterPortOptions,
  TreeSitterAdapterPortResult,
  TreeSitterLanguage,
  TypeScriptAdapterPort,
  TypeScriptAdapterPortCapabilities,
  TypeScriptAdapterPortInput,
  TypeScriptAdapterPortResult,
} from "./indexing-adapters.js";
