export { DomainError } from "./errors.js";
export { utf8Encode } from "./utf8.js";
export { sha256Hex } from "./sha256.js";
export { canonicalJson, type JsonValue } from "./canonical-json.js";
export {
  INDEXED_CONTRACT_NODE_KINDS,
  EDGE_KINDS,
  NODE_KINDS,
  RESOLUTIONS,
  EDGE_KIND_SET,
  NODE_KIND_SET,
  RESOLUTION_SET,
  isContractNodeKind,
  preferCodeNodes,
} from "./graph-kinds.js";
export {
  DERIVATION_EVIDENCE_KIND_PREFIX,
  DERIVED_LAYER_NODE_KINDS,
  isDerivationEvidence,
  isDerivedLayerNode,
  isLayerEdge,
  isNameResolvableNode,
  isStructuralContainment,
  layerEdgeFilter,
} from "./derived-layer.js";
export { withoutDerivedLayer } from "./derived-layer-view.js";
export type {
  EdgeKind,
  NodeKind,
  Resolution,
} from "./graph-kinds.js";
export type {
  Evidence,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  RevisionRef,
  SourceSpan,
} from "./graph-types.js";
export {
  createEdge,
  edgeId,
  evidenceId,
  nodeId,
} from "./ids.js";
export type {
  CreateEdgeInput,
  EdgeIdInput,
  EvidenceIdInput,
  NodeIdInput,
} from "./ids.js";
export {
  EdgeKindSchema,
  EvidenceSchema,
  GraphEdgeSchema,
  GraphNodeSchema,
  GraphSnapshotMetaSchema,
  NodeKindSchema,
  ResolutionSchema,
  SnapshotSchema,
  SourceSpanSchema,
} from "./graph-schema.js";
export {
  computeStreamingContentHash,
  computeStreamingSnapshotId,
  createSnapshot,
  snapshotCanonicalJson,
} from "./snapshot.js";
export type {
  NodeRef,
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotGraph,
  SnapshotInput,
  SnapshotNodeInput,
} from "./snapshot.js";
export {
  escapeMarkdownBlock,
  escapeMarkdownInline,
  escapeMarkdownTableCell,
  escapeMermaidLabel,
  markdownCodeSpan,
} from "./markup-escape.js";
export {
  asCanonicalRootPath,
  asRelativePath,
  asSnapshotId,
  asWorkspaceId,
  isCanonicalRootPath,
  isRelativePath,
  isSnapshotId,
  isWorkspaceId,
} from "./branded.js";
export type {
  CanonicalRootPath,
  RelativePath,
  SnapshotId,
  WorkspaceId,
} from "./branded.js";
export { deriveBuildId } from "./build-id.js";
export type { BuildIdInput } from "./build-id.js";
export {
  nodeIdentityRelativePath,
  requireNonEmptyField,
  requireTimestamp,
  validateEdgeIdentity,
  validateEdgeShape,
  validateEvidence,
  validateNode,
  validateSpan,
} from "./validation.js";
export { finalizeSnapshotGraph } from "./finalize.js";
export {
  buildSafeFts5OrQuery,
  buildSymbolFtsDocument,
  tokenizeSymbolText,
} from "./symbol-tokens.js";
export { GraphRepositoryError } from "./ports/graph-repository.js";
export { assertValidGitRef } from "./git-ref.js";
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
} from "./ports/graph-repository.js";
export { CONTRACT_SPEC_EXTENSIONS, isContractSpecPath } from "./ports/contract-indexing.js";
export {
  MAX_CARRIED_ROUTES_PER_FILE,
  MAX_CARRIED_ROUTE_CHARS,
  UNPROVEN_ROUTES_ATTRIBUTE,
} from "./ports/contract-registrations.js";
export type { UnprovenRouteSite } from "./ports/contract-registrations.js";
export type {
  ContractIndexInput,
  ContractIndexLimits,
  ContractIndexResult,
  ContractIndexSourceFile,
  ContractIndexSpecFile,
  ContractIndexStats,
  ContractIndexSymbol,
  ContractIndexingPort,
} from "./ports/contract-indexing.js";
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
} from "./ports/io-ports.js";
export { BUILD_INPUT_NOTE_PREFIX } from "./ports/indexing-adapters.js";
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
} from "./ports/indexing-adapters.js";
