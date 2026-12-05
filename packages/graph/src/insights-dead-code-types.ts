import { z } from "zod";

import {
  cappedInt,
  ConfidenceSchema,
  ManifestFilesSchema,
  type InsightConfidence,
} from "./insights-graph-shared.js";
import type { UnmatchedEntry } from "./insights-dead-code-entries.js";

export const DEAD_CODE_LIMIT_CEILINGS = { maxResults: 500 } as const;
export const DEAD_CODE_DEFAULT_MAX_RESULTS = 100;
export const MAX_DEAD_CODE_EVIDENCE_IDS = 8;

export const DeadCodeOptionsSchema = z.strictObject({
  maxResults: cappedInt(DEAD_CODE_DEFAULT_MAX_RESULTS, DEAD_CODE_LIMIT_CEILINGS.maxResults),
  minConfidence: ConfidenceSchema.default("low"),
  includeSymbols: z.boolean().default(true),
  includeFiles: z.boolean().default(true),
  /** Already-read manifests (package.json, *.csproj, pyproject.toml, ...) used to learn entry points. */
  manifests: ManifestFilesSchema.default([]),
  /** Extra workspace-relative files to treat as public entry points. */
  entryPoints: z.array(z.string().min(1).max(1024)).max(200).default([]),
});

export type DeadCodeOptions = z.input<typeof DeadCodeOptionsSchema>;

export type DeadCodeExclusion =
  | "package-entry"
  | "entry-name"
  | "framework-registered"
  | "test-code"
  | "conventional-file"
  | "dynamic-reference";

export const DEAD_CODE_EXCLUSIONS: readonly DeadCodeExclusion[] = [
  "package-entry",
  "entry-name",
  "framework-registered",
  "test-code",
  "conventional-file",
  "dynamic-reference",
];

export interface DeadCodeCandidate {
  readonly nodeId: string;
  readonly kind: string;
  readonly qualifiedName: string;
  readonly language?: string;
  readonly relativePath?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly confidence: InsightConfidence;
  readonly reasons: readonly string[];
  /** Number of usage edges coming from tests (only non-zero in `testOnly`). */
  readonly testUsageCount: number;
  readonly evidenceIds: readonly string[];
}

export interface DeadCodeLanguageCoverage {
  readonly language: string;
  readonly files: number;
  readonly symbols: number;
  readonly hasImportEdges: boolean;
  readonly hasUsageEdges: boolean;
  /** False when the graph has no usage edges for the language: nothing was judged. */
  readonly evaluated: boolean;
  readonly maxConfidence: InsightConfidence;
  readonly note: string;
}

/**
 * What cut a result short: the `maxResults` option, the fixed ceiling on informational lists, or
 * the work/match budget of wildcard entry matching (the entry-point lists may be incomplete).
 */
export type DeadCodeTruncation = "maxResults" | "maxListedItems" | "wildcardBudget";

export interface DeadCodeResult {
  readonly snapshotId: string;
  readonly candidates: readonly DeadCodeCandidate[];
  readonly testOnly: readonly DeadCodeCandidate[];
  readonly summary: {
    readonly candidateCount: number;
    readonly testOnlyCount: number;
    readonly evaluatedSymbols: number;
    readonly evaluatedFiles: number;
    readonly byConfidence: Readonly<Record<InsightConfidence, number>>;
    readonly excluded: Readonly<Record<DeadCodeExclusion, number>>;
  };
  readonly coverage: readonly DeadCodeLanguageCoverage[];
  /** Each list shows at most `limits.maxListedItems` entries; `totals` counts all of them. */
  readonly entryPoints: {
    readonly public: readonly string[];
    readonly bin: readonly string[];
    readonly scripts: readonly string[];
    readonly unmatched: readonly UnmatchedEntry[];
    readonly totals: {
      readonly public: number;
      readonly bin: number;
      readonly scripts: number;
      readonly unmatched: number;
    };
  };
  readonly truncated: boolean;
  readonly truncatedBy: readonly DeadCodeTruncation[];
  readonly limits: { readonly maxResults: number; readonly maxListedItems: number };
  readonly rationales: readonly string[];
  /** Number of distinct rationales before the list was capped. */
  readonly rationaleCount: number;
}
