/**
 * @causoryn/mcp-server — MCP protokol adaptasyonu paketi (Faz A dilimi,
 * sprint-1 görev 6; sprint-2 B6: causoryn_index_status +
 * causoryn_refresh_index, sprint-2 B5: causoryn_get_symbol_context,
 * sprint-3 C8: Faz C'nin 7 çekirdek aracı, sprint-4 W5: Living Wiki'nin
 * 7 aracı, sprint-5 D2-D6: Faz D'nin 5 farklılaştırma aracı, sprint-6
 * E1-E3: Faz E'nin causoryn_verify_change aracı — TŞ §16A.8 + §10.2).
 *
 * Sorumluluk alanı (TŞ v2.1 §5 + §10): local stdio transport (ADR-003),
 * Zod input/output doğrulaması, authorization, SIZE limitleri
 * (results.maxNodes/maxSymbols/maxDepth/maxPaths, index.maxFiles,
 * workspace.maxFileBytes) ve ApplicationService yönlendirmesi. tools/list
 * tam olarak 29 gerçek araç yayımlar; boş handler yayınlanmaz (ADR-010,
 * wiki/mcp-tools.md).
 *
 * Kasıtlı kapsam dışı (dürüstlük beyanı): İSTEK HIZI (rate) limiti bu
 * dilimde YOKTUR — TŞ §19/§20'nin kaynak tüketimi sınırları bu dilimde
 * yalnızca boyut limitleriyle karşılanır. Rate limit sonraki dilimlere
 * aittir (K-010, wiki/decisions.md:36).
 *
 * SDK sürüm notu: TŞ §6 hedefi "resmî SDK v2 (@modelcontextprotocol/server)"
 * iken bu dilim KURULU @modelcontextprotocol/sdk 1.32.2 (v1.x hattı,
 * LATEST_PROTOCOL_VERSION 2025-11-25) ile yazılmıştır — npm install yasağı
 * nedeniyle sürüm yükseltmesi yapılmamıştır (K-009, wiki/decisions.md:35).
 *
 * Kırmızı çizgiler (TŞ §10.1):
 * - stdout YALNIZCA MCP stdio protokol trafiği; tüm loglar stderr.
 * - Bu paket parser/analysis detayı içermez; workspace/indexing/graph
 *   uygulama servislerini tüketir (wiki/architecture.md bağımlılık sınırı 3).
 * - Envelope hata kodları sabittir (TŞ §10.1 + ÜÇ proje uzantısı:
 *   INVALID_ARGUMENT + EVIDENCE_NOT_FOUND (K-008) ve SYMBOL_NOT_FOUND
 *   (sprint-2 B5 get_symbol_context) — bkz. errors.ts başlığı. Sprint-3 C8'in
 *   guard/export/git-revision araçları YENİ uzantı kodu basmaz: POLICY_INVALID,
 *   INVALID_REVISION ve EXPORT_NOT_ALLOWED TŞ §10.1 sabit listesinin
 *   üyeleridir ve bu dilimde ilk kez kullanıldılar (takım denetimi bulgusu).
 *   ADR durumu (wiki/decisions.md): INVALID_ARGUMENT + EVIDENCE_NOT_FOUND
 *   K-008 ile, SYMBOL_NOT_FOUND ise K-011 (wiki/decisions.md:37) ile karara
 *   bağlanmıştır).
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
