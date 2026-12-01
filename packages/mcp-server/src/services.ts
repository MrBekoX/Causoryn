/**
 * ApplicationService facade composing the vertical MCP tool slices under
 * `src/tools/{status,discover,preflight,verify,contracts,wiki,history,export}/`.
 */

export type {
  ServiceDeps,
  VerificationServiceDeps,
} from "./tools/shared/service-deps.js";
export {
  indexingErrorToToolError,
  requireAuthorizedWorkspace,
  requireSnapshot,
} from "./tools/shared/service-deps.js";
export {
  coverageOf,
  envelopeStatusOf,
  staleWarningOf,
} from "./tools/shared/coverage.js";
export {
  AmbiguityDataSchema,
  EvidenceChainContextRefSchema,
  EvidenceRecordSchema,
  EvidenceSpanSchema,
  SymbolContextEdgeSchema,
  SymbolContextNodeSchema,
  resolveSymbolNode,
} from "./tools/shared/symbol-resolve.js";
export {
  GuardFindingSchema,
  graphErrorToToolError,
} from "./tools/shared/graph-errors.js";

export {
  CapabilitiesDataSchema,
  GetCapabilitiesInputSchema,
  IndexJobRecordSchema,
  IndexStatusDataSchema,
  IndexStatusInputSchema,
  LatestSnapshotSchema,
  RefreshIndexDataSchema,
  RefreshIndexInputSchema,
  WorkspaceSummaryDataSchema,
  WorkspaceSummaryInputSchema,
  getCapabilities,
  indexStatus,
  refreshIndex,
  workspaceSummary,
} from "./tools/status/index.js";

export {
  EvidenceChainSummarySchema,
  FindSymbolsDataSchema,
  FindSymbolsInputSchema,
  GenerateOnboardingDataSchema,
  GenerateOnboardingInputSchema,
  GetAgentContextDataSchema,
  GetAgentContextInputSchema,
  GetEvidenceDataSchema,
  GetEvidenceFindingSchema,
  GetEvidenceInputSchema,
  GetSymbolContextDataSchema,
  GetSymbolContextInputSchema,
  MapDataSchema,
  MapSystemInputSchema,
  TraceBusinessFlowDataSchema,
  TraceBusinessFlowInputSchema,
  TraceExecutionDataSchema,
  TraceExecutionInputSchema,
  TracePathEdgeSchema,
  TracePathSchema,
  findSymbols,
  generateOnboardingTool,
  getAgentContext,
  getEvidence,
  getSymbolContext,
  mapSystem,
  traceBusinessFlow,
  traceExecution,
} from "./tools/discover/index.js";

export {
  AnalyzeImpactDataSchema,
  AnalyzeImpactInputSchema,
  DIFFERENTIATION_TOOL_ERROR_CODES_USED,
  DeriveTestPlanDataSchema,
  DeriveTestPlanInputSchema,
  PreflightChangeDataSchema,
  PreflightChangeInputSchema,
  TestPlanDataSchema,
  analyzeImpactTool,
  deriveTestPlan,
  preflightChange,
  preflightErrorToToolError,
  testPlanIdOf,
} from "./tools/preflight/index.js";

export {
  CheckArchitectureDataSchema,
  CheckArchitectureInputSchema,
  VERIFICATION_TOOL_ERROR_CODES_USED,
  VerifyChangeDataSchema,
  VerifyChangeInputSchema,
  checkArchitecture,
  verificationErrorToToolError,
  verifyChangeTool,
} from "./tools/verify/index.js";

export {
  CheckContractsDataSchema,
  CheckContractsInputSchema,
  DIFFERENTIATION_TOOL_MAX_ITEMS,
  DetectContractDriftDataSchema,
  DetectContractDriftInputSchema,
  checkContracts,
  contractErrorToToolError,
  detectContractDriftTool,
} from "./tools/contracts/index.js";

export {
  WIKI_TOOL_DEFAULT_LIMIT,
  WIKI_TOOL_ERROR_CODES_USED,
  WIKI_TOOL_MAX_LIMIT,
  WikiBuildDataSchema,
  WikiBuildInputSchema,
  WikiContractChangeSchema,
  WikiDiffDataSchema,
  WikiDiffInputSchema,
  WikiGetLinksDataSchema,
  WikiGetLinksInputSchema,
  WikiGetPageDataSchema,
  WikiGetPageInputSchema,
  WikiGetTreeDataSchema,
  WikiGetTreeInputSchema,
  WikiGetVersionsDataSchema,
  WikiGetVersionsInputSchema,
  WikiSearchDataSchema,
  WikiSearchInputSchema,
  WikiTreeNodeSchema,
  WikiVersionEntrySchema,
  wikiBuild,
  wikiDiff,
  wikiErrorToToolError,
  wikiGetLinks,
  wikiGetPage,
  wikiGetTree,
  wikiGetVersions,
  wikiSearch,
} from "./tools/wiki/index.js";

export {
  ArchitectureTimelineDataSchema,
  ArchitectureTimelineInputSchema,
  CompareArchitectureDataSchema,
  CompareArchitectureInputSchema,
  architectureTimeline,
  compareArchitecture,
} from "./tools/history/index.js";

export {
  ExportDocumentationDataSchema,
  ExportDocumentationInputSchema,
  exportDocumentationTool,
} from "./tools/export/index.js";
