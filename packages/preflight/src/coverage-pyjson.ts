import { invalidReport, parseNonNegativeInt, type CoverageBuilder, type FileAccumulator } from "./coverage-builder.js";

/**
 * coverage.py JSON report (`coverage json`) parser. Documented shape
 * (coverage/jsonreport.py): `meta{format?}`, `files{<path>: {executed_lines[], missing_lines[],
 * excluded_lines[], contexts{"<line>": [context, ...]}?}}`. `contexts` exists only with
 * `--show-contexts`; the empty context means "outside any dynamic context" and is not a test
 * identity. Only own enumerable keys of the parsed JSON are read; nothing is assigned onto
 * parsed objects, so `__proto__`-style keys are harmless.
 */

const MAX_KNOWN_FORMAT = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addLineList(
  builder: CoverageBuilder,
  file: FileAccumulator,
  value: unknown,
  hits: number,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    builder.countMalformed();
    return;
  }
  for (const entry of value as unknown[]) {
    if (typeof entry === "number") {
      builder.addLine(file, entry, hits);
    } else {
      builder.countMalformed();
    }
  }
}

function addContexts(builder: CoverageBuilder, file: FileAccumulator, value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    builder.countMalformed();
    return;
  }
  for (const [lineKey, contexts] of Object.entries(value)) {
    const line = parseNonNegativeInt(lineKey);
    if (line < 1 || !Array.isArray(contexts)) {
      builder.countMalformed();
      continue;
    }
    for (const context of contexts as unknown[]) {
      if (typeof context !== "string") {
        builder.countMalformed();
        continue;
      }
      const test = builder.testName(context);
      if (test !== undefined) builder.attributeLine(file, line, test);
    }
  }
}

export function parseCoveragePyJson(text: string, builder: CoverageBuilder): void {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw invalidReport("coverage-py-json report is not valid JSON");
  }
  if (!isRecord(data) || !isRecord(data["files"])) {
    throw invalidReport("coverage-py-json report must be a JSON object with a 'files' object");
  }
  const meta = data["meta"];
  if (isRecord(meta) && typeof meta["format"] === "number" && meta["format"] > MAX_KNOWN_FORMAT) {
    builder.note(
      `coverage.py JSON format ${String(meta["format"])} is newer than the supported formats (1-${String(MAX_KNOWN_FORMAT)}); only the documented fields were read`,
    );
  }
  for (const [path, entry] of Object.entries(data["files"])) {
    if (!isRecord(entry)) {
      builder.countMalformed();
      continue;
    }
    const file = builder.openFile(path);
    if (file === undefined) continue;
    addLineList(builder, file, entry["executed_lines"], 1);
    addLineList(builder, file, entry["missing_lines"], 0);
    addContexts(builder, file, entry["contexts"]);
  }
}
