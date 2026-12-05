import { NODE_KINDS } from "@causoryn/domain";
import { z } from "zod";

import type { CausorynContext } from "./context.js";
import { buildEnvelope, envelopeOutputSchema, type Envelope } from "./envelope.js";
import { CausorynToolError } from "./errors.js";
import {
  FindSymbolsToolInputSchema,
  GenerateOnboardingToolInputSchema,
  GetAgentContextToolInputSchema,
  GetCapabilitiesToolInputSchema,
  GetEvidenceToolInputSchema,
  GetSymbolContextToolInputSchema,
  IndexStatusToolInputSchema,
  MapSystemToolInputSchema,
  RefreshIndexToolInputSchema,
  StatusToolInputSchema,
  TraceBusinessFlowToolInputSchema,
  TraceExecutionToolInputSchema,
  TraceToolInputSchema,
  WorkspaceSummaryToolInputSchema,
} from "./schemas.js";
import {
  activeIndexingJobOf,
  DEFAULT_INDEX_RETRY_AFTER_MS,
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  type ToolRegistration,
} from "./server-types.js";
import {
  FindSymbolsDataSchema,
  findSymbols,
  GenerateOnboardingDataSchema,
  generateOnboardingTool,
  GetAgentContextDataSchema,
  getAgentContext,
  GetEvidenceDataSchema,
  getEvidence,
  GetSymbolContextDataSchema,
  getSymbolContext,
  MapDataSchema,
  mapSystem,
  TraceBusinessFlowDataSchema,
  traceBusinessFlow,
  TraceExecutionDataSchema,
  traceExecution,
} from "./tools/discover/index.js";
import {
  guardMapSystemParams,
  guardStatusParams,
  guardTraceParams,
} from "./tools/shared/cross-mode-guards.js";
import { requireAuthorizedWorkspace } from "./tools/shared/service-deps.js";
import { AmbiguityDataSchema } from "./tools/shared/symbol-resolve.js";
import {
  CapabilitiesDataSchema,
  getCapabilities,
  IndexStatusDataSchema,
  indexStatus,
  RefreshIndexDataSchema,
  refreshIndex,
  WorkspaceSummaryDataSchema,
  workspaceSummary,
} from "./tools/status/index.js";
import { LiveWatchStatusSchema, liveWatchField } from "./tools/status/live-watch-schema.js";

const StatusInspectDataSchema = z.strictObject({
  capabilities: CapabilitiesDataSchema,
  authorized: z.boolean(),
  indexing: z.boolean(),
  retryAfterMs: z.number().int().positive().optional(),
  index: IndexStatusDataSchema,
  summary: WorkspaceSummaryDataSchema.nullable(),
  liveWatch: LiveWatchStatusSchema.optional(),
});

const StatusToolDataSchema = z.union([StatusInspectDataSchema, RefreshIndexDataSchema]);

const MapSystemConsolidatedDataSchema = z.union([MapDataSchema, GenerateOnboardingDataSchema]);

const TraceConsolidatedDataSchema = z.union([
  AmbiguityDataSchema,
  TraceExecutionDataSchema,
  TraceBusinessFlowDataSchema,
]);

function runStatusTool(
  context: CausorynContext,
  requestId: string,
  input: z.infer<typeof StatusToolInputSchema>,
  activeToolNames: readonly string[],
): Envelope {
  if (input.action === "refresh") {
    return refreshIndex(context, requestId, {
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      mode: input.mode ?? "incremental",
    });
  }

  const capEnvelope = getCapabilities(
    context,
    requestId,
    { ...(input.workspace === undefined ? {} : { workspace: input.workspace }) },
    activeToolNames,
  );
  const capabilities = capEnvelope.data as z.infer<typeof CapabilitiesDataSchema>;

  const targetWorkspaceId = input.workspaceId ?? context.config.workspaceId;
  if (context.config.allowRoots.length === 0 && input.workspaceId === undefined) {
    return buildEnvelope({
      requestId,
      workspaceId: targetWorkspaceId,
      snapshotId: null,
      status: "ok",
      coverage: null,
      warnings: [
        "No workspace root is authorized yet; configure --root, --allow-cwd, MCP roots/list, or allowRoots in CAUSORYN_CONFIG.",
        ...(context.startupWarnings ?? []),
      ],
      data: {
        capabilities,
        authorized: false,
        indexing: false,
        index: {
          workspaceId: targetWorkspaceId,
          jobId: null,
          job: null,
          latestSnapshot: null,
        },
        summary: null,
        ...liveWatchField(context),
      },
    });
  }

  requireAuthorizedWorkspace(context, targetWorkspaceId);
  const idxEnvelope = indexStatus(context, requestId, {
    workspaceId: targetWorkspaceId,
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
  });
  const idxData = idxEnvelope.data as z.infer<typeof IndexStatusDataSchema>;
  const activeJob = activeIndexingJobOf(context);
  const summaryEnvelope =
    idxData.latestSnapshot !== null
      ? workspaceSummary(context, requestId, { workspaceId: targetWorkspaceId })
      : null;
  const summaryData =
    summaryEnvelope === null
      ? null
      : (summaryEnvelope.data as z.infer<typeof WorkspaceSummaryDataSchema>);

  const status: "ok" | "partial" =
    summaryData === null && activeJob !== null
      ? "partial"
      : idxEnvelope.status === "partial"
        ? "partial"
        : "ok";

  return buildEnvelope({
    requestId,
    workspaceId: targetWorkspaceId,
    snapshotId: idxEnvelope.snapshotId,
    status,
    coverage: idxEnvelope.coverage,
    warnings: [...idxEnvelope.warnings, ...(context.startupWarnings ?? [])],
    data: {
      capabilities,
      authorized: true,
      indexing: activeJob !== null,
      ...(activeJob !== null && summaryData === null
        ? { retryAfterMs: DEFAULT_INDEX_RETRY_AFTER_MS }
        : {}),
      index: idxData,
      summary: summaryData,
      ...liveWatchField(context),
    },
  });
}

export function buildCoreDiscoveryRegistrations(
  context: CausorynContext,
  options: { readonly activeToolNames: readonly string[] },
): ToolRegistration[] {
  return [
    {
      name: "causoryn_status",
      title: "Workspace Status & Refresh",
      description:
        "Inspect capabilities, workspace summary, coverage tiers, and index job progress (action='inspect', default), or queue a re-index job (action='refresh').",
      inputSchema: StatusToolInputSchema,
      outputSchema: envelopeOutputSchema(StatusToolDataSchema),
      annotations: WRITE_TOOL_ANNOTATIONS,
      handler: (requestId, args) => {
        guardStatusParams(args as Record<string, unknown>);
        return runStatusTool(
          context,
          requestId,
          args as z.infer<typeof StatusToolInputSchema>,
          options.activeToolNames,
        );
      },
    },
    {
      name: "causoryn_get_capabilities",
      title: "Server Capabilities",
      description:
        "Return supported language adapters, coverage tiers, server limits, protocol revision, and tool names without requiring a snapshot.",
      inputSchema: GetCapabilitiesToolInputSchema,
      outputSchema: envelopeOutputSchema(CapabilitiesDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        getCapabilities(
          context,
          requestId,
          args as z.infer<typeof GetCapabilitiesToolInputSchema>,
          options.activeToolNames,
        ),
    },
    {
      name: "causoryn_workspace_summary",
      title: "Workspace Summary",
      description:
        "Return project file counts, languages, frameworks, entrypoints, and edge resolution breakdown from the published snapshot.",
      inputSchema: WorkspaceSummaryToolInputSchema,
      outputSchema: envelopeOutputSchema(WorkspaceSummaryDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        workspaceSummary(context, requestId, args as z.infer<typeof WorkspaceSummaryToolInputSchema>),
    },
    {
      name: "causoryn_index_status",
      title: "Index Status",
      description:
        "Report the latest published snapshot, staleness flag, and background indexing job progress or diagnostics.",
      inputSchema: IndexStatusToolInputSchema,
      outputSchema: envelopeOutputSchema(IndexStatusDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        indexStatus(context, requestId, args as z.infer<typeof IndexStatusToolInputSchema>),
    },
    {
      name: "causoryn_refresh_index",
      title: "Refresh Index",
      description:
        "Queue a background full or incremental snapshot build and return its jobId immediately; writes only to Causoryn's own data store.",
      inputSchema: RefreshIndexToolInputSchema,
      outputSchema: envelopeOutputSchema(RefreshIndexDataSchema),
      annotations: WRITE_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        refreshIndex(context, requestId, args as z.infer<typeof RefreshIndexToolInputSchema>),
    },
    {
      name: "causoryn_map_system",
      title: "Architecture Map",
      description:
        "Return a paginated L0-L3 graph map, or profile='onboarding' for entrypoints, central modules, learning order, and risks.",
      inputSchema: MapSystemToolInputSchema,
      outputSchema: envelopeOutputSchema(MapSystemConsolidatedDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) => {
        guardMapSystemParams(args as Record<string, unknown>);
        const parsed = args as z.infer<typeof MapSystemToolInputSchema>;
        if (parsed.profile === "onboarding") {
          let validatedLimits:
            | {
                readonly entryPointLimit?: number;
                readonly topModuleCount?: number;
                readonly maxLearningSteps?: number;
                readonly maxCriticalFlows?: number;
              }
            | undefined;
          if (parsed.limits !== undefined) {
            const allowedLimitKeys = new Set([
              "entryPointLimit",
              "topModuleCount",
              "maxLearningSteps",
              "maxCriticalFlows",
            ]);
            for (const key of Object.keys(parsed.limits)) {
              if (!allowedLimitKeys.has(key)) {
                throw new CausorynToolError(
                  "INVALID_ARGUMENT",
                  `Unknown onboarding limit key: ${key}`,
                );
              }
            }
            validatedLimits = {
              ...(parsed.limits["entryPointLimit"] === undefined
                ? {}
                : { entryPointLimit: parsed.limits["entryPointLimit"] }),
              ...(parsed.limits["topModuleCount"] === undefined
                ? {}
                : { topModuleCount: parsed.limits["topModuleCount"] }),
              ...(parsed.limits["maxLearningSteps"] === undefined
                ? {}
                : { maxLearningSteps: parsed.limits["maxLearningSteps"] }),
              ...(parsed.limits["maxCriticalFlows"] === undefined
                ? {}
                : { maxCriticalFlows: parsed.limits["maxCriticalFlows"] }),
            };
          }
          return generateOnboardingTool(context, requestId, {
            ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
            audience: parsed.audience ?? "maintainer",
            ...(validatedLimits === undefined ? {} : { limits: validatedLimits }),
          });
        }
        let validatedFilters:
          | {
              readonly kinds?: z.infer<typeof FindSymbolsToolInputSchema>["kind"][];
              readonly pathPrefix?: string;
            }
          | undefined;
        if (parsed.filters !== undefined) {
          if (parsed.filters.kinds !== undefined) {
            const nodeKindSet = new Set<string>(NODE_KINDS);
            const invalidKinds = parsed.filters.kinds.filter((k) => !nodeKindSet.has(k));
            if (invalidKinds.length > 0) {
              throw new CausorynToolError(
                "INVALID_ARGUMENT",
                `Invalid node kind(s) in filters.kinds: ${invalidKinds.join(", ")}`,
              );
            }
          }
          validatedFilters = {
            ...(parsed.filters.kinds === undefined
              ? {}
              : {
                  kinds: parsed.filters.kinds as z.infer<typeof FindSymbolsToolInputSchema>["kind"][],
                }),
            ...(parsed.filters.pathPrefix === undefined
              ? {}
              : { pathPrefix: parsed.filters.pathPrefix }),
          };
        }
        return mapSystem(context, requestId, {
          ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
          ...(parsed.level === undefined ? {} : { level: parsed.level }),
          ...(validatedFilters === undefined
            ? {}
            : {
                filters: {
                  ...(validatedFilters.kinds === undefined
                    ? {}
                    : { kinds: validatedFilters.kinds as (typeof NODE_KINDS)[number][] }),
                  ...(validatedFilters.pathPrefix === undefined
                    ? {}
                    : { pathPrefix: validatedFilters.pathPrefix }),
                },
              }),
          ...(parsed.maxNodes === undefined ? {} : { maxNodes: parsed.maxNodes }),
          ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
        });
      },
    },
    {
      name: "causoryn_find_symbols",
      title: "Find Symbols",
      description:
        "Search qualified symbol names by exact, prefix, or substring match, with optional kind filter and candidates.",
      inputSchema: FindSymbolsToolInputSchema,
      outputSchema: envelopeOutputSchema(AmbiguityDataSchema.or(FindSymbolsDataSchema)),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        findSymbols(context, requestId, args as z.infer<typeof FindSymbolsToolInputSchema>),
    },
    {
      name: "causoryn_get_symbol_context",
      title: "Symbol Context",
      description:
        "Return a symbol node, bounded neighbor edges filtered by edgeKinds, and source-span evidence.",
      inputSchema: GetSymbolContextToolInputSchema,
      outputSchema: envelopeOutputSchema(AmbiguityDataSchema.or(GetSymbolContextDataSchema)),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        getSymbolContext(context, requestId, args as z.infer<typeof GetSymbolContextToolInputSchema>),
    },
    {
      name: "causoryn_trace",
      title: "Execution & Business Flow Trace",
      description:
        "Trace call paths (mode='execution', default) or cross-component request/event/contract flows (mode='business-flow') with per-edge resolution and evidence.",
      inputSchema: TraceToolInputSchema,
      outputSchema: envelopeOutputSchema(TraceConsolidatedDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) => {
        guardTraceParams(args as Record<string, unknown>);
        const parsed = args as z.infer<typeof TraceToolInputSchema>;
        const target = parsed.entrypoint ?? parsed.flowSeed;
        if (target === undefined) {
          throw new CausorynToolError(
            "INVALID_ARGUMENT",
            "Provide entrypoint (or flowSeed) with a node ID, qualified symbol name, or endpoint.",
          );
        }
        if (parsed.mode === "business-flow") {
          return traceBusinessFlow(context, requestId, {
            ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
            flowSeed: target,
            ...(parsed.boundaries === undefined ? {} : { boundaries: parsed.boundaries }),
            ...(parsed.maxHops === undefined ? {} : { maxHops: parsed.maxHops }),
            ...(parsed.maxFlows === undefined ? {} : { maxFlows: parsed.maxFlows }),
            ...(parsed.maxNodes === undefined ? {} : { maxNodes: parsed.maxNodes }),
          });
        }
        return traceExecution(context, requestId, {
          ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
          entrypoint: target,
          ...(parsed.maxDepth === undefined ? {} : { maxDepth: parsed.maxDepth }),
          ...(parsed.maxPaths === undefined ? {} : { maxPaths: parsed.maxPaths }),
        });
      },
    },
    {
      name: "causoryn_trace_execution",
      title: "Execution Flow Trace",
      description:
        "Trace bounded CALLS and ROUTES_TO call paths from an endpoint or symbol with explicit verified, heuristic, and unresolved labels.",
      inputSchema: TraceExecutionToolInputSchema,
      outputSchema: envelopeOutputSchema(AmbiguityDataSchema.or(TraceExecutionDataSchema)),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        traceExecution(context, requestId, args as z.infer<typeof TraceExecutionToolInputSchema>),
    },
    {
      name: "causoryn_trace_business_flow",
      title: "Business Flow Trace",
      description:
        "Trace cross-component request, event, and contract flows from a seed symbol, reporting discontinuities honestly as gap segments.",
      inputSchema: TraceBusinessFlowToolInputSchema,
      outputSchema: envelopeOutputSchema(TraceBusinessFlowDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        traceBusinessFlow(
          context,
          requestId,
          args as z.infer<typeof TraceBusinessFlowToolInputSchema>,
        ),
    },
    {
      name: "causoryn_get_agent_context",
      title: "Agent Context Search",
      description:
        "Rank symbols and files using exact-symbol, graph-proximity, contract, freshness, and full-text signals within tokenBudget.",
      inputSchema: GetAgentContextToolInputSchema,
      outputSchema: envelopeOutputSchema(GetAgentContextDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        getAgentContext(context, requestId, args as z.infer<typeof GetAgentContextToolInputSchema>),
    },
    {
      name: "causoryn_generate_onboarding",
      title: "Onboarding Report",
      description:
        "Generate structured onboarding data (entrypoints, central modules, learning order, critical flows, tests, and risk areas) for a chosen audience.",
      inputSchema: GenerateOnboardingToolInputSchema,
      outputSchema: envelopeOutputSchema(GenerateOnboardingDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        generateOnboardingTool(
          context,
          requestId,
          args as z.infer<typeof GenerateOnboardingToolInputSchema>,
        ),
    },
    {
      name: "causoryn_get_evidence",
      title: "Evidence Provenance",
      description:
        "Retrieve deterministic evidence chain (source spans, contextRefs, partial/missingFields) for a node, edge, evidence, or finding ID (EVIDENCE_NOT_FOUND if missing).",
      inputSchema: GetEvidenceToolInputSchema,
      outputSchema: envelopeOutputSchema(GetEvidenceDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        getEvidence(context, requestId, args as z.infer<typeof GetEvidenceToolInputSchema>),
    },
  ];
}
