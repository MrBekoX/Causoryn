import { CoverageBuilder, invalidReport } from "./coverage-builder.js";
import { parseCobertura } from "./coverage-cobertura.js";
import { parseGoCoverprofile } from "./coverage-go.js";
import { parseJacoco } from "./coverage-jacoco.js";
import { parseLcov } from "./coverage-lcov.js";
import { parseCoveragePyJson } from "./coverage-pyjson.js";
import {
  COVERAGE_FORMATS,
  type CoverageFormat,
  type CoverageReport,
  type ParseCoverageOptions,
} from "./coverage-types.js";

/**
 * Coverage-report ingestion entry points (WP8 / D21). Pure: the caller reads the report file
 * (through the workspace access policy) and passes its text. Input is untrusted, so parsing
 * is bounded (see `COVERAGE_LIMITS`) and either returns a `CoverageReport` or throws
 * `PreflightError("preflight/invalid-input")` — never anything else, never partial garbage.
 */

/** Characters of the head inspected by `detectCoverageFormat`. */
const DETECT_HEAD_CHARS = 8192;
const DETECT_MAX_LINES = 200;

function isCoverageFormat(value: unknown): value is CoverageFormat {
  return typeof value === "string" && (COVERAGE_FORMATS as readonly string[]).includes(value);
}

function firstElementName(head: string): "coverage" | "report" | undefined {
  const coverage = head.indexOf("<coverage");
  const report = head.indexOf("<report");
  if (coverage === -1 && report === -1) return undefined;
  if (report === -1 || (coverage !== -1 && coverage < report)) return "coverage";
  return "report";
}

/** Guesses the format from the beginning of a report; undefined when it is not recognisable. */
export function detectCoverageFormat(text: string): CoverageFormat | undefined {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const head = body.slice(0, DETECT_HEAD_CHARS);
  const trimmed = head.trimStart();
  if (trimmed.startsWith("{")) return "coverage-py-json";
  if (trimmed.startsWith("<")) {
    const element = firstElementName(head);
    return element === "coverage" ? "cobertura" : element === "report" ? "jacoco" : undefined;
  }
  if (trimmed.startsWith("mode:")) return "go-coverprofile";
  let start = 0;
  for (let seen = 0; seen < DETECT_MAX_LINES && start < head.length; seen += 1) {
    const newline = head.indexOf("\n", start);
    const end = newline === -1 ? head.length : newline;
    const line = head.slice(start, end).trim();
    if (line.startsWith("TN:") || line.startsWith("SF:") || line.startsWith("KF:")) return "lcov";
    if (line.length > 0 && !line.startsWith("#")) return undefined;
    start = end + 1;
  }
  return undefined;
}

/**
 * Parses the text of a coverage report. `format: "auto"` detects the format from the content.
 * Fails closed: an oversized, malformed or record-less report (e.g. the wrong format declared)
 * throws instead of being read as "no coverage".
 */
export function parseCoverageReport(
  text: string,
  format: CoverageFormat | "auto",
  options?: ParseCoverageOptions,
): CoverageReport {
  if (typeof text !== "string") throw invalidReport("coverage report text must be a string");
  if (format !== "auto" && !isCoverageFormat(format)) {
    throw invalidReport(`unsupported coverage format; expected one of: auto, ${COVERAGE_FORMATS.join(", ")}`);
  }
  const builder = new CoverageBuilder(options);
  if (text.length > builder.limits.maxInputChars) {
    throw invalidReport(`coverage report is too large (limit ${String(builder.limits.maxInputChars)} characters)`);
  }
  const resolved = format === "auto" ? detectCoverageFormat(text) : format;
  if (resolved === undefined) {
    throw invalidReport(`could not detect the coverage report format; declare one of: ${COVERAGE_FORMATS.join(", ")}`);
  }
  switch (resolved) {
    case "lcov":
      parseLcov(text, builder);
      break;
    case "go-coverprofile":
      parseGoCoverprofile(text, builder);
      break;
    case "coverage-py-json":
      parseCoveragePyJson(text, builder);
      break;
    case "cobertura":
      parseCobertura(text, builder);
      break;
    case "jacoco":
      parseJacoco(text, builder);
      break;
  }
  return builder.build(resolved);
}
