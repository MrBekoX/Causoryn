import type { EdgeKind, GraphNode, Resolution, SnapshotGraph } from "@causoryn/domain";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import { z } from "zod";

/**
 * WP9b graph insights — shared helpers (dead code, manifest vs usage, rename /
 * safe-delete preview). Pure: no fs, no clock, no randomness. Everything that
 * reaches a result is sorted with explicit keys so identical snapshots give
 * byte-identical JSON regardless of node/edge array order.
 */

export const INSIGHTS_INVALID_INPUT = "graph/insights-invalid-input";
export const INSIGHTS_SNAPSHOT_STATE = "graph/insights-snapshot-state";

export type InsightConfidence = "high" | "medium" | "low";

const CONFIDENCE_RANK: Readonly<Record<InsightConfidence, number>> = {
  low: 0,
  medium: 1,
  high: 2,
};

/** Higher = stronger. */
export function confidenceRank(level: InsightConfidence): number {
  return CONFIDENCE_RANK[level];
}

/** The weaker of two confidence levels. */
export function capConfidence(
  current: InsightConfidence,
  cap: InsightConfidence,
): InsightConfidence {
  return CONFIDENCE_RANK[cap] < CONFIDENCE_RANK[current] ? cap : current;
}

export function cmp(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export const ConfidenceSchema = z.enum(["low", "medium", "high"]);

/** A manifest the caller already read (bounded). The graph package never reads files itself. */
export const ManifestFileSchema = z.strictObject({
  relativePath: z.string().min(1).max(1024),
  content: z.string().max(1_048_576),
});

export const MAX_MANIFEST_FILES = 200;

export const ManifestFilesSchema = z.array(ManifestFileSchema).max(MAX_MANIFEST_FILES);

export type ManifestFile = z.infer<typeof ManifestFileSchema>;

/** Parses options with a strict schema; a failure becomes a stable GraphRepositoryError. */
export function parseInsightOptions<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  what: string,
): T {
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const detail = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
  throw new GraphRepositoryError(INSIGHTS_INVALID_INPUT, `${what}: invalid options (${detail})`);
}

/** Only a ready or partial snapshot is queryable (TŞ §9). */
export function assertQueryableSnapshot(snapshot: SnapshotGraph, what: string): void {
  const state = snapshot.meta?.state;
  if (state !== "ready" && state !== "partial") {
    throw new GraphRepositoryError(
      INSIGHTS_SNAPSHOT_STATE,
      `${what} only runs on a ready or partial snapshot; snapshot state: ${String(state)}`,
    );
  }
}

/** Source-ish symbol kinds that carry user-written declarations. */
export const SYMBOL_KINDS: ReadonlySet<string> = new Set([
  "Function",
  "Method",
  "Class",
  "Interface",
  "Type",
]);

/** Structural edges: they say where something lives, never that it is used. */
export const STRUCTURAL_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>([
  "CONTAINS",
  "DECLARES",
]);

/**
 * Edge kinds that count as "somebody uses the target". Deliberately a superset of
 * CALLS/REFERENCES/IMPORTS/INHERITS/IMPLEMENTS/ROUTES_TO: an extra kind can only hide a
 * dead-code candidate (safe side), never invent one. TESTS is handled separately.
 */
export const USAGE_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>([
  "IMPORTS",
  "CALLS",
  "REFERENCES",
  "IMPLEMENTS",
  "INHERITS",
  "INJECTS",
  "ROUTES_TO",
  "READS",
  "WRITES",
  "PUBLISHES",
  "SUBSCRIBES",
  "HANDLES",
  "PRODUCES_CONTRACT",
  "CONSUMES_CONTRACT",
  "VALIDATES",
  "DEPENDS_ON",
  "CONFIGURES",
]);

/**
 * Only unambiguous test conventions: test directories, `.test` / `.spec` files, Go/Python test
 * files, `*.Tests` projects and CamelCase `FooTests.cs`. `spec/`, `e2e/` and a bare
 * `latest.cs`-style suffix are deliberately NOT here: they name ordinary production code too
 * (an API `spec/` folder, `Latest.cs`), and a wrongly "test" usage hides a production caller.
 */
const TEST_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)(tests?|__tests__|__mocks__)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /_test\.(go|py)$/i,
  /(^|\/)test_[^/]*\.py$/i,
  /(^|\/)conftest\.py$/i,
  /(^|\/)[^/]*\.tests?(\/|$)/i,
  /(^|\/)([^/]*[a-z0-9])?Tests?\.cs$/,
];

export function isTestPath(relativePath: string | undefined): boolean {
  if (relativePath === undefined) return false;
  return TEST_PATH_PATTERNS.some((pattern) => pattern.test(relativePath));
}

/** Workspace-relative POSIX path of the file a node lives in, when the graph knows it. */
export function nodePath(node: GraphNode): string | undefined {
  if (node.kind === "File") return node.qualifiedName;
  return node.location?.relativePath;
}

export type Ecosystem = "npm" | "nuget" | "pypi" | "go" | "cargo";

const EXTENSION_ECOSYSTEM: ReadonlyArray<readonly [RegExp, Ecosystem, string]> = [
  [/\.(ts|tsx|mts|cts)$/i, "npm", "typescript"],
  [/\.(js|jsx|mjs|cjs)$/i, "npm", "javascript"],
  [/\.cs$/i, "nuget", "csharp"],
  [/\.py$/i, "pypi", "python"],
  [/\.go$/i, "go", "go"],
  [/\.rs$/i, "cargo", "rust"],
];

/** Language label of a node: its own `language`, else derived from the file extension. */
export function languageOf(node: GraphNode): string | undefined {
  if (node.language !== undefined && node.language.length > 0) return node.language;
  const path = nodePath(node);
  if (path === undefined) return undefined;
  for (const [pattern, , language] of EXTENSION_ECOSYSTEM) {
    if (pattern.test(path)) return language;
  }
  return undefined;
}

export function ecosystemOfLanguage(language: string | undefined): Ecosystem | undefined {
  switch (language) {
    case "typescript":
    case "javascript":
      return "npm";
    case "csharp":
      return "nuget";
    case "python":
      return "pypi";
    case "go":
      return "go";
    case "rust":
      return "cargo";
    default:
      return undefined;
  }
}

export function isSourcePath(relativePath: string): boolean {
  return EXTENSION_ECOSYSTEM.some(([pattern]) => pattern.test(relativePath));
}

/** Directory of a POSIX relative path ("" for the workspace root). */
export function posixDir(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index < 0 ? "" : relativePath.slice(0, index);
}

export function posixBase(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index < 0 ? relativePath : relativePath.slice(index + 1);
}

/** Normalizes `./a/../b` style joins without ever escaping the workspace root. */
export function posixJoin(dir: string, relative: string): string | undefined {
  const parts: string[] = dir.length === 0 ? [] : dir.split("/");
  for (const segment of relative.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

/** True when `dir` is the workspace root or an ancestor-or-equal of `path`. */
export function dirContains(dir: string, path: string): boolean {
  return dir.length === 0 || path === dir || path.startsWith(`${dir}/`);
}

const IDENTIFIER_CHAR = /^[\p{L}\p{N}_$]$/u;
const WHITESPACE_CHAR = /^\s$/;

/**
 * Width (1 or 2 UTF-16 units) of the code point that ends at `end`; 0 at the start of the text.
 * Identifier scans walk backwards with this, so their cost is linear whatever the input is
 * (a regex with a quantified class before `$` backtracks quadratically on hostile text).
 */
function codePointWidthBefore(text: string, end: number): number {
  if (end <= 0) return 0;
  const low = text.charCodeAt(end - 1);
  if (low >= 0xdc00 && low <= 0xdfff && end >= 2) {
    const high = text.charCodeAt(end - 2);
    if (high >= 0xd800 && high <= 0xdbff) return 2;
  }
  return 1;
}

/** Start of the run of identifier characters (letters, digits, `_`, `$`) that ends at `end`. */
function identifierRunStart(text: string, end: number): number {
  let start = end;
  for (;;) {
    const width = codePointWidthBefore(text, start);
    if (width === 0 || !IDENTIFIER_CHAR.test(text.slice(start - width, start))) return start;
    start -= width;
  }
}

/** Last identifier of a qualified name ("A.b" → "b", "ns::f" → "f"); the whole text when it does not end in one. */
export function simpleName(qualifiedName: string): string {
  let end = qualifiedName.length;
  while (end > 0 && WHITESPACE_CHAR.test(qualifiedName.charAt(end - 1))) end -= 1;
  const start = identifierRunStart(qualifiedName, end);
  return start === end ? qualifiedName : qualifiedName.slice(start, end);
}

/** Hard cap clamp helper for numeric options: default applied by the schema, ceiling by the schema max. */
export function cappedInt(defaultValue: number, ceiling: number): z.ZodDefault<z.ZodNumber> {
  return z.number().int().min(1).max(ceiling).default(defaultValue);
}

export function dedupeSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(cmp);
}

/**
 * Inserts `value` into `smallest` (kept sorted, unique, at most `max` long). Which values survive
 * depends only on the set of values offered, never on the order they were offered in.
 */
export function keepSmallest(smallest: string[], value: string, max: number): void {
  if (smallest.length >= max && cmp(value, smallest[smallest.length - 1] as string) >= 0) return;
  let low = 0;
  let high = smallest.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cmp(smallest[mid] as string, value) < 0) low = mid + 1;
    else high = mid;
  }
  if (smallest[low] === value) return;
  smallest.splice(low, 0, value);
  if (smallest.length > max) smallest.pop();
}

/**
 * Collects items while keeping memory at about 2 x `max`: the buffer is sorted and cut back to
 * the `max` smallest whenever it doubles. `compare` must be a TOTAL order (ties broken by an
 * id), so the surviving items depend only on the set offered, never on the offering order.
 */
export class BoundedSorted<T> {
  private buffer: T[] = [];
  /** Items offered so far, including the ones trimmed away. */
  total = 0;

  constructor(
    private readonly max: number,
    private readonly compare: (a: T, b: T) => number,
  ) {}

  add(item: T): void {
    this.total += 1;
    this.buffer.push(item);
    if (this.buffer.length >= this.max * 2 + 64) this.trim();
  }

  /** The `max` smallest items, sorted. */
  result(): T[] {
    this.trim();
    return this.buffer;
  }

  private trim(): void {
    this.buffer.sort(this.compare);
    if (this.buffer.length > this.max) this.buffer = this.buffer.slice(0, this.max);
  }
}

/** Ceiling for every informational list a result carries (entry points, rationales, conflicts, ...). */
export const MAX_LISTED_ITEMS = 200;

/** Keeps the first `max` items of an already sorted list. */
export function capList<T>(items: readonly T[], max: number = MAX_LISTED_ITEMS): T[] {
  return items.length > max ? items.slice(0, max) : [...items];
}

/** Resolution → confidence of the evidence itself (verified high, heuristic medium, unresolved low). */
export function confidenceFromResolution(resolution: Resolution): InsightConfidence {
  return resolution === "verified" ? "high" : resolution === "heuristic" ? "medium" : "low";
}

/**
 * Edge kinds that register a symbol with a framework or runtime (routes, handlers, injection,
 * contracts). A registered symbol is reached without a plain call, so dead-code excludes it and
 * safe-delete refuses `safe`. One definition: the two insights must never disagree about it.
 */
export const REGISTRATION_KINDS: ReadonlySet<string> = new Set([
  "ROUTES_TO",
  "HANDLES",
  "SUBSCRIBES",
  "INJECTS",
  "CONFIGURES",
  "PRODUCES_CONTRACT",
  "CONSUMES_CONTRACT",
]);

/** Last identifier of free text such as a callee expression ("bus.handleEvent(" → "handleEvent"). */
export function lastIdentifier(text: string): string {
  let end = text.length;
  for (;;) {
    const width = codePointWidthBefore(text, end);
    if (width === 0 || IDENTIFIER_CHAR.test(text.slice(end - width, end))) break;
    end -= width;
  }
  return text.slice(identifierRunStart(text, end), end);
}

/** Everything before the final `.` / `::` segment ("Owner.member" → "Owner"); undefined without an owner. */
export function ownerPrefix(qualifiedName: string): string | undefined {
  const dot = qualifiedName.lastIndexOf(".");
  const colons = qualifiedName.lastIndexOf("::");
  const cut = Math.max(dot, colons);
  if (cut <= 0) return undefined;
  const tail = qualifiedName.slice(cut + (cut === colons ? 2 : 1));
  if (tail.length === 0 || tail.includes(":") || tail.includes(".")) return undefined;
  return qualifiedName.slice(0, cut);
}

/** The qualified name with its final `.` / `::` segment replaced by `name` (literal, never a replace pattern). */
export function withLastSegment(qualifiedName: string, name: string): string {
  let index = qualifiedName.length;
  while (index > 0) {
    const char = qualifiedName.charAt(index - 1);
    if (char === "." || char === ":") break;
    index -= 1;
  }
  return `${qualifiedName.slice(0, index)}${name}`;
}
