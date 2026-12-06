import { z } from "zod";

import { MAX_MANIFEST_PATH_CHARS } from "./manifests.js";

/**
 * Output data of `causoryn_insights`, one strict object per mode. Every list that a
 * library can cut short carries `truncated` and `truncatedBy`; every confidence and
 * resolution label of the library is passed through, never upgraded.
 */

const Count = z.number().int().nonnegative();
const Confidence = z.enum(["low", "medium", "high"]);
const Resolution = z.enum(["verified", "heuristic", "unresolved"]);

/**
 * Mirrors of two graph library values that its index does not export: the fixed ceiling on
 * informational lists (`MAX_LISTED_ITEMS`) and the default `maxFindings`. They only fill the
 * `limits` of the empty dependency result; a test pins both to what the library reports.
 */
export const INSIGHT_LISTED_ITEMS_CEILING = 200;
export const DEPENDENCY_DEFAULT_MAX_FINDINGS = 200;

/**
 * Strings that come out of a workspace manifest are untrusted and unbounded in the
 * library results; the entry points the dead-code analysis could not match are echoed
 * at most this long (with a `...` ending when cut), so a hostile `bin` or `exports`
 * value cannot inflate the response.
 */
export const MAX_UNMATCHED_ENTRY_CHARS = 256;

export const ManifestReadDataSchema = z.strictObject({
  /** Supported manifests in the published inventory. */
  found: Count,
  read: Count,
  /** `found - read`. */
  skipped: Count,
  skippedBy: z.strictObject({
    unreadable: Count,
    tooLarge: Count,
    overLimit: Count,
    overBudget: Count,
    pathTooLong: Count,
  }),
  paths: z.array(z.string().max(MAX_MANIFEST_PATH_CHARS)),
});

const DeadCodeCandidateSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
  language: z.string().optional(),
  relativePath: z.string().optional(),
  startLine: Count.optional(),
  endLine: Count.optional(),
  confidence: Confidence,
  reasons: z.array(z.string()),
  testUsageCount: Count,
  evidenceIds: z.array(z.string()),
});

export const DeadCodeDataSchema = z.strictObject({
  mode: z.literal("dead_code"),
  snapshotId: z.string(),
  notice: z.string(),
  candidates: z.array(DeadCodeCandidateSchema),
  testOnly: z.array(DeadCodeCandidateSchema),
  summary: z.strictObject({
    candidateCount: Count,
    testOnlyCount: Count,
    evaluatedSymbols: Count,
    evaluatedFiles: Count,
    byConfidence: z.record(z.string(), Count),
    excluded: z.record(z.string(), Count),
  }),
  coverage: z.array(
    z.strictObject({
      language: z.string(),
      files: Count,
      symbols: Count,
      hasImportEdges: z.boolean(),
      hasUsageEdges: z.boolean(),
      evaluated: z.boolean(),
      maxConfidence: Confidence,
      note: z.string(),
    }),
  ),
  entryPoints: z.strictObject({
    public: z.array(z.string()),
    bin: z.array(z.string()),
    scripts: z.array(z.string()),
    unmatched: z.array(
      z.strictObject({
        manifestPath: z.string().max(MAX_MANIFEST_PATH_CHARS),
        entry: z.string().max(MAX_UNMATCHED_ENTRY_CHARS),
      }),
    ),
    totals: z.strictObject({ public: Count, bin: Count, scripts: Count, unmatched: Count }),
  }),
  manifests: ManifestReadDataSchema,
  truncated: z.boolean(),
  truncatedBy: z.array(z.string()),
  limits: z.strictObject({ maxResults: Count, maxListedItems: Count }),
  rationales: z.array(z.string()),
  rationaleCount: Count,
});

export const DependenciesDataSchema = z.strictObject({
  mode: z.literal("dependencies"),
  snapshotId: z.string(),
  notice: z.string(),
  /** False when no manifest could be read: nothing was compared. */
  evaluated: z.boolean(),
  findings: z.array(
    z.strictObject({
      kind: z.enum(["unused-declared", "undeclared-import", "unknown"]),
      ecosystem: z.string(),
      manifestPath: z.string(),
      name: z.string(),
      section: z.string().optional(),
      confidence: Confidence,
      reasons: z.array(z.string()),
      importers: z.array(z.string()),
      evidenceIds: z.array(z.string()),
    }),
  ),
  ecosystems: z.array(
    z.strictObject({
      ecosystem: z.string(),
      manifests: Count,
      sourceFiles: Count,
      filesWithoutManifest: Count,
      importEdges: Count,
      evaluated: z.boolean(),
      note: z.string(),
    }),
  ),
  summary: z.strictObject({ totalFindings: Count, unusedDeclared: Count, undeclaredImports: Count, unknown: Count }),
  manifests: ManifestReadDataSchema,
  truncated: z.boolean(),
  truncatedBy: z.array(z.string()),
  limits: z.strictObject({ maxFindings: Count, maxListedItems: Count }),
  rationales: z.array(z.string()),
  rationaleCount: Count,
});

const TargetSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
  relativePath: z.string().optional(),
});

const SiteSchema = z.strictObject({
  kind: z.enum(["declaration", "reference", "possible"]),
  relativePath: z.string(),
  startLine: Count,
  endLine: Count,
  edgeKind: z.string().optional(),
  edgeId: z.string().optional(),
  fromNodeId: z.string().optional(),
  fromQualifiedName: z.string().optional(),
  resolution: z.union([Resolution, z.literal("declaration")]),
  confidence: Confidence,
  isTest: z.boolean(),
  evidenceId: z.string().optional(),
  viaMember: z.string().optional(),
  reason: z.string().optional(),
});

const UnlocatedSchema = z.strictObject({
  edgeId: z.string(),
  edgeKind: z.string(),
  fromQualifiedName: z.string(),
  resolution: Resolution,
  isTest: z.boolean(),
  reason: z.string(),
});

const PreviewLimits = z.strictObject({ maxSites: Count, maxListedItems: Count });

export const RenamePreviewDataSchema = z.strictObject({
  mode: z.literal("rename_preview"),
  snapshotId: z.string(),
  notice: z.string(),
  status: z.enum(["ok", "invalid-name", "unsupported-kind", "conflicting"]),
  target: TargetSchema.optional(),
  newName: z.string(),
  newQualifiedName: z.string().optional(),
  conflicts: z.array(
    z.strictObject({
      nodeId: z.string(),
      qualifiedName: z.string(),
      relativePath: z.string().optional(),
      scope: z.enum(["same-file", "importing-file"]),
    }),
  ),
  files: z.array(
    z.strictObject({
      relativePath: z.string(),
      siteCount: Count,
      hasTestSites: z.boolean(),
      sites: z.array(SiteSchema),
    }),
  ),
  possibleSites: z.array(SiteSchema),
  unlocated: z.array(UnlocatedSchema),
  summary: z.strictObject({
    totalSites: Count,
    files: Count,
    testSites: Count,
    possibleSites: Count,
    unlocated: Count,
    conflicts: Count,
    byConfidence: z.record(z.string(), Count),
  }),
  warnings: z.array(z.string()),
  truncated: z.boolean(),
  truncatedBy: z.array(z.string()),
  limits: PreviewLimits,
});

export const DeletePreviewDataSchema = z.strictObject({
  mode: z.literal("delete_preview"),
  snapshotId: z.string(),
  notice: z.string(),
  /** `no_known_usage` is the graph's answer only: it is not proof that deleting is safe. */
  verdict: z.enum(["no_known_usage", "blocked", "unsure"]),
  reasons: z.array(z.string()),
  target: TargetSchema.optional(),
  subtreeNodeCount: Count,
  blockingUsages: z.array(SiteSchema),
  testOnlyUsages: z.array(SiteSchema),
  possibleUsages: z.array(SiteSchema),
  unlocated: z.array(UnlocatedSchema),
  impact: z
    .strictObject({
      totalAffectedNodes: Count,
      truncated: z.boolean(),
      affected: z.array(
        z.strictObject({
          qualifiedName: z.string(),
          kind: z.string(),
          minDepth: Count,
          certainty: z.string(),
          resolution: z.string(),
        }),
      ),
    })
    .optional(),
  summary: z.strictObject({ blocking: Count, testOnly: Count, possible: Count, unlocated: Count }),
  warnings: z.array(z.string()),
  truncated: z.boolean(),
  truncatedBy: z.array(z.string()),
  limits: PreviewLimits,
});

export const ComplexityDataSchema = z.strictObject({
  mode: z.literal("complexity"),
  snapshotId: z.string(),
  /** The value is a metric, not a quality verdict. */
  notice: z.string(),
  /** Highest cyclomatic value first, then qualified name, path, line and symbol ID. */
  rows: z.array(
    z.strictObject({
      symbolId: z.string(),
      qualifiedName: z.string(),
      kind: z.string(),
      path: z.string().optional(),
      line: Count.optional(),
      cyclomatic: z.number().int().min(1),
    }),
  ),
  /** Counted over the whole scope. `functionsWithoutMetric` are never listed as a zero. */
  totals: z.strictObject({
    functionsWithMetric: Count,
    functionsWithoutMetric: Count,
    aboveThreshold: Count,
  }),
  truncated: z.boolean(),
  truncatedBy: z.array(z.string()),
  limits: z.strictObject({ minCyclomatic: Count, maxResults: Count }),
});

export const InsightsDataSchema = z.union([
  DeadCodeDataSchema,
  DependenciesDataSchema,
  RenamePreviewDataSchema,
  DeletePreviewDataSchema,
  ComplexityDataSchema,
]);
