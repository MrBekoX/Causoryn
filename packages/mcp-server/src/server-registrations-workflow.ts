import { z } from "zod";

import type { CausorynContext } from "./context.js";
import { envelopeOutputSchema } from "./envelope.js";
import { CausorynToolError } from "./errors.js";
import {
  AnalyzeImpactToolInputSchema,
  ArchitectureTimelineToolInputSchema,
  CheckArchitectureToolInputSchema,
  CheckContractsToolInputSchema,
  CompareArchitectureToolInputSchema,
  ContractsToolInputSchema,
  DeriveTestPlanToolInputSchema,
  DetectContractDriftToolInputSchema,
  ExportDocumentationCoreInputSchema,
  ObservedTestRunToolInputSchema,
  PreflightChangeCoreInputSchema,
  PreflightChangeToolInputSchema,
  VerifyChangeCoreInputSchema,
  VerifyChangeToolInputSchema,
  WikiBuildToolInputSchema,
  WikiDiffToolInputSchema,
  WikiGetLinksToolInputSchema,
  WikiGetPageToolInputSchema,
  WikiGetTreeToolInputSchema,
  WikiGetVersionsToolInputSchema,
  WikiSearchToolInputSchema,
} from "./schemas.js";
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  type ToolRegistration,
} from "./server-types.js";
import {
  CheckContractsDataSchema,
  checkContracts,
  DetectContractDriftDataSchema,
  detectContractDriftTool,
} from "./tools/contracts/index.js";
import {
  ExportDocumentationDataSchema,
  ExportDocumentationInputSchema,
  exportDocumentationTool,
} from "./tools/export/index.js";
import {
  ArchitectureTimelineDataSchema,
  architectureTimeline,
  CompareArchitectureDataSchema,
  compareArchitecture,
} from "./tools/history/index.js";
import {
  AnalyzeImpactDataSchema,
  analyzeImpactTool,
  DeriveTestPlanDataSchema,
  deriveTestPlan,
  PreflightChangeDataSchema,
  preflightChange,
} from "./tools/preflight/index.js";
import {
  classifyPreflightShape,
  guardContractsParams,
  guardPreflightParams,
} from "./tools/shared/cross-mode-guards.js";
import { assertSupportedLanguageFilter } from "./tools/shared/language-filter.js";
import { requireAuthorizedWorkspace } from "./tools/shared/service-deps.js";
import {
  CheckArchitectureDataSchema,
  checkArchitecture,
  VerifyChangeDataSchema,
  verifyChangeTool,
} from "./tools/verify/index.js";
import {
  WikiBuildDataSchema,
  wikiBuild,
  WikiDiffDataSchema,
  wikiDiff,
  WikiGetLinksDataSchema,
  wikiGetLinks,
  WikiGetPageDataSchema,
  wikiGetPage,
  WikiGetTreeDataSchema,
  wikiGetTree,
  WikiGetVersionsDataSchema,
  wikiGetVersions,
  WikiSearchDataSchema,
  wikiSearch,
} from "./tools/wiki/index.js";

const PreflightConsolidatedDataSchema = z.union([
  PreflightChangeDataSchema,
  AnalyzeImpactDataSchema,
  DeriveTestPlanDataSchema,
]);

const ContractsConsolidatedDataSchema = z.union([
  CheckContractsDataSchema,
  DetectContractDriftDataSchema,
]);

export function buildWorkflowExtensionRegistrations(
  context: CausorynContext,
  options: { readonly isFullProfile: boolean },
): ToolRegistration[] {
  return [
    {
      name: "causoryn_analyze_impact",
      title: "Impact Analysis",
      description:
        "Compute bounded reverse-dependency impact paths from target symbols with separate certainty and edge resolution labels.",
      inputSchema: AnalyzeImpactToolInputSchema,
      outputSchema: envelopeOutputSchema(AnalyzeImpactDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        analyzeImpactTool(context, requestId, args as z.infer<typeof AnalyzeImpactToolInputSchema>),
    },
    {
      name: "causoryn_check_architecture",
      title: "Architecture Guard",
      description:
        "Evaluate .causoryn/architecture.rules.yaml rules (cycle and forbidden-dependency checks) and optional baseline suppressions on the published snapshot.",
      inputSchema: CheckArchitectureToolInputSchema,
      outputSchema: envelopeOutputSchema(CheckArchitectureDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: async (requestId, args) =>
        checkArchitecture(context, requestId, args as z.infer<typeof CheckArchitectureToolInputSchema>),
    },
    {
      name: "causoryn_compare_architecture",
      title: "Architecture Diff",
      description:
        "Compare two git refs or working-tree architecture snapshots for added, removed, changed, renamed symbols and API surface changes. Never modifies the workspace or git state; commits analyzed from their git objects are cached under the data root.",
      inputSchema: CompareArchitectureToolInputSchema,
      outputSchema: envelopeOutputSchema(CompareArchitectureDataSchema),
      annotations: WRITE_TOOL_ANNOTATIONS,
      handler: async (requestId, args) =>
        compareArchitecture(
          context,
          requestId,
          args as z.infer<typeof CompareArchitectureToolInputSchema>,
        ),
    },
    {
      name: "causoryn_export_documentation",
      title: "Export Documentation",
      description:
        'Export snapshot to outputDir (json|markdown|mermaid|html|snapshot); view: architecture, interactive (offline HTML, causoryn-architecture-interactive.html), or full. LLM-free: (1) format:"json" view:"architecture" for architectureSummary.moduleIds, (2) annotations + format:"html" view:"interactive" (see architecture-blueprint skill), or omit annotations.',
      inputSchema: options.isFullProfile
        ? ExportDocumentationInputSchema
        : ExportDocumentationCoreInputSchema,
      outputSchema: envelopeOutputSchema(ExportDocumentationDataSchema),
      annotations: WRITE_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        exportDocumentationTool(
          context,
          requestId,
          args as z.infer<typeof ExportDocumentationInputSchema>,
        ),
    },
    {
      name: "causoryn_preflight_change",
      title: "Preflight Change",
      description:
        "Generate a read-only preflight manifest with impact candidates and derived test plans; narrow via include: ['impact', 'test-plan'].",
      inputSchema: options.isFullProfile
        ? PreflightChangeToolInputSchema
        : PreflightChangeCoreInputSchema,
      outputSchema: envelopeOutputSchema(PreflightConsolidatedDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: async (requestId, args) => {
        const parsed = args as z.infer<typeof PreflightChangeToolInputSchema>;
        const include = parsed.include;
        const shape = classifyPreflightShape(parsed);
        guardPreflightParams(parsed, shape);
        if (shape === "test-plan-only" && parsed.preflightId !== undefined) {
          return deriveTestPlan(context, requestId, {
            ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
            preflightId: parsed.preflightId,
            ...(parsed.maxDepth === undefined ? {} : { maxDepth: parsed.maxDepth }),
            ...(parsed.maxCandidates === undefined ? {} : { maxCandidates: parsed.maxCandidates }),
          });
        }
        if (shape === "impact-only" && parsed.targetSymbols !== undefined) {
          return analyzeImpactTool(context, requestId, {
            ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
            targets: parsed.targetSymbols,
            ...(parsed.maxDepth === undefined ? {} : { depth: parsed.maxDepth }),
            ...(parsed.maxPaths === undefined ? {} : { maxPaths: parsed.maxPaths }),
            ...(parsed.maxNodes === undefined ? {} : { maxNodes: parsed.maxNodes }),
            ...(parsed.edgeKinds === undefined ? {} : { edgeKinds: parsed.edgeKinds }),
          });
        }
        if (parsed.intent === undefined && include === undefined) {
          throw new CausorynToolError(
            "INVALID_ARGUMENT",
            "intent is required for preflight change analysis (or pass include=['impact'|'test-plan'])",
          );
        }
        const effectiveIncludeTestPlan =
          include !== undefined ? include.includes("test-plan") : parsed.includeTestPlan;
        return preflightChange(context, requestId, {
          ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
          intent: parsed.intent ?? "change-analysis",
          ...(parsed.targetSymbols === undefined ? {} : { targetSymbols: parsed.targetSymbols }),
          ...(parsed.targetFiles === undefined ? {} : { targetFiles: parsed.targetFiles }),
          ...(parsed.baseSnapshot === undefined ? {} : { baseSnapshot: parsed.baseSnapshot }),
          ...(parsed.includeContracts === undefined
            ? {}
            : { includeContracts: parsed.includeContracts }),
          ...(effectiveIncludeTestPlan === undefined
            ? {}
            : { includeTestPlan: effectiveIncludeTestPlan }),
          ...(parsed.maxDepth === undefined ? {} : { maxDepth: parsed.maxDepth }),
          ...(parsed.maxPaths === undefined ? {} : { maxPaths: parsed.maxPaths }),
          ...(parsed.maxNodes === undefined ? {} : { maxNodes: parsed.maxNodes }),
          ...(parsed.maxDisambiguationCandidates === undefined
            ? {}
            : { maxDisambiguationCandidates: parsed.maxDisambiguationCandidates }),
          ...(parsed.coverageReports === undefined ? {} : { coverageReports: parsed.coverageReports }),
        });
      },
    },
    {
      name: "causoryn_contracts",
      title: "Contract Compatibility & Drift",
      description:
        "Check contract spec pairs for breaking/risk/safe compatibility (action='check', default) or detect drift with producer/consumer impact (action='drift').",
      inputSchema: ContractsToolInputSchema,
      outputSchema: envelopeOutputSchema(ContractsConsolidatedDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) => {
        const parsed = args as z.infer<typeof ContractsToolInputSchema>;
        guardContractsParams(parsed);
        if (parsed.action === "drift") {
          if (parsed.base === undefined || parsed.target === undefined) {
            throw new CausorynToolError(
              "INVALID_ARGUMENT",
              "base and target spec file arrays are required when action is 'drift'",
            );
          }
          return detectContractDriftTool(context, requestId, {
            ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
            base: parsed.base,
            target: parsed.target,
            ...(parsed.scope === undefined ? {} : { scope: parsed.scope }),
            ...(parsed.anchorFiles === undefined ? {} : { anchorFiles: parsed.anchorFiles }),
          });
        }
        if (parsed.contracts === undefined) {
          throw new CausorynToolError(
            "INVALID_ARGUMENT",
            "contracts array is required when action is 'check'",
          );
        }
        return checkContracts(context, requestId, {
          ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
          contracts: parsed.contracts,
          ...(parsed.snapshotId === undefined ? {} : { snapshotId: parsed.snapshotId }),
        });
      },
    },
    {
      name: "causoryn_check_contracts",
      title: "Check Contracts",
      description:
        "Evaluate OpenAPI, AsyncAPI, JSON Schema, SQL, or Protobuf spec version pairs for backward-safe, risk, breaking_candidate, or unknown compatibility.",
      inputSchema: CheckContractsToolInputSchema,
      outputSchema: envelopeOutputSchema(CheckContractsDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        checkContracts(context, requestId, args as z.infer<typeof CheckContractsToolInputSchema>),
    },
    {
      name: "causoryn_detect_contract_drift",
      title: "Detect Contract Drift",
      description:
        "Detect contract drift between base and target specs, map producer/consumer edges from anchorFiles, and report unconsumed changes.",
      inputSchema: DetectContractDriftToolInputSchema,
      outputSchema: envelopeOutputSchema(DetectContractDriftDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        detectContractDriftTool(
          context,
          requestId,
          args as z.infer<typeof DetectContractDriftToolInputSchema>,
        ),
    },
    {
      name: "causoryn_verify_change",
      title: "Verify Changes",
      description:
        "Verify working-tree changes read-only against a preflightId or baseSnapshot across architecture rules, graph-diff, and test-plan checks without running tests.",
      inputSchema: options.isFullProfile
        ? VerifyChangeToolInputSchema
        : VerifyChangeCoreInputSchema,
      outputSchema: envelopeOutputSchema(VerifyChangeDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) => {
        const raw = args as z.infer<typeof VerifyChangeCoreInputSchema>;
        let validatedObservedTestRun: z.infer<typeof ObservedTestRunToolInputSchema> | undefined;
        if (raw.observedTestRun !== undefined) {
          const check = ObservedTestRunToolInputSchema.safeParse(raw.observedTestRun);
          if (!check.success) {
            throw new CausorynToolError(
              "INVALID_ARGUMENT",
              `Invalid observedTestRun: ${check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
            );
          }
          validatedObservedTestRun = check.data;
        }
        const parsed: z.infer<typeof VerifyChangeToolInputSchema> = {
          ...(raw.workspaceId === undefined ? {} : { workspaceId: raw.workspaceId }),
          ...(raw.preflightId === undefined ? {} : { preflightId: raw.preflightId }),
          ...(raw.baseSnapshot === undefined ? {} : { baseSnapshot: raw.baseSnapshot }),
          ...(raw.baseRef === undefined ? {} : { baseRef: raw.baseRef }),
          ...(raw.targetRevision === undefined ? {} : { targetRevision: raw.targetRevision }),
          ...(raw.checks === undefined ? {} : { checks: raw.checks }),
          ...(validatedObservedTestRun === undefined
            ? {}
            : { observedTestRun: validatedObservedTestRun }),
        };
        if (
          parsed.preflightId === undefined &&
          parsed.baseSnapshot === undefined &&
          parsed.checks !== undefined &&
          parsed.checks.length === 1 &&
          parsed.checks[0] === "architecture"
        ) {
          const workspaceId = parsed.workspaceId ?? context.config.workspaceId;
          requireAuthorizedWorkspace(context, workspaceId);
          const latest = context.repository.getLatestPublished(workspaceId);
          if (latest === undefined) {
            throw new CausorynToolError(
              "INDEX_NOT_READY",
              `No published snapshot available for workspace: ${workspaceId}`,
            );
          }
          return verifyChangeTool(context, requestId, {
            ...parsed,
            baseSnapshot: latest.snapshot.meta.id,
          });
        }
        return verifyChangeTool(context, requestId, parsed);
      },
    },
    {
      name: "causoryn_derive_test_plan",
      title: "Derive Test Plan",
      description:
        "Derive deterministic test candidates from a changeSet or preflightId using TESTS edges, call-site chains, and naming heuristics without executing tests.",
      inputSchema: DeriveTestPlanToolInputSchema,
      outputSchema: envelopeOutputSchema(DeriveTestPlanDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        deriveTestPlan(context, requestId, args as z.infer<typeof DeriveTestPlanToolInputSchema>),
    },
    {
      name: "causoryn_architecture_timeline",
      title: "Architecture Timeline",
      description:
        "Build a sampled architecture evolution timeline and per-metric rule violation trends across explicit git refs or a bounded history range. Never modifies the workspace or git state; commits analyzed from their git objects are cached under the data root.",
      inputSchema: ArchitectureTimelineToolInputSchema,
      outputSchema: envelopeOutputSchema(ArchitectureTimelineDataSchema),
      annotations: WRITE_TOOL_ANNOTATIONS,
      handler: async (requestId, args) =>
        architectureTimeline(
          context,
          requestId,
          args as z.infer<typeof ArchitectureTimelineToolInputSchema>,
        ),
    },
    {
      name: "causoryn_wiki_build",
      title: "Build Living Wiki",
      description:
        "Generate and atomically publish a deterministic WikiSnapshot into the configured wiki SQLite data store (full or incremental mode).",
      inputSchema: WikiBuildToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiBuildDataSchema),
      annotations: WRITE_TOOL_ANNOTATIONS,
      handler: async (requestId, args) =>
        wikiBuild(context, requestId, args as z.infer<typeof WikiBuildToolInputSchema>),
    },
    {
      name: "causoryn_wiki_get_tree",
      title: "Wiki Page Tree",
      description:
        "Read the hierarchical wiki page tree with coverage, freshness, child counts, depth cap, and cursor pagination.",
      inputSchema: WikiGetTreeToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiGetTreeDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        wikiGetTree(context, requestId, args as z.infer<typeof WikiGetTreeToolInputSchema>),
    },
    {
      name: "causoryn_wiki_get_page",
      title: "Wiki Page",
      description:
        "Read a single generated wiki page with section filtering, evidence provenance, source references, and cursor pagination.",
      inputSchema: WikiGetPageToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiGetPageDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        wikiGetPage(context, requestId, args as z.infer<typeof WikiGetPageToolInputSchema>),
    },
    {
      name: "causoryn_wiki_search",
      title: "Wiki Search",
      description:
        "Search generated wiki pages using escaped multi-field FTS5 ranking with matched fields, evidence IDs, and cursor pagination.",
      inputSchema: WikiSearchToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiSearchDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) => {
        const parsed = args as z.infer<typeof WikiSearchToolInputSchema>;
        assertSupportedLanguageFilter(parsed.language);
        return wikiSearch(context, requestId, parsed);
      },
    },
    {
      name: "causoryn_wiki_get_links",
      title: "Wiki Page Links",
      description:
        "Inspect outgoing and incoming wiki links with resolution, evidence references, and broken-link diagnostics.",
      inputSchema: WikiGetLinksToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiGetLinksDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        wikiGetLinks(context, requestId, args as z.infer<typeof WikiGetLinksToolInputSchema>),
    },
    {
      name: "causoryn_wiki_get_versions",
      title: "Wiki Versions",
      description:
        "List available published WikiSnapshot revisions or page versions and resolve optional git refs read-only.",
      inputSchema: WikiGetVersionsToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiGetVersionsDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: async (requestId, args) =>
        wikiGetVersions(
          context,
          requestId,
          args as z.infer<typeof WikiGetVersionsToolInputSchema>,
        ),
    },
    {
      name: "causoryn_wiki_diff",
      title: "Wiki Diff",
      description:
        "Diff two published WikiSnapshots for added/removed pages, changed sections, link deltas, coverage deltas, and contract changes.",
      inputSchema: WikiDiffToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiDiffDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        wikiDiff(context, requestId, args as z.infer<typeof WikiDiffToolInputSchema>),
    },
  ];
}
