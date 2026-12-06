import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { COMPLEXITY_NO_METRIC_WARNING } from "../src/tools/insights/insights.js";
import {
  connectWorkspace,
  createInsightsWorkspace,
  type Connected,
  type InsightsWorkspace,
  type ToolEnvelope,
} from "./insights-fixture.js";

/**
 * WP9c over MCP: `causoryn_insights` mode `complexity` lists the cyclomatic hotspots the
 * analyzers attached to Function, Method and Test nodes, through the real in-memory MCP
 * client with the output schema enforced (`outputSchemaProfile: "full"`).
 */

const TOOL = "causoryn_insights";

interface Row {
  readonly symbolId: string;
  readonly qualifiedName: string;
  readonly kind: string;
  readonly path: string;
  readonly line: number;
  readonly cyclomatic: number;
}

const HOT_TS = [
  "export function hotspot(a: number): number {",
  "  let n = 0;",
  ...Array.from({ length: 11 }, (_, index) => `  if (a > ${String(index)}) n += ${String(index)};`),
  "  return n;",
  "}",
  "",
  "export class Engine {",
  "  run(a: boolean, b: boolean, c: boolean, d: boolean): boolean {",
  "    return a && b && c && d && a && b && c && d && a && b && c;",
  "  }",
  "}",
  "",
].join("\n");

const CALM_TS = [
  "export function calm(): number {",
  "  return 1;",
  "}",
  "",
  "export interface Sized {",
  "  size(): number;",
  "}",
  "",
].join("\n");

function dataOf(envelope: ToolEnvelope): Record<string, unknown> {
  expect(envelope.error, JSON.stringify(envelope.error)).toBeNull();
  expect(envelope.data).not.toBeNull();
  return envelope.data as Record<string, unknown>;
}

describe("causoryn_insights mode complexity", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;

  const call = (args: Record<string, unknown>): Promise<ToolEnvelope> => conn.call(TOOL, { mode: "complexity", ...args });
  const rowsOf = (data: Record<string, unknown>): readonly Row[] => data["rows"] as readonly Row[];

  beforeAll(async () => {
    workspace = createInsightsWorkspace({ git: false });
    workspace.write("src/hot.ts", HOT_TS);
    workspace.write("lib/calm.ts", CALM_TS);
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  it("lists the functions at or above the default threshold 10, highest first, with the contract row shape", async () => {
    const envelope = await call({});
    const data = dataOf(envelope);
    expect(data["mode"]).toBe("complexity");
    expect(envelope.snapshotId).toBe(data["snapshotId"]);
    expect(rowsOf(data)).toEqual([
      { symbolId: expect.any(String), qualifiedName: "hotspot", kind: "Function", path: "src/hot.ts", line: 1, cyclomatic: 12 },
      { symbolId: expect.any(String), qualifiedName: "Engine.run", kind: "Method", path: "src/hot.ts", line: 18, cyclomatic: 11 },
    ]);
    expect(data["limits"]).toEqual({ minCyclomatic: 10, maxResults: 50 });
    expect(data["truncated"]).toBe(false);
    expect(data["truncatedBy"]).toEqual([]);
  });

  it("reports the totals over the whole scope, including functions without a metric", async () => {
    const data = dataOf(await call({}));
    // hotspot, Engine.run, calm carry the metric; the interface method Sized.size has no body.
    expect(data["totals"]).toEqual({ functionsWithMetric: 3, functionsWithoutMetric: 1, aboveThreshold: 2 });
  });

  it("says the value is a metric, not a quality verdict", async () => {
    const notice = String(dataOf(await call({}))["notice"]);
    expect(notice).toMatch(/metric/i);
    expect(notice).toMatch(/not a (quality )?verdict|not a quality/i);
  });

  it("minCyclomatic widens the list; a function without a metric is never listed as a zero", async () => {
    const data = dataOf(await call({ minCyclomatic: 1 }));
    expect(rowsOf(data).map((row) => [row.qualifiedName, row.cyclomatic])).toEqual([
      ["hotspot", 12],
      ["Engine.run", 11],
      ["calm", 1],
    ]);
    expect(rowsOf(data).some((row) => row.qualifiedName === "Sized.size")).toBe(false);
  });

  it("maxResults cuts the list and says so in the data and in a warning", async () => {
    const envelope = await call({ minCyclomatic: 1, maxResults: 1 });
    const data = dataOf(envelope);
    expect(rowsOf(data)).toHaveLength(1);
    expect(data["truncated"]).toBe(true);
    expect(data["truncatedBy"]).toContain("maxResults");
    expect(envelope.warnings.some((warning) => /truncated/i.test(warning))).toBe(true);
    expect((data["totals"] as { aboveThreshold: number }).aboveThreshold).toBe(3);
  });

  it("scope narrows rows and totals to a directory or one file", async () => {
    const lib = dataOf(await call({ scope: "lib" }));
    expect(rowsOf(lib)).toEqual([]);
    expect(lib["totals"]).toEqual({ functionsWithMetric: 1, functionsWithoutMetric: 1, aboveThreshold: 0 });
    const file = dataOf(await call({ scope: "src/hot.ts", minCyclomatic: 11 }));
    expect(rowsOf(file).map((row) => row.qualifiedName)).toEqual(["hotspot", "Engine.run"]);
    const dir = dataOf(await call({ scope: "src/" }));
    expect(rowsOf(dir)).toHaveLength(2);
  });

  it("warns with fixed text when a function carries no metric, and stays quiet when all have one", async () => {
    const mixed = await call({});
    expect(mixed.warnings).toContain(COMPLEXITY_NO_METRIC_WARNING);
    expect(COMPLEXITY_NO_METRIC_WARNING).toMatch(/no cyclomatic value/i);
    expect(COMPLEXITY_NO_METRIC_WARNING).toMatch(/functionsWithoutMetric/);
    const complete = await call({ scope: "src" });
    expect(complete.warnings).not.toContain(COMPLEXITY_NO_METRIC_WARNING);
  });

  it("never puts an absolute path into the data", async () => {
    const text = JSON.stringify(dataOf(await call({ minCyclomatic: 1 })));
    expect(text).not.toContain(workspace.root);
    expect(text).not.toMatch(/[A-Za-z]:[\\/]/);
  });

  it("is deterministic across calls", async () => {
    const first = JSON.stringify(dataOf(await call({ minCyclomatic: 1 })));
    const second = JSON.stringify(dataOf(await call({ minCyclomatic: 1 })));
    expect(second).toBe(first);
  });

  it.each([["../outside"], ["/etc"], ["C:\\work\\repo"], ["."], ["src/../../x"]])(
    "scope %j is an INVALID_ARGUMENT result, not a new error code",
    async (scope) => {
      const envelope = await call({ scope });
      expect(envelope.status).toBe("error");
      expect(envelope.error?.code).toBe("INVALID_ARGUMENT");
      expect(envelope.error?.message).not.toContain(workspace.root);
    },
  );

  it("is part of the tool description and keeps the tool count of the insights profile", async () => {
    const tools = (await conn.client.listTools()).tools;
    expect(tools).toHaveLength(13);
    const tool = tools.find((candidate) => candidate.name === TOOL);
    expect(tool?.description).toMatch(/complexity/i);
    const properties = tool?.inputSchema.properties as { mode?: { enum?: string[] } } | undefined;
    expect(properties?.mode?.enum).toContain("complexity");
  });

  describe("cross-mode guards and ceilings", () => {
    it.each([
      [{ mode: "dead_code", minCyclomatic: 5 }, "minCyclomatic", "complexity"],
      [{ mode: "dead_code", scope: "src" }, "scope", "complexity"],
      [{ mode: "dependencies", minCyclomatic: 5 }, "minCyclomatic", "complexity"],
      [{ mode: "dependencies", scope: "src" }, "scope", "complexity"],
      [{ mode: "dependencies", maxResults: 5 }, "maxResults", "complexity"],
      [{ mode: "rename_preview", symbol: "x", newName: "y", scope: "src" }, "scope", "complexity"],
      [{ mode: "delete_preview", symbol: "x", minCyclomatic: 3 }, "minCyclomatic", "complexity"],
      [{ mode: "complexity", minConfidence: "high" }, "minConfidence", "dead_code"],
      [{ mode: "complexity", includeSymbols: false }, "includeSymbols", "dead_code"],
      [{ mode: "complexity", entryPoints: ["src/a.ts"] }, "entryPoints", "dead_code"],
      [{ mode: "complexity", maxFindings: 5 }, "maxFindings", "dependencies"],
      [{ mode: "complexity", symbol: "x" }, "symbol", "rename_preview"],
      [{ mode: "complexity", maxSites: 5 }, "maxSites", "rename_preview"],
      [{ mode: "complexity", includeImpact: true }, "includeImpact", "delete_preview"],
    ])("rejects %j: parameter %s is read by %s only", async (args, param, appliesTo) => {
      const result = await conn.raw(TOOL, args);
      expect(result.isError).toBeFalsy();
      const envelope = result.structuredContent as unknown as ToolEnvelope;
      expect(envelope.status).toBe("error");
      expect(envelope.error?.code).toBe("INVALID_ARGUMENT");
      const message = envelope.error?.message ?? "";
      expect(message).toContain(`parameter "${param}"`);
      expect(message).toContain("is not used by");
      expect(message).toContain(appliesTo);
    });

    it("accepts the mode's own parameters", async () => {
      const envelope = await call({ scope: "src", minCyclomatic: 2, maxResults: 3 });
      expect(envelope.error).toBeNull();
    });

    it.each([
      ["maxResults", 500],
      ["minCyclomatic", 100000],
    ])("%s: the ceiling %i is accepted, one above is a schema error", async (param, ceiling) => {
      const at = await conn.raw(TOOL, { mode: "complexity", [param]: ceiling });
      expect(at.isError, JSON.stringify(at.content)).toBeFalsy();
      const above = await conn.raw(TOOL, { mode: "complexity", [param]: ceiling + 1 });
      expect(above.isError).toBe(true);
      expect(JSON.stringify(above.content)).toContain(param);
    });

    it.each([[0], [-1], [1.5]])("minCyclomatic %d is a schema error", async (value) => {
      const result = await conn.raw(TOOL, { mode: "complexity", minCyclomatic: value });
      expect(result.isError).toBe(true);
    });

    it("scope longer than 1024 characters is a schema error", async () => {
      const result = await conn.raw(TOOL, { mode: "complexity", scope: "a".repeat(1025) });
      expect(result.isError).toBe(true);
    });
  });
});
