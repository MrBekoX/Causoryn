import type { Resolution } from "@causoryn/domain";
import { z } from "zod";

import {
  cappedInt,
  ManifestFilesSchema,
  type Ecosystem,
  type InsightConfidence,
} from "./insights-graph-shared.js";
import type { DependencySection, ParsedManifest } from "./insights-manifest-parse.js";

/** Public + internal types of the manifest-vs-usage insight (D22). */

export const DEPENDENCY_LIMIT_CEILINGS = { maxFindings: 1000 } as const;
export const DEPENDENCY_DEFAULT_MAX_FINDINGS = 200;

export const DependencyOptionsSchema = z.strictObject({
  manifests: ManifestFilesSchema.min(1),
  maxFindings: cappedInt(DEPENDENCY_DEFAULT_MAX_FINDINGS, DEPENDENCY_LIMIT_CEILINGS.maxFindings),
});

export type DependencyOptions = z.input<typeof DependencyOptionsSchema>;

export type DependencyFindingKind = "unused-declared" | "undeclared-import" | "unknown";

export interface DependencyFinding {
  readonly kind: DependencyFindingKind;
  readonly ecosystem: Ecosystem;
  /** Manifest that declares the dependency, or (undeclared) governs the importing files. */
  readonly manifestPath: string;
  readonly name: string;
  readonly section?: DependencySection;
  readonly confidence: InsightConfidence;
  readonly reasons: readonly string[];
  readonly importers: readonly string[];
  readonly evidenceIds: readonly string[];
}

export interface DependencyEcosystemRow {
  readonly ecosystem: Ecosystem;
  readonly manifests: number;
  readonly sourceFiles: number;
  readonly filesWithoutManifest: number;
  readonly importEdges: number;
  readonly evaluated: boolean;
  readonly note: string;
}

/** What cut a list short: the findings cap, or the fixed ceiling on informational lists (rationales). */
export type DependencyTruncation = "maxFindings" | "maxListedItems";

export interface DependencyUsageResult {
  readonly snapshotId: string;
  readonly findings: readonly DependencyFinding[];
  readonly ecosystems: readonly DependencyEcosystemRow[];
  readonly summary: {
    readonly totalFindings: number;
    readonly unusedDeclared: number;
    readonly undeclaredImports: number;
    readonly unknown: number;
  };
  readonly truncated: boolean;
  readonly truncatedBy: readonly DependencyTruncation[];
  readonly limits: { readonly maxFindings: number; readonly maxListedItems: number };
  readonly rationales: readonly string[];
  /** Number of distinct rationales before the list was capped. */
  readonly rationaleCount: number;
}

/** One distinct imported package inside a declaration scope. */
export interface ImportInfo {
  readonly name: string;
  readonly keys: readonly string[];
  readonly mapped: boolean;
  resolution: Resolution;
  readonly importers: Set<string>;
  /** The smallest evidence ids seen (bounded, order independent). */
  readonly evidence: string[];
}

/** Manifests that share an ecosystem and directory form one declaration scope. */
export interface Group {
  readonly ecosystem: Ecosystem;
  readonly dir: string;
  readonly manifests: readonly ParsedManifest[];
  readonly files: Set<string>;
  readonly imports: Map<string, ImportInfo>;
  /** Import key → the first import that carries it. */
  readonly keyIndex: Map<string, ImportInfo>;
  /** Declared dependency key → the first manifest of the group that declares it. */
  readonly declaredKeys: Map<string, ParsedManifest>;
  readonly workspaceUsed: Set<string>;
  builtinUsed: boolean;
}
