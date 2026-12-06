import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  connectWorkspace,
  createInsightsWorkspace,
  type Connected,
  type InsightsWorkspace,
} from "./insights-fixture.js";

/**
 * A7 for the new tools: a parameter that only some modes read is rejected with
 * INVALID_ARGUMENT (naming the parameter and where it applies) in every other
 * mode, a mode's required parameters are demanded, and the library ceilings are
 * hard limits at the schema.
 */

const GUARD_MARKER = "is not used by";

interface RejectRow {
  readonly tool: string;
  readonly base: Record<string, unknown>;
  readonly param: string;
  readonly value: unknown;
  readonly appliesTo: string;
}

const DEAD = { mode: "dead_code" };
const DEPS = { mode: "dependencies" };
const RENAME = { mode: "rename_preview", symbol: "x", newName: "y" };
const DELETE = { mode: "delete_preview", symbol: "x" };

const INSIGHTS_ROWS: readonly RejectRow[] = [
  ...(
    [
      ["symbol", "x", "rename_preview"],
      ["newName", "y", "rename_preview"],
      ["maxSites", 5, "rename_preview"],
      ["includeImpact", true, "delete_preview"],
      ["maxFindings", 5, "dependencies"],
    ] as const
  ).map(([param, value, appliesTo]): RejectRow => ({ tool: "causoryn_insights", base: DEAD, param, value, appliesTo })),
  ...(
    [
      ["maxResults", 5, "dead_code"],
      ["minConfidence", "high", "dead_code"],
      ["includeSymbols", false, "dead_code"],
      ["includeFiles", false, "dead_code"],
      ["entryPoints", ["src/a.ts"], "dead_code"],
      ["symbol", "x", "rename_preview"],
      ["newName", "y", "rename_preview"],
      ["maxSites", 5, "rename_preview"],
      ["includeImpact", true, "delete_preview"],
    ] as const
  ).map(([param, value, appliesTo]): RejectRow => ({ tool: "causoryn_insights", base: DEPS, param, value, appliesTo })),
  ...(
    [
      ["maxResults", 5, "dead_code"],
      ["minConfidence", "high", "dead_code"],
      ["includeSymbols", false, "dead_code"],
      ["includeFiles", false, "dead_code"],
      ["entryPoints", ["src/a.ts"], "dead_code"],
      ["maxFindings", 5, "dependencies"],
      ["includeImpact", true, "delete_preview"],
    ] as const
  ).map(([param, value, appliesTo]): RejectRow => ({ tool: "causoryn_insights", base: RENAME, param, value, appliesTo })),
  ...(
    [
      ["maxResults", 5, "dead_code"],
      ["entryPoints", ["src/a.ts"], "dead_code"],
      ["maxFindings", 5, "dependencies"],
      ["newName", "y", "rename_preview"],
    ] as const
  ).map(([param, value, appliesTo]): RejectRow => ({ tool: "causoryn_insights", base: DELETE, param, value, appliesTo })),
];

const CHURN = { mode: "churn" };
const COUPLING = { mode: "coupling" };
const OWNERSHIP = { mode: "ownership" };

const GIT_ROWS: readonly RejectRow[] = [
  ...(
    [
      ["minSharedRevisions", 2, "coupling"],
      ["minDegree", 10, "coupling"],
      ["maxChangeSetSize", 10, "coupling"],
      ["directoryDepth", 2, "ownership"],
      ["maxUnownedFiles", 10, "ownership"],
      ["maxFileEntries", 10, "ownership"],
    ] as const
  ).map(([param, value, appliesTo]): RejectRow => ({ tool: "causoryn_git_insights", base: CHURN, param, value, appliesTo })),
  ...(
    [
      ["sizeProxy", "bytes", "churn"],
      ["directoryDepth", 2, "ownership"],
      ["maxUnownedFiles", 10, "ownership"],
      ["maxFileEntries", 10, "ownership"],
    ] as const
  ).map(([param, value, appliesTo]): RejectRow => ({ tool: "causoryn_git_insights", base: COUPLING, param, value, appliesTo })),
  ...(
    [
      ["maxCommits", 10, "churn"],
      ["maxAgeDays", 10, "churn"],
      ["mergePolicy", "first-parent", "churn"],
      ["minRevisions", 2, "churn"],
      ["maxResults", 5, "churn"],
      ["sizeProxy", "bytes", "churn"],
      ["minSharedRevisions", 2, "coupling"],
      ["minDegree", 10, "coupling"],
      ["maxChangeSetSize", 10, "coupling"],
    ] as const
  ).map(([param, value, appliesTo]): RejectRow => ({ tool: "causoryn_git_insights", base: OWNERSHIP, param, value, appliesTo })),
];

const ACCEPT_ROWS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["causoryn_insights", { ...DEAD, maxResults: 5, minConfidence: "medium", includeSymbols: true, includeFiles: true, entryPoints: ["src/a.ts"] }],
  ["causoryn_insights", { ...DEPS, maxFindings: 5 }],
  ["causoryn_insights", { mode: "rename_preview", symbol: "does.not.Exist", newName: "y", maxSites: 5 }],
  ["causoryn_insights", { mode: "delete_preview", symbol: "does.not.Exist", maxSites: 5, includeImpact: false }],
  ["causoryn_git_insights", { ...CHURN, ref: "HEAD", maxCommits: 10, maxAgeDays: 10, mergePolicy: "skip-merges", minRevisions: 1, maxResults: 5, sizeProxy: "bytes" }],
  ["causoryn_git_insights", { ...COUPLING, ref: "HEAD", maxCommits: 10, maxAgeDays: 10, mergePolicy: "first-parent", minRevisions: 1, maxResults: 5, minSharedRevisions: 1, minDegree: 5, maxChangeSetSize: 10 }],
  ["causoryn_git_insights", { ...OWNERSHIP, ref: "HEAD", directoryDepth: 2, maxUnownedFiles: 10, maxFileEntries: 10 }],
];

/** Values one past each library ceiling, and the ceiling itself. */
const CEILING_ROWS: ReadonlyArray<{
  readonly tool: string;
  readonly base: Record<string, unknown>;
  readonly param: string;
  readonly ceiling: number;
}> = [
  { tool: "causoryn_insights", base: DEAD, param: "maxResults", ceiling: 500 },
  { tool: "causoryn_insights", base: DEPS, param: "maxFindings", ceiling: 1000 },
  { tool: "causoryn_insights", base: RENAME, param: "maxSites", ceiling: 2000 },
  { tool: "causoryn_insights", base: DELETE, param: "maxSites", ceiling: 2000 },
  { tool: "causoryn_git_insights", base: CHURN, param: "maxCommits", ceiling: 10_000 },
  { tool: "causoryn_git_insights", base: CHURN, param: "maxAgeDays", ceiling: 3650 },
  { tool: "causoryn_git_insights", base: CHURN, param: "maxResults", ceiling: 500 },
  { tool: "causoryn_git_insights", base: CHURN, param: "minRevisions", ceiling: 1000 },
  { tool: "causoryn_git_insights", base: COUPLING, param: "maxChangeSetSize", ceiling: 1000 },
  { tool: "causoryn_git_insights", base: COUPLING, param: "minSharedRevisions", ceiling: 1000 },
  { tool: "causoryn_git_insights", base: OWNERSHIP, param: "directoryDepth", ceiling: 4 },
  { tool: "causoryn_git_insights", base: OWNERSHIP, param: "maxUnownedFiles", ceiling: 5000 },
  { tool: "causoryn_git_insights", base: OWNERSHIP, param: "maxFileEntries", ceiling: 5000 },
];

describe("insights tools: cross-mode guards, required parameters and ceilings", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;

  beforeAll(async () => {
    workspace = createInsightsWorkspace();
    workspace.write("src/a.ts", "export function a(): number {\n  return 1;\n}\n");
    workspace.commit("one", "2024-03-01T10:00:00+00:00");
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  it.each([...INSIGHTS_ROWS, ...GIT_ROWS])(
    "rejects $param on $tool ($base.mode) and names where it applies",
    async (row) => {
      const result = await conn.raw(row.tool, { ...row.base, [row.param]: row.value });
      expect(result.isError).toBeFalsy();
      const envelope = result.structuredContent as { status: string; error: { code: string; message: string } | null };
      expect(envelope.status).toBe("error");
      expect(envelope.error?.code).toBe("INVALID_ARGUMENT");
      const message = envelope.error?.message ?? "";
      expect(message).toContain(`parameter "${row.param}"`);
      expect(message).toContain(GUARD_MARKER);
      expect(message).toContain(row.tool);
      expect(message).toContain(row.appliesTo);
    },
  );

  it.each(ACCEPT_ROWS)("accepts the mode's own parameters on %s (%j)", async (tool, args) => {
    const result = await conn.raw(tool, args);
    expect(result.isError).toBeFalsy();
    const envelope = result.structuredContent as { error: { code: string; message: string } | null };
    if (envelope.error !== null) {
      expect(envelope.error.message).not.toContain(GUARD_MARKER);
      expect(envelope.error.code).not.toBe("INVALID_ARGUMENT");
    }
  });

  it.each([
    [{ mode: "rename_preview", newName: "y" }, "symbol"],
    [{ mode: "rename_preview", symbol: "x" }, "newName"],
    [{ mode: "delete_preview" }, "symbol"],
  ])("demands the required parameter of %j", async (args, missing) => {
    const result = await conn.raw("causoryn_insights", args);
    const envelope = result.structuredContent as { status: string; error: { code: string; message: string } | null };
    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("INVALID_ARGUMENT");
    expect(envelope.error?.message).toContain(`"${missing}"`);
  });

  it.each(CEILING_ROWS)("$tool $param: the ceiling $ceiling is accepted, one above is a schema error", async (row) => {
    const at = await conn.raw(row.tool, { ...row.base, [row.param]: row.ceiling });
    expect(at.isError, JSON.stringify(at.content)).toBeFalsy();
    const above = await conn.raw(row.tool, { ...row.base, [row.param]: row.ceiling + 1 });
    expect(above.isError).toBe(true);
    expect(JSON.stringify(above.content)).toContain(row.param);
  });

  it("entryPoints items: 1024 characters (the library bound) are accepted, 1025 are a schema error", async () => {
    // The library rejects an entry over 1024 characters deep inside the call; the schema
    // must say so up front instead of advertising a larger bound.
    const at = await conn.raw("causoryn_insights", { ...DEAD, entryPoints: ["a".repeat(1024)] });
    expect(at.isError, JSON.stringify(at.content)).toBeFalsy();
    const above = await conn.raw("causoryn_insights", { ...DEAD, entryPoints: ["a".repeat(1025)] });
    expect(above.isError).toBe(true);
    expect(JSON.stringify(above.content)).toContain("entryPoints");
  });

  it.each([
    ["causoryn_insights", { mode: "unknown_mode" }],
    ["causoryn_insights", { mode: "dead_code", surprise: 1 }],
    ["causoryn_insights", { mode: "rename_preview", symbol: "", newName: "y" }],
    ["causoryn_git_insights", { mode: "churn", ref: "x".repeat(201) }],
    ["causoryn_git_insights", { mode: "bogus" }],
    ["causoryn_git_insights", { mode: "churn", mergePolicy: "everything" }],
  ])("rejects malformed input at the schema: %s %j", async (tool, args) => {
    const result = await conn.raw(tool, args);
    expect(result.isError).toBe(true);
  });
});
