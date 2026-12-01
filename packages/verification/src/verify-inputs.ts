import type { GraphNode, SnapshotGraph } from "@causoryn/domain";
import type {
  CompareContentSet,
  CompareNodeIdentity,
} from "@causoryn/graph";

import { VerificationError } from "./errors.js";
import {
  OBSERVED_TEST_RUN_SCHEMA,
  TEST_RUN_STATUS_SCHEMA,
  formatZodIssues,
  type ObservedTestRun,
  type VerifyTestStatus,
} from "./test-status-schema.js";
import {
  VERIFY_CHECK_NAMES,
  type VerifyCheckName,
  type VerifyFileAuthorizer,
  type VerifyRulesProvenance,
} from "./types.js";

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function invalid(message: string): VerificationError {
  return new VerificationError("verification/invalid-input", message);
}

export function requireNonBlank(field: string, value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${field} must not be empty or blank: ${String(value)}`);
  }
  return value;
}

export function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(cmp);
}

export function assertSnapshotUsable(snapshot: SnapshotGraph, label: string): void {
  const state = snapshot.meta?.state;
  if (state !== "ready" && state !== "partial") {
    throw new VerificationError(
      "verification/snapshot-state",
      `verify only runs on a ready or partial snapshot (${label}); snapshot state: ${String(state)}`,
    );
  }
  if (typeof snapshot.meta?.id !== "string" || snapshot.meta.id.length === 0) {
    throw invalid(`${label}.meta.id is invalid: a published snapshot ID is required`);
  }
}

/** Bilinen denetim adları üyelik kümesi (string dahil etme hatası olmasın). */
const KNOWN_CHECKS: ReadonlySet<string> = new Set<string>(VERIFY_CHECK_NAMES);

/** checks girdisini kanonik sıraya indirger; bilinmeyen ad invalid-input. */
export function normalizeChecks(checks: readonly VerifyCheckName[] | undefined): VerifyCheckName[] {
  if (checks === undefined) return [...VERIFY_CHECK_NAMES];
  if (!Array.isArray(checks) || checks.length === 0) {
    throw invalid(
      "checks must not be empty: name at least one check, or omit the parameter to run all checks",
    );
  }
  const seen = new Set<string>();
  for (const check of checks) {
    if (typeof check !== "string" || !KNOWN_CHECKS.has(check)) {
      throw invalid(
        `unknown check name: ${String(check)}; expected one of: ${VERIFY_CHECK_NAMES.join(", ")}`,
      );
    }
    seen.add(check);
  }
  return VERIFY_CHECK_NAMES.filter((name) => seen.has(name));
}

/** Kapsam: beyan edilen hedefler (scope) veya diff'ten türetme (graph-diff). */
export interface VerifyScope {
  readonly source: "scope" | "graph-diff";
  readonly changedSymbols: readonly string[];
  readonly changedFiles: readonly string[];
}

/**
 * Kapsam dosyalarının yetkilendirmesi (fail-closed): dosya kümesi boş değilse
 * authorizeFile ZORUNLU; red kararı verification/file-not-authorized olur.
 */
export function authorizeScopeFiles(
  files: readonly string[],
  authorizeFile: VerifyFileAuthorizer | undefined,
): string[] {
  if (files.length === 0) return [];
  if (authorizeFile === undefined) {
    throw invalid(
      "scope files were given but authorizeFile was not provided: files cannot be used without an authorization decision (fail-closed)",
    );
  }
  const authorized: string[] = [];
  for (const file of files) {
    requireNonBlank("scope file", file);
    const decision = authorizeFile(file);
    if (!decision.allowed) {
      throw new VerificationError(
        "verification/file-not-authorized",
        `scope file not authorized: ${file}` +
          ` (${decision.code ?? "workspace/path-denied"})` +
          `${decision.reason === undefined ? "" : ` — ${decision.reason}`}`,
      );
    }
    authorized.push(decision.relativePath ?? file);
  }
  return sortedUnique(authorized);
}

/** E3: şema doğrulamasından geçmiş host koşum kaydının normalize hâli. */
export interface NormalizedObservedRun {
  readonly evidenceRef: string;
  readonly evidenceSha256?: string;
  readonly evidenceIds: readonly string[];
  readonly observedCount: number;
  readonly passedCount?: number;
  readonly failedCount?: number;
  readonly testNames: readonly string[];
}

/**
 * E3 dürüstlük kapısı: host koşum kaydı OBSERVED_TEST_RUN_SCHEMA ile
 * doğrulanır (evidenceRef ZORUNLU; observedCount >= 1; sha256 biçimi);
 * kanıtsız koşum iddiası VerificationError ile reddedilir.
 */
export function normalizeObservedRun(
  input: ObservedTestRun | undefined,
): NormalizedObservedRun | undefined {
  if (input === undefined) return undefined;
  const parsed = OBSERVED_TEST_RUN_SCHEMA.safeParse(input);
  if (!parsed.success) {
    throw new VerificationError(
      "verification/invalid-input",
      `observedTestRun failed validation (a test run claim without evidence is not accepted): ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  const data = parsed.data;
  return {
    evidenceRef: data.evidenceRef,
    ...(data.evidenceSha256 === undefined ? {} : { evidenceSha256: data.evidenceSha256 }),
    evidenceIds: sortedUnique(data.evidenceIds ?? []),
    observedCount: data.observedCount,
    ...(data.passedCount === undefined ? {} : { passedCount: data.passedCount }),
    ...(data.failedCount === undefined ? {} : { failedCount: data.failedCount }),
    testNames: sortedUnique(data.testNames ?? []),
  };
}

/**
 * E3: host-supplied test status. When absent, reports `state: "not_run"`.
 * When supplied by the host, ALWAYS reports `state: "host_asserted"` with
 * `engineVerified: false` and `hostAssertedPassed: boolean`.
 */
export function testStatusOf(
  recommendedCount: number,
  observed: NormalizedObservedRun | undefined,
): VerifyTestStatus {
  if (observed === undefined) {
    return { state: "not_run", recommendedCount, observedCount: 0 };
  }
  const hostAssertedPassed =
    observed.passedCount !== undefined &&
    observed.failedCount !== undefined &&
    observed.failedCount === 0 &&
    observed.passedCount >= 1;
  return {
    state: "host_asserted",
    engineVerified: false,
    hostAssertedPassed,
    recommendedCount,
    observedCount: observed.observedCount,
    evidenceRef: observed.evidenceRef,
    ...(observed.evidenceSha256 === undefined ? {} : { evidenceSha256: observed.evidenceSha256 }),
    ...(observed.evidenceIds.length > 0 ? { evidenceIds: observed.evidenceIds } : {}),
    ...(observed.passedCount === undefined ? {} : { passedCount: observed.passedCount }),
    ...(observed.failedCount === undefined ? {} : { failedCount: observed.failedCount }),
  };
}

const RULES_REF_ORIGINS: ReadonlySet<string> = new Set([
  "explicit",
  "preflight-manifest",
  "default-head",
]);
const RULES_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  "rules-not-in-ref",
  "ref-unreadable",
]);

/**
 * Validates and copies the host-stated rules provenance (fail-closed: an
 * unknown source or malformed field is invalid-input, never silently
 * treated as trusted).
 */
export function normalizeRulesProvenance(
  input: VerifyRulesProvenance | undefined,
): VerifyRulesProvenance | undefined {
  if (input === undefined) return undefined;
  if (input.source !== "git-ref" && input.source !== "working-tree") {
    throw invalid(`rulesProvenance.source must be "git-ref" or "working-tree": ${String(input.source)}`);
  }
  if (input.ref !== undefined) requireNonBlank("rulesProvenance.ref", input.ref);
  if (input.commit !== undefined) requireNonBlank("rulesProvenance.commit", input.commit);
  if (input.refOrigin !== undefined && !RULES_REF_ORIGINS.has(input.refOrigin)) {
    throw invalid(`rulesProvenance.refOrigin is not supported: ${String(input.refOrigin)}`);
  }
  if (input.fallbackReason !== undefined) {
    if (input.source !== "working-tree" || !RULES_FALLBACK_REASONS.has(input.fallbackReason)) {
      throw invalid(
        `rulesProvenance.fallbackReason is only valid for source "working-tree": ${String(input.fallbackReason)}`,
      );
    }
  }
  if (input.source === "working-tree" && input.commit !== undefined) {
    throw invalid("rulesProvenance.commit is only valid for source \"git-ref\"");
  }
  return {
    source: input.source,
    ...(input.ref === undefined ? {} : { ref: input.ref }),
    ...(input.commit === undefined ? {} : { commit: input.commit }),
    ...(input.refOrigin === undefined ? {} : { refOrigin: input.refOrigin }),
    ...(input.fallbackReason === undefined ? {} : { fallbackReason: input.fallbackReason }),
  };
}

/** Human-readable provenance line for the architecture check limitations. */
export function rulesProvenanceLimitation(provenance: VerifyRulesProvenance): string {
  const origin = provenance.refOrigin === undefined ? "" : `; ref origin: ${provenance.refOrigin}`;
  if (provenance.source === "git-ref") {
    return (
      `architecture rules and baseline were read from git ref "${provenance.ref ?? "(unspecified)"}"` +
      `${provenance.commit === undefined ? "" : ` (commit ${provenance.commit})`}${origin}`
    );
  }
  return (
    "architecture rules were read from the working tree, not from a trusted git ref" +
    `${provenance.ref === undefined ? "" : ` (consulted ref: "${provenance.ref}")`}` +
    `${provenance.fallbackReason === undefined ? "" : `; reason: ${provenance.fallbackReason}`}${origin}` +
    "; the change under verification may have modified them, so a clean result requires review"
  );
}

/** Koşum durumu nesnesinin şema invariantlarını savunmada yeniden doğrular. */
export function assertTestStatusSchema(status: VerifyTestStatus): void {
  const parsed = TEST_RUN_STATUS_SCHEMA.safeParse(status);
  if (!parsed.success) {
    throw invalid(
      `test run status violates the test status schema (internal invariant):${formatZodIssues(parsed.error.issues)}`,
    );
  }
}

function identityOf(node: GraphNode): CompareNodeIdentity {
  return {
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.location?.relativePath === undefined
      ? {}
      : { relativePath: node.location.relativePath }),
  };
}

/**
 * SnapshotGraph → compare içerik kümesi. Konum, compare kimliğine
 * `location.relativePath` üzerinden girer. Kenar uçları node kimliğinden
 * çözülür; dangling kenar savunmada invalid-input olur.
 */
export function toContentSet(snapshot: SnapshotGraph): CompareContentSet {
  const nodeById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);
  const nodes = snapshot.nodes.map((node) => ({
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.location?.relativePath === undefined
      ? {}
      : { relativePath: node.location.relativePath }),
    ...(node.language === undefined ? {} : { language: node.language }),
    attributes: node.attributes,
  }));
  const edges = snapshot.edges.map((edge) => {
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) {
      throw invalid(
        `snapshot edge could not be resolved in the content set (dangling edge; corrupt snapshot): ${edge.id}`,
      );
    }
    return {
      kind: edge.kind,
      from: identityOf(from),
      to: identityOf(to),
      resolution: edge.resolution,
    };
  });
  return { nodes, edges };
}
