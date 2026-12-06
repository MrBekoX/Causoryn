/**
 * Coverage-report model (WP8 / D21). Pure data: parsers turn the text of an existing
 * coverage report into this model; the test plan reads it (test-plan-coverage.ts).
 * Reports are untrusted workspace files, so every parser is bounded by `CoverageLimits`.
 */

/** Supported report formats (official format references in the WP8 plan). */
export const COVERAGE_FORMATS = [
  "lcov",
  "cobertura",
  "coverage-py-json",
  "go-coverprofile",
  "jacoco",
] as const;

export type CoverageFormat = (typeof COVERAGE_FORMATS)[number];

/** One line-level hit entry per source line; `hits > 0` means the line was reached. */
export interface CoverageTestHits {
  /** Test identity exactly as the report records it (lcov `TN:`, coverage.py context). */
  readonly test: string;
  /** Sorted line numbers this test reached (hits > 0). */
  readonly coveredLines: readonly number[];
}

export interface CoverageFile {
  /** Normalised POSIX path as the report states it (workspace-relative when it could be derived). */
  readonly path: string;
  /** Sorted, unique executable (instrumented) line numbers. */
  readonly lines: readonly number[];
  /**
   * Aggregate hit count per line, parallel to `lines` (>= 0). Formats without execution counts
   * (coverage.py, JaCoCo) store 0/1 or an instruction count; only `> 0` is meaningful.
   */
  readonly hits: readonly number[];
  /** Per-test attribution; empty when the format records no test identity. Sorted by test. */
  readonly tests: readonly CoverageTestHits[];
}

export interface CoverageReport {
  readonly format: CoverageFormat;
  /** "recorded" when at least one non-empty test identity exists in the report. */
  readonly testIdentity: "recorded" | "none";
  /** Files with at least one executable line, sorted by path. */
  readonly files: readonly CoverageFile[];
  /** Deterministic, bounded notes about ignored/malformed content (never echoes outside paths). */
  readonly diagnostics: readonly string[];
}

/** Hard bounds for untrusted input. Callers may only tighten them. */
export interface CoverageLimits {
  /** Maximum report size in UTF-16 code units (string length). */
  readonly maxInputChars: number;
  /** Maximum number of distinct files kept. */
  readonly maxFiles: number;
  /** Maximum number of (file, line) entries plus (test, file, line) entries. */
  readonly maxLineEntries: number;
  /** Maximum number of distinct test identities. */
  readonly maxTests: number;
  /** Maximum XML nesting depth. */
  readonly maxXmlDepth: number;
  /** Maximum number of XML elements. */
  readonly maxXmlElements: number;
}

export const COVERAGE_LIMITS: CoverageLimits = {
  maxInputChars: 32 * 1024 * 1024,
  maxFiles: 50_000,
  maxLineEntries: 4_000_000,
  maxTests: 10_000,
  maxXmlDepth: 64,
  maxXmlElements: 2_000_000,
};

export interface ParseCoverageOptions {
  /**
   * Absolute workspace root (any separator style). Absolute report paths under it are made
   * workspace-relative; absolute paths outside it are ignored with a diagnostic.
   */
  readonly workspaceRoot?: string;
  /**
   * Other spellings of the same workspace root (a symlink, junction or subst drive the root was
   * authorized through, or the resolved real path; a Windows 8.3 short name and its long name are not
   * treated as the same spelling). Each is validated like
   * `workspaceRoot` and requires it. An absolute report path is tried against `workspaceRoot`
   * first, then against these in the order given; the first root that contains it wins. A path
   * under none of them is still ignored with a diagnostic.
   */
  readonly workspaceRootAliases?: readonly string[];
  /** Prefixes stripped from report paths (e.g. a Go module path or a CI checkout directory). */
  readonly pathPrefixes?: readonly string[];
  /** Tighter limits than `COVERAGE_LIMITS` (larger values are capped). */
  readonly limits?: Partial<CoverageLimits>;
}

/** Longest accepted report path / test name (characters). */
export const COVERAGE_MAX_PATH_CHARS = 1024;
export const COVERAGE_MAX_TEST_CHARS = 512;

/** Largest source line number any parser or `CoverageReport` may carry (a signed 32-bit integer). */
export const COVERAGE_MAX_LINE = 2_147_483_647;

/** Largest stored hit count; sums saturate here instead of growing without bound. */
export const COVERAGE_MAX_HITS = 2_147_483_647;

/** True for a valid 1-based source line number (`1..COVERAGE_MAX_LINE`). */
export function isCoverageLine(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= COVERAGE_MAX_LINE;
}
