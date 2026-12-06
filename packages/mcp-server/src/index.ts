/**
 * @causoryn/mcp-server: the MCP protocol adapter package.
 *
 * Responsibilities: the local stdio transport, Zod validation of tool input and
 * output, workspace authorization, size limits (results.maxNodes, maxSymbols,
 * maxDepth, maxPaths, index.maxFiles, workspace.maxFileBytes) and routing to the
 * application services. The server publishes only real tools; an empty handler
 * is never registered. The tool catalog is resolved from the tool profile (see
 * version.ts), not hard-coded here.
 *
 * Request rate limiting is not part of this package. Resource use is bounded by
 * the size limits above and by the server-wide call limiter (call-limiter.ts).
 *
 * SDK: the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`). The
 * stdio entries serve both protocol eras from one process: a 2025-era client
 * keeps the `initialize` handshake, a 2026-07-28 client discovers the server
 * through `server/discover`. The protocol revision reported in the capabilities
 * envelope is a fixed value of this package, so it does not move with the SDK.
 *
 * Red lines:
 * - stdout carries only MCP protocol traffic; all logs go to stderr.
 * - This package contains no parser or analysis details; it consumes the
 *   workspace, indexing and graph application services.
 * - Envelope error codes are a fixed list (see errors.ts): the base contract
 *   list plus three project extensions, INVALID_ARGUMENT, EVIDENCE_NOT_FOUND
 *   and SYMBOL_NOT_FOUND.
 */
export {
  CORE_TOOL_NAMES,
  DEPRECATED_TOOL_REPLACEMENTS,
  HISTORY_TOOL_NAMES,
  INSIGHTS_TOOL_NAMES,
  SCHEMA_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_NAMES,
  TOOL_PROFILES,
  WIKI_TOOL_NAMES,
} from "./version.js";
export type {
  CoreToolName,
  HistoryToolName,
  InsightsToolName,
  ToolName,
  ToolProfile,
  WikiToolName,
} from "./version.js";
export { CAUSORYN_TOOL_ERROR_CODES, CausorynToolError } from "./errors.js";
export type { CausorynToolErrorCode } from "./errors.js";
export { parseCausorynServerConfig, causorynServerConfigSchema, CausorynConfigError } from "./config.js";
export type { CausorynServerConfig } from "./config.js";
export {
  EnvelopeSchema,
  CoverageSchema,
  IndexingInProgressDataSchema,
  LanguageCoverageSchema,
  ToolErrorSchema,
  buildEnvelope,
  envelopeOutputSchema,
  errorEnvelope,
} from "./envelope.js";
export type {
  Coverage,
  Envelope,
  IndexingInProgressData,
  LanguageCoverage,
} from "./envelope.js";
export { encodeCursor, decodeCursor } from "./cursor.js";
export {
  DEFAULT_INDEXED_ADAPTERS,
  createDefaultIndexingAdapters,
  createGitReader,
  createSourceRevisionReader,
  createWikiArtifactWriter,
  resolveDefaultWorkerEntryPath,
} from "./composition/index.js";
export { createCausorynContext } from "./context.js";
export type { CausorynContext, ContextOverrides } from "./context.js";
export {
  PREFLIGHT_MANIFEST_STORE_LIMIT,
  PreflightManifestStore,
} from "./preflight-store.js";
export {
  buildCausorynMcpServer,
  createCausorynMcpServer,
  createCausorynServerFactory,
  createServerRuntime,
} from "./runtime/server-runtime.js";
export type {
  CausorynServerRuntime,
  ConnectionInfo,
  ResolvedToolSetup,
} from "./runtime/server-runtime.js";
export { CALL_LIMIT_MAXIMA, DEFAULT_CALL_LIMITS } from "./call-limiter.js";
export type { CallLimits } from "./call-limiter.js";
export type {
  BeforeToolCallContext,
  BeforeToolCallOutcome,
  ConnectionEra,
  CreateCausorynServerOptions,
  ListedRoot,
  OutputSchemaProfile,
} from "./server.js";
export {
  McpCliUsageError,
  attachMcpRootsWorkspaceBinder,
  buildWorkspaceAutoConfig,
  createDynamicCausorynContext,
  inspectProjectRootSafety,
  isSafeProjectRoot,
  parseMcpCliArgs,
  parseToolProfile,
  resolveBaseDataDir,
  resolveEffectiveOutputSchemaProfile,
  resolveEffectiveToolProfile,
  resolveIndexWaitTimeoutMs,
} from "./runtime-cli.js";
export type {
  AttachMcpRootsBinderOptions,
  DynamicCausorynContext,
  McpRootsWorkspaceBinder,
  ParsedMcpCliArgs,
  ProjectRootSafetyResult,
  SafeProjectRootOptions,
  WorkspaceAutoConfigOptions,
} from "./runtime-cli.js";
export {
  graphErrorToToolError,
  GuardFindingSchema,
} from "./tools/shared/graph-errors.js";
export {
  analyzeImpactTool,
  AnalyzeImpactInputSchema,
  AnalyzeImpactDataSchema,
  deriveTestPlan,
  preflightChange,
  preflightErrorToToolError,
  testPlanIdOf,
  DIFFERENTIATION_TOOL_ERROR_CODES_USED,
  PreflightChangeInputSchema,
  PreflightChangeDataSchema,
  DeriveTestPlanInputSchema,
  TestPlanDataSchema,
  DeriveTestPlanDataSchema,
} from "./tools/preflight/index.js";
export {
  checkArchitecture,
  CheckArchitectureInputSchema,
  CheckArchitectureDataSchema,
  verifyChangeTool,
  verificationErrorToToolError,
  VERIFICATION_TOOL_ERROR_CODES_USED,
  VerifyChangeInputSchema,
  VerifyChangeDataSchema,
  type VerificationServiceDeps,
} from "./tools/verify/index.js";
export {
  compareArchitecture,
  architectureTimeline,
  CompareArchitectureInputSchema,
  CompareArchitectureDataSchema,
  ArchitectureTimelineInputSchema,
  ArchitectureTimelineDataSchema,
} from "./tools/history/index.js";
export {
  exportDocumentationTool,
  ExportDocumentationInputSchema,
  ExportDocumentationDataSchema,
} from "./tools/export/index.js";
export {
  checkContracts,
  detectContractDriftTool,
  contractErrorToToolError,
  DIFFERENTIATION_TOOL_MAX_ITEMS,
  CheckContractsInputSchema,
  CheckContractsDataSchema,
  DetectContractDriftInputSchema,
  DetectContractDriftDataSchema,
} from "./tools/contracts/index.js";
export {
  wikiBuild,
  wikiGetTree,
  wikiGetPage,
  wikiSearch,
  wikiGetLinks,
  wikiGetVersions,
  wikiDiff,
  WIKI_TOOL_DEFAULT_LIMIT,
  WIKI_TOOL_MAX_LIMIT,
  WIKI_TOOL_ERROR_CODES_USED,
  WikiBuildInputSchema,
  WikiBuildDataSchema,
  WikiGetTreeInputSchema,
  WikiGetTreeDataSchema,
  WikiTreeNodeSchema,
  WikiGetPageInputSchema,
  WikiGetPageDataSchema,
  WikiSearchInputSchema,
  WikiSearchDataSchema,
  WikiGetLinksInputSchema,
  WikiGetLinksDataSchema,
  WikiGetVersionsInputSchema,
  WikiGetVersionsDataSchema,
  WikiVersionEntrySchema,
  WikiDiffInputSchema,
  WikiDiffDataSchema,
  WikiContractChangeSchema,
} from "./tools/wiki/index.js";
export {
  coverageOf,
  getCapabilities,
  workspaceSummary,
  indexStatus,
  refreshIndex,
  mapSystem,
  findSymbols,
  getSymbolContext,
  traceExecution,
  traceBusinessFlow,
  getAgentContext,
  generateOnboardingTool,
  getEvidence,
  GetCapabilitiesInputSchema,
  WorkspaceSummaryInputSchema,
  IndexStatusInputSchema,
  RefreshIndexInputSchema,
  MapSystemInputSchema,
  FindSymbolsInputSchema,
  GetSymbolContextInputSchema,
  TraceExecutionInputSchema,
  TraceBusinessFlowInputSchema,
  GetAgentContextInputSchema,
  GenerateOnboardingInputSchema,
  GetEvidenceInputSchema,
  CapabilitiesDataSchema,
  WorkspaceSummaryDataSchema,
  IndexStatusDataSchema,
  IndexJobRecordSchema,
  LatestSnapshotSchema,
  RefreshIndexDataSchema,
  MapDataSchema,
  FindSymbolsDataSchema,
  GetSymbolContextDataSchema,
  TraceExecutionDataSchema,
  TraceBusinessFlowDataSchema,
  GetAgentContextDataSchema,
  GenerateOnboardingDataSchema,
  TracePathSchema,
  TracePathEdgeSchema,
  SymbolContextNodeSchema,
  SymbolContextEdgeSchema,
  GetEvidenceDataSchema,
  EvidenceRecordSchema,
  EvidenceSpanSchema,
  AmbiguityDataSchema,
} from "./services.js";
