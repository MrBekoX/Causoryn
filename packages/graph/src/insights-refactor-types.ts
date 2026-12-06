import type { Resolution } from "@causoryn/domain";
import { z } from "zod";

import { cappedInt, type InsightConfidence } from "./insights-graph-shared.js";

export const REFACTOR_LIMIT_CEILINGS = { maxSites: 2000 } as const;
export const REFACTOR_DEFAULT_MAX_SITES = 500;

const SymbolSchema = z.string().min(1).max(1024);

export const RenameOptionsSchema = z.strictObject({
  /** Node id (`node:...`) or an exact qualifiedName. */
  symbol: SymbolSchema,
  newName: z.string().max(256),
  maxSites: cappedInt(REFACTOR_DEFAULT_MAX_SITES, REFACTOR_LIMIT_CEILINGS.maxSites),
});

export const SafeDeleteOptionsSchema = z.strictObject({
  symbol: SymbolSchema,
  maxSites: cappedInt(REFACTOR_DEFAULT_MAX_SITES, REFACTOR_LIMIT_CEILINGS.maxSites),
  /** Add a bounded analyzeImpact summary (transitive dependents). */
  includeImpact: z.boolean().default(true),
});

export type RenameOptions = z.input<typeof RenameOptionsSchema>;
export type SafeDeleteOptions = z.input<typeof SafeDeleteOptionsSchema>;

export type RefactorTargetStatus =
  | "ok"
  | "unresolved-target"
  | "ambiguous-target"
  | "unsupported-kind"
  | "invalid-name"
  /** The new name already exists in the declaring file or in a file that imports it. The preview is still complete. */
  | "conflicting";

/** What cut a list short: the `maxSites` option, or the fixed ceiling on informational lists. */
export type RefactorTruncation = "maxSites" | "maxListedItems";

export interface RefactorTarget {
  readonly nodeId: string;
  readonly kind: string;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

/** One place in a file that would need an edit (or, for `possible`, a manual check). */
export interface RefactorSite {
  readonly kind: "declaration" | "reference" | "possible";
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly edgeKind?: string;
  readonly edgeId?: string;
  readonly fromNodeId?: string;
  readonly fromQualifiedName?: string;
  readonly resolution: Resolution | "declaration";
  readonly confidence: InsightConfidence;
  readonly isTest: boolean;
  readonly evidenceId?: string;
  /** Member of the deleted scope the usage points at (safe-delete of a type or file). */
  readonly viaMember?: string;
  readonly reason?: string;
}

/** A usage edge that has no source span, so no line can be named. */
export interface UnlocatedReference {
  readonly edgeId: string;
  readonly edgeKind: string;
  readonly fromQualifiedName: string;
  readonly resolution: Resolution;
  readonly isTest: boolean;
  readonly reason: string;
}

export interface RenameFileGroup {
  readonly relativePath: string;
  readonly siteCount: number;
  readonly hasTestSites: boolean;
  readonly sites: readonly RefactorSite[];
}

export interface RenameConflict {
  readonly nodeId: string;
  readonly qualifiedName: string;
  readonly relativePath?: string;
  /** Where the clashing declaration lives relative to the renamed symbol. */
  readonly scope: "same-file" | "importing-file";
}

export interface RenamePreviewResult {
  readonly snapshotId: string;
  readonly status: RefactorTargetStatus;
  readonly target?: RefactorTarget;
  /** Node ids sharing the requested qualifiedName when `status` is ambiguous-target (at most maxListedItems). */
  readonly candidates: readonly string[];
  readonly candidateCount: number;
  readonly newName: string;
  readonly newQualifiedName?: string;
  readonly conflicts: readonly RenameConflict[];
  readonly files: readonly RenameFileGroup[];
  readonly possibleSites: readonly RefactorSite[];
  readonly unlocated: readonly UnlocatedReference[];
  readonly summary: {
    readonly totalSites: number;
    readonly files: number;
    readonly testSites: number;
    readonly possibleSites: number;
    readonly unlocated: number;
    readonly conflicts: number;
    readonly byConfidence: Readonly<Record<InsightConfidence, number>>;
  };
  readonly warnings: readonly string[];
  readonly truncated: boolean;
  readonly truncatedBy: readonly RefactorTruncation[];
  readonly limits: { readonly maxSites: number; readonly maxListedItems: number };
}

export interface SafeDeleteImpactSummary {
  readonly totalAffectedNodes: number;
  readonly truncated: boolean;
  readonly affected: ReadonlyArray<{
    readonly qualifiedName: string;
    readonly kind: string;
    readonly minDepth: number;
    readonly certainty: string;
    readonly resolution: string;
  }>;
}

export interface SafeDeleteResult {
  readonly snapshotId: string;
  readonly status: Exclude<RefactorTargetStatus, "invalid-name" | "unsupported-kind" | "conflicting">;
  readonly target?: RefactorTarget;
  readonly candidates: readonly string[];
  readonly candidateCount: number;
  /** safe: no blocking usage and no uncertainty; blocked: production usage remains; unsure: graph cannot decide. */
  readonly verdict: "safe" | "blocked" | "unsure";
  readonly reasons: readonly string[];
  /** Nodes removed together with the target (the target itself, its members or its file's symbols). */
  readonly subtreeNodeCount: number;
  readonly blockingUsages: readonly RefactorSite[];
  readonly testOnlyUsages: readonly RefactorSite[];
  readonly possibleUsages: readonly RefactorSite[];
  readonly unlocated: readonly UnlocatedReference[];
  readonly impact?: SafeDeleteImpactSummary;
  readonly summary: {
    readonly blocking: number;
    readonly testOnly: number;
    readonly possible: number;
    readonly unlocated: number;
  };
  readonly warnings: readonly string[];
  readonly truncated: boolean;
  readonly truncatedBy: readonly RefactorTruncation[];
  readonly limits: { readonly maxSites: number; readonly maxListedItems: number };
}
