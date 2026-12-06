import { PreflightError } from "./errors.js";
import { createPathContext, isAbsoluteReportPath, normalizeReportPath, type PathContext } from "./coverage-paths.js";
import {
  COVERAGE_LIMITS,
  COVERAGE_MAX_HITS,
  COVERAGE_MAX_TEST_CHARS,
  isCoverageLine,
  type CoverageFile,
  type CoverageFormat,
  type CoverageLimits,
  type CoverageReport,
  type CoverageTestHits,
  type ParseCoverageOptions,
} from "./coverage-types.js";

const MAX_HITS = COVERAGE_MAX_HITS;

function compareNumbers(a: number, b: number): number {
  return a - b;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function invalidReport(message: string): PreflightError {
  return new PreflightError("preflight/invalid-input", message);
}

/** Strict decimal parse of a non-negative integer (digits only, at most 15); -1 when invalid. */
export function parseNonNegativeInt(text: string): number {
  if (text.length === 0 || text.length > 15) return -1;
  let value = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return -1;
    value = value * 10 + (code - 48);
  }
  return value;
}

/** Validates caller limits: values must be positive integers and can only tighten the defaults. */
export function resolveLimits(requested: Partial<CoverageLimits> | undefined): CoverageLimits {
  const resolved: Record<string, number> = { ...COVERAGE_LIMITS };
  if (requested !== undefined) {
    for (const key of Object.keys(COVERAGE_LIMITS) as (keyof CoverageLimits)[]) {
      const value = requested[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw invalidReport(`limits.${key} must be a positive integer`);
      }
      resolved[key] = Math.min(value, COVERAGE_LIMITS[key]);
    }
  }
  return resolved as unknown as CoverageLimits;
}

/** Result of `CoverageBuilder.relativeDirectory`. */
export type SourceDirectory =
  | { readonly kind: "inside"; readonly directory: string }
  | { readonly kind: "outside" }
  | { readonly kind: "unresolvable" };

export interface FileAccumulator {
  readonly path: string;
  readonly lines: Map<number, number>;
  readonly tests: Map<string, Set<number>>;
}

function plural(count: number): string {
  return count === 1 ? "entry" : "entries";
}

/**
 * Collects line hits while enforcing the input limits, then freezes them into a sorted,
 * deterministic `CoverageReport`. Parsers never build report objects themselves.
 */
export class CoverageBuilder {
  readonly limits: CoverageLimits;
  private readonly context: PathContext;
  private readonly files = new Map<string, FileAccumulator>();
  private readonly testNames = new Set<string>();
  private lineEntries = 0;
  private outside = 0;
  private invalidPath = 0;
  private malformed = 0;
  private readonly notes = new Set<string>();
  /** Number of file records seen, even when their path was ignored (used to fail closed on empty input). */
  fileRecords = 0;
  /** Structural work counter: per-line writes performed (lets tests prove expansion stays linear). */
  lineWrites = 0;

  constructor(options: ParseCoverageOptions | undefined) {
    this.limits = resolveLimits(options?.limits);
    this.context = createPathContext(options?.workspaceRoot, options?.pathPrefixes, options?.workspaceRootAliases);
  }

  /** Normalises a report path and returns its accumulator, or undefined when it is ignored. */
  openFile(rawPath: string, workspacePrefix?: string): FileAccumulator | undefined {
    this.fileRecords += 1;
    // An absolute path names its own location: it goes through the workspace-root check as is.
    const joined =
      workspacePrefix === undefined || workspacePrefix === "" || isAbsoluteReportPath(rawPath)
        ? rawPath
        : `${workspacePrefix}/${rawPath}`;
    const normalized = normalizeReportPath(joined, this.context);
    if (normalized.kind === "outside") {
      this.outside += 1;
      return undefined;
    }
    if (normalized.kind === "invalid") {
      this.invalidPath += 1;
      return undefined;
    }
    const existing = this.files.get(normalized.path);
    if (existing !== undefined) return existing;
    if (this.files.size >= this.limits.maxFiles) {
      throw invalidReport(`coverage report has too many files (limit ${String(this.limits.maxFiles)})`);
    }
    const created: FileAccumulator = { path: normalized.path, lines: new Map(), tests: new Map() };
    this.files.set(normalized.path, created);
    return created;
  }

  countMalformed(count = 1): void {
    this.malformed += count;
  }

  /** Adds a fixed diagnostic text (deduplicated, emitted sorted). */
  note(message: string): void {
    this.notes.add(message);
  }

  /**
   * Where a `<source>`-style directory lies relative to the workspace: `inside` with its
   * workspace-relative directory ("" for the root itself), `outside` the workspace root (its
   * files must be ignored), or `unresolvable` (an absolute path without a workspace root, or an
   * unusable path: nothing can be said, callers fall back to suffix mapping).
   */
  relativeDirectory(raw: string): SourceDirectory {
    if (this.context.root === undefined && isAbsoluteReportPath(raw)) return { kind: "unresolvable" };
    const probe = normalizeReportPath(`${raw}/_`, this.context);
    if (probe.kind === "outside") return { kind: "outside" };
    if (probe.kind !== "ok") return { kind: "unresolvable" };
    return { kind: "inside", directory: probe.path === "_" ? "" : probe.path.slice(0, probe.path.length - 2) };
  }

  /** Counts a file record whose location lies outside the workspace (diagnostic only, never echoed). */
  rejectOutside(): void {
    this.fileRecords += 1;
    this.outside += 1;
  }

  /** Test identity as recorded; empty names mean "no identity"; unusable names are counted as malformed. */
  testName(raw: string): string | undefined {
    const name = raw.trim();
    if (name.length === 0) return undefined;
    if (name.length > COVERAGE_MAX_TEST_CHARS) {
      this.malformed += 1;
      return undefined;
    }
    for (let i = 0; i < name.length; i += 1) {
      const code = name.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) {
        this.malformed += 1;
        return undefined;
      }
    }
    return name;
  }

  /**
   * Charges `count` entries against `limits.maxLineEntries`, failing closed when the budget is
   * exceeded. Callers charge BEFORE doing the work the entries stand for, so the work stays
   * bounded by the limit.
   */
  chargeEntries(count: number): void {
    this.lineEntries += count;
    if (this.lineEntries > this.limits.maxLineEntries) {
      throw invalidReport(`coverage report has too many line entries (limit ${String(this.limits.maxLineEntries)})`);
    }
  }

  /**
   * Records `hits` for a line; with `test`, a reaching test is attributed (hits > 0 only).
   * The one place that enforces the line-number range (1..COVERAGE_MAX_LINE) for every parser:
   * other numbers are counted as malformed and ignored.
   */
  addLine(file: FileAccumulator, line: number, hits: number, test?: string): void {
    if (!isCoverageLine(line)) {
      this.malformed += 1;
      return;
    }
    this.lineWrites += 1;
    const current = file.lines.get(line);
    if (current === undefined) {
      this.chargeEntries(1);
      file.lines.set(line, Math.min(hits, MAX_HITS));
    } else {
      file.lines.set(line, Math.min(current + hits, MAX_HITS));
    }
    if (test !== undefined && hits > 0) this.attribute(file, line, test);
  }

  /**
   * Records `hits` for every line of `first..last` (no per-test attribution). The whole range is
   * charged to the entry budget up front, so a huge range fails before any line is written.
   * Intended for ranges disjoint from earlier writes (the Go parser sweeps blocks first).
   */
  addLineRange(file: FileAccumulator, first: number, last: number, hits: number): void {
    if (!isCoverageLine(first) || !isCoverageLine(last) || last < first) {
      this.malformed += 1;
      return;
    }
    this.chargeEntries(last - first + 1);
    const stored = Math.min(hits, MAX_HITS);
    for (let line = first; line <= last; line += 1) {
      this.lineWrites += 1;
      file.lines.set(line, Math.min((file.lines.get(line) ?? 0) + stored, MAX_HITS));
    }
  }

  /** Attributes an already-recorded reached line to a test (formats that list contexts per line). */
  attributeLine(file: FileAccumulator, line: number, test: string): void {
    if (!isCoverageLine(line)) {
      this.malformed += 1;
      return;
    }
    if (!file.lines.has(line)) this.addLine(file, line, 1);
    this.attribute(file, line, test);
  }

  private attribute(file: FileAccumulator, line: number, test: string): void {
    let reached = file.tests.get(test);
    if (reached === undefined) {
      if (!this.testNames.has(test)) {
        if (this.testNames.size >= this.limits.maxTests) {
          throw invalidReport(`coverage report names too many distinct tests (limit ${String(this.limits.maxTests)})`);
        }
        this.testNames.add(test);
      }
      reached = new Set();
      file.tests.set(test, reached);
    }
    if (!reached.has(line)) {
      this.chargeEntries(1);
      reached.add(line);
    }
  }

  build(format: CoverageFormat): CoverageReport {
    const files: CoverageFile[] = [];
    for (const accumulator of [...this.files.values()].sort((a, b) => compareStrings(a.path, b.path))) {
      if (accumulator.lines.size === 0) continue;
      const lines = [...accumulator.lines.keys()].sort(compareNumbers);
      const tests: CoverageTestHits[] = [...accumulator.tests.entries()]
        .sort((a, b) => compareStrings(a[0], b[0]))
        .map(([test, reached]) => ({ test, coveredLines: [...reached].sort(compareNumbers) }));
      files.push({
        path: accumulator.path,
        lines,
        hits: lines.map((line) => accumulator.lines.get(line) as number),
        tests,
      });
    }
    const diagnostics: string[] = [...this.notes];
    if (this.outside > 0) {
      diagnostics.push(`${String(this.outside)} report file ${plural(this.outside)} outside the workspace ignored`);
    }
    if (this.invalidPath > 0) {
      diagnostics.push(`${String(this.invalidPath)} ${plural(this.invalidPath)} with an invalid path ignored`);
    }
    if (this.malformed > 0) {
      diagnostics.push(`${String(this.malformed)} malformed ${plural(this.malformed)} ignored`);
    }
    diagnostics.sort(compareStrings);
    return {
      format,
      testIdentity: files.some((file) => file.tests.length > 0) ? "recorded" : "none",
      files,
      diagnostics,
    };
  }
}
