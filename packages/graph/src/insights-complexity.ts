import type { GraphNode, SnapshotGraph } from "@causoryn/domain";
import { z } from "zod";

import {
  assertQueryableSnapshot,
  BoundedSorted,
  cappedInt,
  cmp,
  dirContains,
  nodePath,
  parseInsightOptions,
  posixJoin,
} from "./insights-graph-shared.js";

/**
 * Cyclomatic hotspots (WP9c, D20). Reads `attributes.cyclomatic`, the integer every analyzer
 * attaches to the Function, Method and Test nodes it emitted with a body (1 + decision points;
 * the counting rules live in docs/language-analyzers.md). Pure over the snapshot: no file is
 * read, nothing is parsed, and the result depends only on the node set, never on its order.
 *
 * A function without the key (no body, an analyzer that does not count, a snapshot written before
 * the metric existed) is reported in `totals.functionsWithoutMetric` and never listed as a zero.
 * The number is a metric, not a quality verdict.
 */

/** The value the analyzers cap the metric at (spec section 4); also the highest meaningful threshold. */
const MAX_CYCLOMATIC = 100_000;
const DEFAULT_MIN_CYCLOMATIC = 10;
const DEFAULT_MAX_RESULTS = 50;
const MAX_SCOPE_CHARS = 1024;

export const COMPLEXITY_LIMIT_CEILINGS = { maxResults: 500, minCyclomatic: MAX_CYCLOMATIC } as const;

/** Node kinds that carry the metric. */
const METRIC_KINDS: ReadonlySet<string> = new Set(["Function", "Method", "Test"]);

/**
 * A workspace-relative path prefix in POSIX form. `\` is read as a separator, `.` segments and a
 * trailing slash are dropped, and a prefix that is absolute (leading `/`, a drive letter or a UNC
 * path), empty after normalization (the whole workspace: leave the option out), holds a NUL byte,
 * or climbs above the workspace root is refused.
 */
function normalizeScope(raw: string): string | undefined {
  if (raw.trim().length === 0 || raw.includes("\u0000")) return undefined;
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return undefined;
  const joined = posixJoin("", slashed);
  return joined === undefined || joined.length === 0 ? undefined : joined;
}

const ScopeSchema = z
  .string()
  .min(1)
  .max(MAX_SCOPE_CHARS)
  .transform((value, ctx) => {
    const scope = normalizeScope(value);
    if (scope === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "must be a workspace-relative path prefix inside the workspace (no absolute path, no '..' above the root, no NUL byte, not the root itself)",
      });
      return z.NEVER;
    }
    return scope;
  });

export const ComplexityOptionsSchema = z.strictObject({
  /** Lowest cyclomatic value to list. */
  minCyclomatic: cappedInt(DEFAULT_MIN_CYCLOMATIC, COMPLEXITY_LIMIT_CEILINGS.minCyclomatic),
  maxResults: cappedInt(DEFAULT_MAX_RESULTS, COMPLEXITY_LIMIT_CEILINGS.maxResults),
  /** Only nodes whose file is this file or lives under this directory. */
  scope: ScopeSchema.optional(),
});

export type ComplexityOptions = z.input<typeof ComplexityOptionsSchema>;

export interface ComplexityRow {
  /** The graph node ID of the function, method or test. */
  readonly symbolId: string;
  readonly qualifiedName: string;
  readonly kind: string;
  /** Workspace-relative path of the file; absent when the node carries no location. */
  readonly path?: string;
  readonly line?: number;
  readonly cyclomatic: number;
}

export interface ComplexityResult {
  readonly snapshotId: string;
  /** Highest value first, then qualified name, path, line and node ID. */
  readonly rows: readonly ComplexityRow[];
  /** Counted over the whole scope, not only over the listed rows. */
  readonly totals: {
    readonly functionsWithMetric: number;
    /** Functions, methods and tests in scope without a usable `cyclomatic` value. */
    readonly functionsWithoutMetric: number;
    readonly aboveThreshold: number;
  };
  readonly truncated: boolean;
  readonly truncatedBy: readonly "maxResults"[];
  readonly limits: { readonly minCyclomatic: number; readonly maxResults: number };
}

/** The metric of a node, or undefined when the key is missing or is not an integer in 1..100000. */
function metricOf(node: GraphNode): number | undefined {
  const value = node.attributes["cyclomatic"];
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_CYCLOMATIC
    ? value
    : undefined;
}

function compareRows(a: ComplexityRow, b: ComplexityRow): number {
  return (
    b.cyclomatic - a.cyclomatic ||
    cmp(a.qualifiedName, b.qualifiedName) ||
    cmp(a.path ?? "", b.path ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    cmp(a.symbolId, b.symbolId)
  );
}

export function findComplexityHotspots(snapshot: SnapshotGraph, rawOptions?: ComplexityOptions): ComplexityResult {
  const options = parseInsightOptions(ComplexityOptionsSchema, rawOptions, "findComplexityHotspots");
  assertQueryableSnapshot(snapshot, "complexity analysis");

  const sink = new BoundedSorted<ComplexityRow>(options.maxResults, compareRows);
  let withMetric = 0;
  let withoutMetric = 0;
  for (const node of snapshot.nodes) {
    if (!METRIC_KINDS.has(node.kind)) continue;
    const path = nodePath(node);
    if (options.scope !== undefined && (path === undefined || !dirContains(options.scope, path))) continue;
    const cyclomatic = metricOf(node);
    if (cyclomatic === undefined) {
      withoutMetric += 1;
      continue;
    }
    withMetric += 1;
    if (cyclomatic < options.minCyclomatic) continue;
    sink.add({
      symbolId: node.id,
      qualifiedName: node.qualifiedName,
      kind: node.kind,
      ...(path === undefined ? {} : { path }),
      ...(node.location === undefined ? {} : { line: node.location.startLine }),
      cyclomatic,
    });
  }

  const truncated = sink.total > options.maxResults;
  return {
    snapshotId: snapshot.meta.id,
    rows: sink.result().slice(0, options.maxResults),
    totals: { functionsWithMetric: withMetric, functionsWithoutMetric: withoutMetric, aboveThreshold: sink.total },
    truncated,
    truncatedBy: truncated ? ["maxResults"] : [],
    limits: { minCyclomatic: options.minCyclomatic, maxResults: options.maxResults },
  };
}
