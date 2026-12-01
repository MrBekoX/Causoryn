import { z } from "zod";

import type {
  GraphNode,
  Resolution,
  SnapshotGraph,
} from "@causoryn/domain";

export function normalizePosixPath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized.charCodeAt(start) === 47) start += 1;
  while (end > start && normalized.charCodeAt(end - 1) === 47) end -= 1;
  return normalized.slice(start, end);
}

export const ARCHITECTURE_DEFAULT_MAX_MODULES = 32;
export const ARCHITECTURE_MIN_MODULES = 2;
export const ARCHITECTURE_MAX_MODULES = 100;

export const ArchitectureProjectionOptionsSchema = z
  .strictObject({
    maxModules: z
      .number()
      .int()
      .min(ARCHITECTURE_MIN_MODULES)
      .max(ARCHITECTURE_MAX_MODULES)
      .optional()
      .describe(
        `Maximum number of aggregated architecture modules (${ARCHITECTURE_MIN_MODULES}–${ARCHITECTURE_MAX_MODULES}, default ${ARCHITECTURE_DEFAULT_MAX_MODULES}).`,
      ),
    pathPrefix: z
      .string()
      .min(1)
      .max(260)
      .refine(
        (v) =>
          v.trim().length > 0 &&
          !v.includes("..") &&
          !v.includes("\0") &&
          normalizePosixPath(v).length > 0,
        {
          message: "pathPrefix must be a valid relative path prefix",
        },
      )
      .optional()
      .describe("Optional relative POSIX directory prefix to focus the architecture projection on a subsystem (e.g., 'src/api' or 'packages/domain')."),
    includeTests: z
      .boolean()
      .optional()
      .describe(
        "Include test files and test modules in the projected architecture graph (default true; set false to exclude test files and test modules).",
      ),
  })
  .describe("Optional deterministic projection settings for 'architecture' and 'interactive' views.");

export type ArchitectureProjectionOptions = z.infer<typeof ArchitectureProjectionOptionsSchema>;

export interface ProjectedSymbolRef {
  readonly nodeId: string;
  readonly kind: GraphNode["kind"];
  readonly qualifiedName: string;
  readonly relativePath?: string;
  readonly startLine?: number;
}

export interface ProjectedModuleCounts {
  readonly files: number;
  readonly classes: number;
  readonly interfaces: number;
  readonly functions: number;
  readonly methods: number;
  readonly endpoints: number;
  readonly handlers: number;
  readonly tests: number;
  readonly contracts: number;
  readonly totalSymbols: number;
}

export interface ProjectedModule {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly group: string;
  readonly primaryLanguage: string;
  readonly languages: readonly string[];
  readonly isTest: boolean;
  readonly layer: number;
  readonly counts: ProjectedModuleCounts;
  readonly fanIn: number;
  readonly fanOut: number;
  readonly internalEdges: number;
  readonly unresolvedEdges: number;
  readonly files: readonly string[];
  readonly keySymbols: readonly ProjectedSymbolRef[];
  readonly evidenceIds: readonly string[];
}

export interface ProjectedEdgeKindCount {
  readonly kind: string;
  readonly count: number;
}

export interface ProjectedResolutionCounts {
  readonly verified: number;
  readonly heuristic: number;
  readonly unresolved: number;
}

export interface ProjectedModuleEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly weight: number;
  readonly resolution: Resolution;
  readonly resolutionCounts: ProjectedResolutionCounts;
  readonly kinds: readonly ProjectedEdgeKindCount[];
  readonly isCycle: boolean;
  readonly evidenceIds: readonly string[];
}

export interface ProjectedCycle {
  readonly id: string;
  readonly moduleIds: readonly string[];
  readonly edgeCount: number;
}

export interface ProjectedEntrypoint {
  readonly nodeId: string;
  readonly kind: GraphNode["kind"];
  readonly qualifiedName: string;
  readonly moduleId: string;
  readonly language?: string;
  readonly relativePath?: string;
  readonly startLine?: number;
}

export interface ProjectedContract {
  readonly nodeId: string;
  readonly kind: GraphNode["kind"];
  readonly qualifiedName: string;
  readonly moduleId: string;
  readonly relativePath?: string;
  readonly startLine?: number;
}

export interface ProjectedFlowStep {
  readonly nodeId: string;
  readonly moduleId?: string;
  readonly kind: string;
  readonly qualifiedName: string;
  readonly depth: number;
}

export interface ProjectedFlow {
  readonly id: string;
  readonly entryNodeId: string;
  readonly entryModuleId?: string;
  readonly entryQualifiedName: string;
  readonly steps: readonly ProjectedFlowStep[];
}

export interface ExternalTargetSummary {
  readonly qualifiedName: string;
  readonly language?: string;
  readonly inboundEdgeCount: number;
}

export interface ExternalBoundarySummary {
  readonly nodeCount: number;
  readonly unresolvedEdgeCount: number;
  readonly topExternalTargets: readonly ExternalTargetSummary[];
}

export interface RiskHotspot {
  readonly moduleId: string;
  readonly label: string;
  readonly reason: "cycle" | "high-fan-in" | "high-fan-out" | "unresolved-edges";
  readonly score: number;
  readonly detail: string;
}

export interface ProjectedEvidenceRecord {
  readonly id: string;
  readonly kind: string;
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly rationale: string;
  readonly span?: {
    readonly relativePath: string;
    readonly startLine: number;
    readonly endLine: number;
  };
}

export interface ProjectedLanguageCount {
  readonly language: string;
  readonly fileCount: number;
  readonly nodeCount: number;
}

export interface ArchitectureSummaryStats {
  readonly totalRawNodes: number;
  readonly totalRawEdges: number;
  readonly totalRawEvidence: number;
  readonly analyzedFiles: number;
  readonly moduleCount: number;
  readonly moduleEdgeCount: number;
  readonly cycleCount: number;
  readonly entrypointCount: number;
  readonly contractCount: number;
  readonly flowCount: number;
  readonly resolutionCounts: ProjectedResolutionCounts;
  readonly languages: readonly ProjectedLanguageCount[];
  readonly maxModulesApplied: number;
  readonly pathPrefixApplied?: string;
}

export interface ArchitectureProjection {
  readonly meta: SnapshotGraph["meta"];
  readonly summary: ArchitectureSummaryStats;
  readonly modules: readonly ProjectedModule[];
  readonly edges: readonly ProjectedModuleEdge[];
  readonly cycles: readonly ProjectedCycle[];
  readonly entrypoints: readonly ProjectedEntrypoint[];
  readonly contracts: readonly ProjectedContract[];
  readonly deterministicFlows: readonly ProjectedFlow[];
  readonly externalSummary: ExternalBoundarySummary;
  readonly riskHotspots: readonly RiskHotspot[];
  readonly evidenceCatalog: Readonly<Record<string, ProjectedEvidenceRecord>>;
}

export const META_ROOT_KINDS: ReadonlySet<GraphNode["kind"]> = new Set([
  "Workspace",
  "Repository",
]);

export const CONTRACT_AND_DATA_KINDS: ReadonlySet<GraphNode["kind"]> = new Set([
  "ApiContract",
  "EventContract",
  "SchemaContract",
  "ContractVersion",
  "Database",
  "Table",
  "Event",
  "Topic",
  "Queue",
]);

export const ENTRYPOINT_KINDS: ReadonlySet<GraphNode["kind"]> = new Set([
  "Endpoint",
  "Handler",
]);

export const SYMBOL_PRIORITY: Readonly<Partial<Record<GraphNode["kind"], number>>> = {
  Endpoint: 100,
  ApiContract: 95,
  EventContract: 95,
  SchemaContract: 92,
  Handler: 90,
  Database: 85,
  Table: 82,
  Event: 80,
  Topic: 80,
  Queue: 80,
  Class: 70,
  Interface: 68,
  Module: 65,
  Project: 65,
  Function: 60,
  Method: 55,
  Type: 45,
  Test: 35,
  Config: 30,
  File: 10,
};

export const MAX_KEY_SYMBOLS_PER_MODULE = 12;
export const MAX_EVIDENCE_PER_MODULE = 12;
export const MAX_EVIDENCE_PER_EDGE = 8;
export const MAX_ENTRYPOINTS = 100;
export const MAX_CONTRACTS = 100;
export const MAX_TOP_EXTERNALS = 20;
export const MAX_RISK_HOTSPOTS = 15;

export function cmpStr(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function matchesPrefix(relativePath: string, normalizedPrefix: string): boolean {
  return (
    relativePath === normalizedPrefix ||
    relativePath.startsWith(`${normalizedPrefix}/`)
  );
}

export function isTestPathOrNodes(clusterPath: string, nodes: readonly GraphNode[]): boolean {
  const lower = clusterPath.toLowerCase();
  if (
    /(^|\/|\.)(tests?|specs?|__tests__|e2e)(\/|\.|$)/.test(lower) ||
    lower.endsWith(".tests") ||
    lower.endsWith(".test")
  ) {
    return true;
  }
  const nonFile = nodes.filter((n) => n.kind !== "File");
  if (nonFile.length === 0) return false;
  const testCount = nonFile.filter((n) => n.kind === "Test").length;
  return testCount * 2 >= nonFile.length && testCount > 0;
}

export function sanitizeExternalName(raw: string): string {
  const flattened = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return flattened.length > 96 ? `${flattened.slice(0, 93)}...` : flattened;
}

export function aggregateResolution(counts: ProjectedResolutionCounts): Resolution {
  if (counts.verified > 0) return "verified";
  if (counts.heuristic > 0) return "heuristic";
  return "unresolved";
}
