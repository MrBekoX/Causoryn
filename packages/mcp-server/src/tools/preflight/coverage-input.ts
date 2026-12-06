import path from "node:path";

import {
  COVERAGE_FORMATS,
  COVERAGE_LIMITS,
  MAX_COVERAGE_REPORTS,
  PreflightError,
  isUsableWorkspaceRoot,
  parseCoverageReport,
  type CoverageReport,
} from "@causoryn/preflight";
import { readBoundedTextFile, type WorkspaceAccessPolicy } from "@causoryn/workspace";
import { z } from "zod";

import { throwIfCallCancelled } from "../../call-scope.js";
import { CausorynToolError } from "../../errors.js";

/**
 * Server-side reader of the coverage reports a host names for the test plan (WP8 / D21).
 *
 * The pure preflight core does no file I/O, so reading belongs here. Every report path is
 * caller input and goes through the same gates as every other workspace read: a
 * workspace-relative shape check, the workspace access policy (root authorization, `..`,
 * ignore rules, extension filter) and the descriptor-based bounded reader (no symlink or
 * junction component, no FIFO/device, identity re-verified after open, read capped at the limit
 * plus one byte). Errors reuse the existing tool error codes and name a report only by its
 * 1-based index: neither the caller's path nor the workspace root is ever echoed.
 */

/** Same bound as every other file path input of the tool surface (`MAX_PATH_LENGTH`). */
export const COVERAGE_REPORT_PATH_MAX_LENGTH = 4096;

/** Largest single report this server reads. */
export const COVERAGE_REPORT_MAX_BYTES = 8 * 1024 * 1024;
/** Largest total of all reports one call reads. */
export const COVERAGE_AGGREGATE_MAX_BYTES = 16 * 1024 * 1024;
/** Largest total of coverage line entries all reports of one call may hold (library ceiling). */
export const COVERAGE_AGGREGATE_MAX_ENTRIES = COVERAGE_LIMITS.maxLineEntries;

/**
 * Start of the library's fixed message when a parse runs past its line-entry limit. The loader
 * tells that failure apart from a malformed report only by this text, so a test pins it.
 */
export const ENTRY_LIMIT_MESSAGE_PREFIX = "coverage report has too many line entries";

/**
 * Written to the manifest of a preflight whose test plan was built with coverage reports: the
 * stored `testPlanId` binds the report content, but a later `preflightId` call cannot replay it.
 */
export const COVERAGE_BOUND_PLAN_LIMITATION =
  "test plan includes coverage reports (testPlanId binds them); a later test-plan call with this preflightId re-derives the plan without coverage, so its planId differs";

/** Added to a plan re-derived from a manifest that carries {@link COVERAGE_BOUND_PLAN_LIMITATION}. */
export const COVERAGE_FREE_REPLAY_WARNING =
  "the stored manifest's test plan was built with coverage reports; this re-derived plan has none, so its planId differs from the manifest's testPlanId";

export const CoverageReportRequestSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(COVERAGE_REPORT_PATH_MAX_LENGTH)
    .describe("Report path relative to the workspace root."),
  format: z
    .enum(["auto", ...COVERAGE_FORMATS] as const)
    .optional()
    .describe("Report format; omit to auto-detect."),
});

export const CoverageReportsInputSchema = z
  .array(CoverageReportRequestSchema)
  .min(1)
  .max(MAX_COVERAGE_REPORTS)
  .describe("Existing coverage reports (workspace-relative) that add observed test signals.");

export type CoverageReportRequest = z.infer<typeof CoverageReportRequestSchema>;

/** Caps of one call; callers (tests) may only tighten them. */
export interface CoverageInputLimits {
  readonly reportBytes: number;
  readonly aggregateBytes: number;
  readonly aggregateEntries: number;
}

const DEFAULT_LIMITS: CoverageInputLimits = {
  reportBytes: COVERAGE_REPORT_MAX_BYTES,
  aggregateBytes: COVERAGE_AGGREGATE_MAX_BYTES,
  aggregateEntries: COVERAGE_AGGREGATE_MAX_ENTRIES,
};

export interface CoverageReaderDeps {
  readonly policy: Pick<WorkspaceAccessPolicy, "checkFile" | "authorizeRoot">;
  /**
   * The server configuration. Each of its `allowRoots` (as the user wrote it) is another spelling
   * a report may use for the canonical root, provided the policy's `authorizeRoot` resolves it to
   * that same root. Required, so a wiring that forgets it is a type error, not a silent return to
   * "only the canonical root maps".
   */
  readonly config: { readonly allowRoots: readonly string[] };
  /** The report parser; defaults to the library's. Tests inject a recording wrapper. */
  readonly parse?: typeof parseCoverageReport;
}

export interface LoadedCoverage {
  /** Parsed reports in request order (a prefix of the request when the aggregate cap truncated). */
  readonly reports: readonly CoverageReport[];
  /** Envelope warnings; one fixed text when the aggregate cap truncated the list. */
  readonly warnings: readonly string[];
}

function effectiveLimits(requested: Partial<CoverageInputLimits> | undefined): CoverageInputLimits {
  const tighten = (key: keyof CoverageInputLimits): number =>
    Math.min(requested?.[key] ?? DEFAULT_LIMITS[key], DEFAULT_LIMITS[key]);
  return {
    reportBytes: tighten("reportBytes"),
    aggregateBytes: tighten("aggregateBytes"),
    aggregateEntries: tighten("aggregateEntries"),
  };
}

function invalidReport(index: number, reason: string): CausorynToolError {
  return new CausorynToolError("INVALID_ARGUMENT", `coverage report #${String(index)} ${reason}`);
}

/** A path the host may name: relative to the workspace root, never absolute, drive-qualified, UNC or device. */
function isWorkspaceRelative(candidate: string): boolean {
  return (
    candidate.length > 0 &&
    !candidate.includes("\0") &&
    !path.posix.isAbsolute(candidate) &&
    !path.win32.isAbsolute(candidate) &&
    !/^[A-Za-z]:/.test(candidate)
  );
}

/**
 * Other spellings of the canonical workspace root a report may name: every configured allow-root
 * as the user wrote it (it can pass through a symlink, a junction or a subst drive), kept only when
 * the policy resolves it to exactly `canonicalRoot`. The result is deduplicated and sorted, so the
 * parse options are deterministic. Nothing else is ever added.
 */
function rootAliases(deps: CoverageReaderDeps, canonicalRoot: string): readonly string[] {
  const aliases = new Set<string>();
  for (const entry of deps.config.allowRoots) {
    const lexical = path.resolve(entry);
    // A spelling the parser would reject (e.g. a control character) must not fail the whole parse.
    if (lexical === canonicalRoot || !isUsableWorkspaceRoot(lexical)) continue;
    try {
      const decision = deps.policy.authorizeRoot(lexical);
      if (decision.allowed && decision.canonicalRoot === canonicalRoot) aliases.add(lexical);
    } catch {
      // An allow-root the policy cannot judge is not an alias; the others still count.
    }
  }
  return [...aliases].sort();
}

function parseRequests(requests: readonly CoverageReportRequest[]): readonly CoverageReportRequest[] {
  const parsed = CoverageReportsInputSchema.safeParse(requests);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined || issue.path.length === 0 ? "" : ` (${issue.path.join(".")})`;
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `coverageReports is invalid${where}: ${issue?.message ?? "unexpected input"}`,
    );
  }
  return parsed.data;
}

type ReportRead =
  | { readonly kind: "text"; readonly text: string; readonly bytes: number }
  | { readonly kind: "too-large" };

/**
 * Reads one report through the policy and the bounded descriptor reader. The policy is asked
 * with size 0 on purpose: its `maxFileBytes` guards the indexer, while the report size is
 * governed by this module's own caps.
 */
async function readReport(
  deps: CoverageReaderDeps,
  root: string,
  request: CoverageReportRequest,
  index: number,
  maxBytes: number,
): Promise<ReportRead> {
  if (!isWorkspaceRelative(request.path)) {
    throw invalidReport(index, "path must be relative to the workspace root (no absolute, drive, UNC or device path)");
  }
  const decision = deps.policy.checkFile(root, request.path, 0);
  if (!decision.allowed) {
    throw new CausorynToolError(
      decision.code === "workspace/root-not-authorized" ? "WORKSPACE_NOT_AUTHORIZED" : "PATH_DENIED",
      `coverage report #${String(index)} was denied by the workspace access policy`,
    );
  }
  // The policy resolves in-root links to their real location; the reader is handed the path the
  // caller wrote, so a link component in it is refused instead of silently followed.
  const result = await readBoundedTextFile(path.resolve(decision.canonicalRoot, request.path), maxBytes, {
    root: decision.canonicalRoot,
    authorize: () => {
      try {
        const again = deps.policy.checkFile(root, request.path, 0);
        return again.allowed && again.relativePath === decision.relativePath;
      } catch {
        return false;
      }
    },
  });
  if (result.status === "ok") return { kind: "text", text: result.text, bytes: result.bytes };
  if (result.status === "too-large") return { kind: "too-large" };
  throw new CausorynToolError(
    "PATH_DENIED",
    `coverage report #${String(index)} could not be read inside the workspace (${result.reason})`,
  );
}

/**
 * Parses one report with the line-entry limit set to what the call's aggregate budget still has
 * (never above the library ceiling), so a later report stops as soon as it outgrows the budget
 * instead of being built in full and discarded. A parse that stops on that limit while less than
 * the ceiling was left is a truncation (`"entry-budget"`); at the ceiling, or for any other
 * defect, the report itself is unusable.
 */
function parseReport(
  deps: CoverageReaderDeps,
  root: string,
  aliases: readonly string[],
  text: string,
  request: CoverageReportRequest,
  index: number,
  limits: { readonly reportBytes: number; readonly remainingEntries: number },
): CoverageReport | "entry-budget" {
  const parse = deps.parse ?? parseCoverageReport;
  try {
    return parse(text, request.format ?? "auto", {
      workspaceRoot: root,
      ...(aliases.length === 0 ? {} : { workspaceRootAliases: aliases }),
      limits: { maxInputChars: limits.reportBytes, maxLineEntries: limits.remainingEntries },
    });
  } catch (error) {
    if (error instanceof PreflightError) {
      if (limits.remainingEntries < COVERAGE_LIMITS.maxLineEntries && error.message.startsWith(ENTRY_LIMIT_MESSAGE_PREFIX)) {
        return "entry-budget";
      }
      throw invalidReport(index, `is not a usable coverage report: ${error.message}`);
    }
    throw error;
  }
}

/** Line entries one report holds, counted like the library's own entry limit. */
function entriesOf(report: CoverageReport): number {
  let total = 0;
  for (const file of report.files) {
    total += file.lines.length;
    for (const test of file.tests) total += test.coveredLines.length;
  }
  return total;
}

function truncationWarning(kept: number, requested: number): string {
  return `coverage reports truncated: the aggregate read limit was reached after ${String(kept)} of ${String(requested)} report(s); the rest were not used`;
}

/**
 * Reads and parses the requested reports in order. `root` is the authorized canonical workspace
 * root. The call is checked for cancellation before each report is read and once more before
 * the caller derives the plan. Once the aggregate byte or entry budget cannot take the next
 * report, that report and every later one are dropped (the kept reports stay a prefix of the
 * request, so report numbers keep their meaning) and one fixed warning says so. The parser is
 * given what is left of the entry budget, so a report that outgrows it stops early. A single report
 * above the per-report cap is an error instead: the host named a file this server does not read.
 */
export async function loadCoverageReports(
  deps: CoverageReaderDeps,
  root: string,
  requests: readonly CoverageReportRequest[] | undefined,
  limits?: Partial<CoverageInputLimits>,
): Promise<LoadedCoverage> {
  if (requests === undefined) return { reports: [], warnings: [] };
  const valid = parseRequests(requests);
  const caps = effectiveLimits(limits);
  const aliases = rootAliases(deps, root);
  const reports: CoverageReport[] = [];
  let bytesUsed = 0;
  let entriesUsed = 0;
  let truncated = false;

  for (const [offset, request] of valid.entries()) {
    const index = offset + 1;
    throwIfCallCancelled();
    const remainingBytes = caps.aggregateBytes - bytesUsed;
    const remainingEntries = caps.aggregateEntries - entriesUsed;
    if (remainingBytes <= 0 || remainingEntries <= 0) {
      truncated = true;
      break;
    }
    const readLimit = Math.min(caps.reportBytes, remainingBytes);
    const read = await readReport(deps, root, request, index, readLimit);
    if (read.kind === "too-large") {
      if (readLimit < caps.reportBytes) {
        truncated = true;
        break;
      }
      throw new CausorynToolError(
        "LIMIT_EXCEEDED",
        `coverage report #${String(index)} exceeds the per-report read limit of ${String(caps.reportBytes)} bytes`,
      );
    }
    const report = parseReport(deps, root, aliases, read.text, request, index, {
      reportBytes: caps.reportBytes,
      remainingEntries,
    });
    if (report === "entry-budget") {
      truncated = true;
      break;
    }
    // The parser charged its entries against the remaining budget; counting the kept ones is the
    // safety net should a report ever keep more than the parser charged.
    const entries = entriesOf(report);
    if (entriesUsed + entries > caps.aggregateEntries) {
      truncated = true;
      break;
    }
    reports.push(report);
    bytesUsed += read.bytes;
    entriesUsed += entries;
  }

  throwIfCallCancelled();
  return {
    reports,
    warnings: truncated ? [truncationWarning(reports.length, valid.length)] : [],
  };
}
