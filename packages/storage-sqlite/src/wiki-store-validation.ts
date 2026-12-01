import type { JsonValue } from "@causoryn/domain";
import { requireNonEmptyField } from "@causoryn/domain/ports";

import {
  WikiStoreError,
  type WikiAnnotation,
  type WikiAnnotationRow,
  type WikiCoverageStatus,
  type WikiEvidenceRef,
} from "./wiki-store-types.js";

export const PAGE_KINDS: ReadonlySet<string> = new Set<string>([
  "overview",
  "architecture",
  "project",
  "module",
  "component",
  "symbol",
  "api",
  "business_flow",
  "event",
  "data",
  "contract",
  "policy",
  "test",
  "timeline",
  "onboarding",
  "coverage",
]);

export const COVERAGE_STATUSES: ReadonlySet<string> = new Set<string>([
  "complete",
  "partial",
  "unsupported",
  "no_data",
]);

export const SECTION_STATUSES: ReadonlySet<string> = new Set<string>([
  "ok",
  "partial",
  "no_data",
]);

export const LINK_KINDS: ReadonlySet<string> = new Set<string>([
  "PARENT_OF",
  "DOCUMENTS",
  "DEPENDS_ON",
  "CALLS",
  "IMPLEMENTS",
  "PRODUCES",
  "CONSUMES",
  "TESTED_BY",
  "FLOWS_TO",
  "RELATED_CONTRACT",
  "CHANGED_IN",
]);

export const LINK_RESOLUTIONS: ReadonlySet<string> = new Set<string>([
  "verified",
  "heuristic",
  "unresolved",
]);

export const FRESHNESS_STATUSES: ReadonlySet<string> = new Set<string>([
  "fresh",
  "stale",
]);

export const PUBLISH_STATUSES: ReadonlySet<string> = new Set<string>([
  "ready",
  "partial",
]);

export const DEFAULT_SEARCH_LIMIT = 20;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Steps one prepared FTS5 MATCH statement. An `SQLITE_ERROR` while stepping a
 * static, already-prepared statement comes from evaluating the MATCH
 * expression and maps to `wiki/invalid-field` with a fixed message (no SQL or
 * engine text); other failures map to `storage/driver-error`.
 */
export function runFullTextQuery(run: () => unknown[]): unknown[] {
  try {
    return run();
  } catch (error) {
    const code =
      error !== null && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "SQLITE_ERROR") {
      throw new WikiStoreError(
        "wiki/invalid-field",
        "query cannot be evaluated by the full-text index; remove unsupported characters and retry",
      );
    }
    throw new WikiStoreError(
      "storage/driver-error",
      `SQLite full-text search failed: ${errorText(error)}`,
    );
  }
}

export function requireEnum<T extends string>(
  field: string,
  value: unknown,
  allowed: ReadonlySet<string>,
): T {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      `${field} has an invalid value: ${String(value)} (allowed: ${[...allowed].join(",")})`,
    );
  }
  return value as T;
}

export function requireOptionalText(
  field: string,
  value: string | undefined | null,
): string | null {
  if (value === undefined || value === null) return null;
  return requireNonEmptyField(field, value);
}

export function requireNonNegativeInt(field: string, value: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      `${field} must be a non-negative integer: ${String(value)}`,
    );
  }
  return value;
}

export function requireEvidenceRefs(
  field: string,
  refs: readonly WikiEvidenceRef[] | undefined,
): readonly WikiEvidenceRef[] {
  if (refs === undefined) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      `${field} is required (an empty array is valid)`,
    );
  }
  for (const ref of refs) {
    requireNonEmptyField(`${field}.evidenceId`, ref.evidenceId);
    requireNonEmptyField(`${field}.relativePath`, ref.relativePath);
    requireNonEmptyField(`${field}.sourceHash`, ref.sourceHash);
    requireNonNegativeInt(`${field}.startLine`, ref.startLine);
    requireNonNegativeInt(`${field}.endLine`, ref.endLine);
  }
  return refs;
}

export function requireCoverage(
  field: string,
  coverage: { status: WikiCoverageStatus; detail?: string } | undefined,
): { status: WikiCoverageStatus; detail?: string } {
  if (coverage === undefined || coverage === null) {
    throw new WikiStoreError("wiki/invalid-field", `${field} zorunludur`);
  }
  requireEnum(`${field}.status`, coverage.status, COVERAGE_STATUSES);
  if (coverage.detail !== undefined) {
    requireNonEmptyField(`${field}.detail`, coverage.detail);
  }
  return coverage;
}

function parseJsonField(field: string, text: string): JsonValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new WikiStoreError(
      "wiki/corrupt-row",
      `Could not parse JSON column (${field}): ${errorText(error)}`,
    );
  }
  return parsed as JsonValue;
}

export function readEvidenceRefsJson(
  field: string,
  text: string,
): readonly WikiEvidenceRef[] {
  const parsed = parseJsonField(field, text);
  if (!Array.isArray(parsed)) {
    throw new WikiStoreError("wiki/corrupt-row", `${field} is not an array`);
  }
  return (parsed as unknown[]).map((entry, index) => {
    const record = entry as Record<string, unknown>;
    const evidenceId = record["evidenceId"];
    const relativePath = record["relativePath"];
    const startLine = record["startLine"];
    const endLine = record["endLine"];
    const sourceHash = record["sourceHash"];
    if (
      typeof evidenceId !== "string" ||
      typeof relativePath !== "string" ||
      typeof sourceHash !== "string" ||
      typeof startLine !== "number" ||
      typeof endLine !== "number"
    ) {
      throw new WikiStoreError(
        "wiki/corrupt-row",
        `${field}[${index}] EvidenceRef fields are missing or corrupt`,
      );
    }
    return {
      evidenceId,
      relativePath,
      startLine,
      endLine,
      sourceHash,
    };
  });
}

/** wiki_annotations satırı → okuma modeli (TŞ §16A.7 alan adları).
 * W7: list/get/update yolları bu TEK eşlemeyi paylaşır — satır şekli
 * üç okuma yolunda da bit-bit aynıdır. */
export function annotationFromRow(row: WikiAnnotationRow): WikiAnnotation {
  return {
    id: row.id,
    stablePageId: row.stable_page_id,
    sectionKey: row.section_key,
    authorKind: row.author_kind,
    ...(row.origin === null ? {} : { origin: row.origin }),
    ...(row.verified === null ? {} : { verified: row.verified !== 0 }),
    body: row.body,
    annotationVersion: row.annotation_version,
    updatedAt: row.updated_at,
  };
}
