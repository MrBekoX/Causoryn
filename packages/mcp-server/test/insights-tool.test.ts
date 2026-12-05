import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  DEPENDENCY_DEFAULT_MAX_FINDINGS,
  INSIGHT_LISTED_ITEMS_CEILING,
} from "../src/tools/insights/data-schemas.js";
import {
  commitHistory,
  connectWorkspace,
  createInsightsWorkspace,
  writeProject,
  type Connected,
  type InsightsWorkspace,
  type ToolEnvelope,
} from "./insights-fixture.js";

/**
 * D17-D23 over MCP: `causoryn_insights` answers dead code, manifest vs usage and
 * the rename / safe-delete previews from the latest published snapshot, through
 * the real in-memory MCP client with the output schema enforced
 * (`outputSchemaProfile: "full"`), so a data shape that drifts from the declared
 * schema fails here.
 */

const TOOL = "causoryn_insights";

interface Candidate {
  readonly qualifiedName: string;
  readonly kind: string;
  readonly confidence: string;
  readonly reasons: readonly string[];
  readonly evidenceIds: readonly string[];
}

function dataOf(envelope: ToolEnvelope): Record<string, unknown> {
  expect(envelope.error, JSON.stringify(envelope.error)).toBeNull();
  expect(envelope.data).not.toBeNull();
  return envelope.data as Record<string, unknown>;
}

describe("causoryn_insights", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;
  const envelopes: ToolEnvelope[] = [];

  async function call(args: Record<string, unknown>): Promise<ToolEnvelope> {
    const envelope = await conn.call(TOOL, args);
    envelopes.push(envelope);
    return envelope;
  }

  function nodeNamed(simpleName: string): string {
    const read = conn.context.repository.getLatestPublished("default");
    const node = read?.snapshot.nodes.find(
      (candidate) => candidate.kind === "Function" && candidate.qualifiedName.endsWith(simpleName),
    );
    if (node === undefined) throw new Error(`fixture function ${simpleName} is not in the snapshot`);
    return node.qualifiedName;
  }

  beforeAll(async () => {
    workspace = createInsightsWorkspace();
    commitHistory(workspace);
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  it("is registered in the insights profile as a read-only, idempotent, closed-world tool", async () => {
    const tools = (await conn.client.listTools()).tools;
    const tool = tools.find((candidate) => candidate.name === TOOL);
    expect(tool).toBeDefined();
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
      destructiveHint: false,
    });
    expect(tools.map((candidate) => candidate.name)).toContain("causoryn_git_insights");
    expect(tools).toHaveLength(13);
  });

  it("the tool description says the results are candidates, never proof, and that nothing is edited", async () => {
    const tool = (await conn.client.listTools()).tools.find((candidate) => candidate.name === TOOL);
    expect(tool?.description).toMatch(/candidates/i);
    expect(tool?.description).toMatch(/never proof/i);
    expect(tool?.description).toMatch(/nothing is edited/i);
  });

  it("dead_code: lists labelled candidates with reasons and evidence, never a verified verdict", async () => {
    const envelope = await call({ mode: "dead_code" });
    const data = dataOf(envelope);
    expect(data["mode"]).toBe("dead_code");
    expect(envelope.snapshotId).toBe(data["snapshotId"]);
    const candidates = data["candidates"] as readonly Candidate[];
    const unused = candidates.find((candidate) => candidate.qualifiedName.endsWith("unusedHelper"));
    expect(unused, JSON.stringify(candidates.map((candidate) => candidate.qualifiedName))).toBeDefined();
    for (const candidate of candidates) {
      expect(["low", "medium", "high"]).toContain(candidate.confidence);
      expect(candidate.reasons.length).toBeGreaterThan(0);
      expect(Array.isArray(candidate.evidenceIds)).toBe(true);
    }
    expect(String(data["notice"])).toMatch(/candidate/i);
    expect(String(data["notice"])).toMatch(/cannot (prove|see)|not proof/i);
    expect(typeof data["truncated"]).toBe("boolean");
    expect(Array.isArray(data["truncatedBy"])).toBe(true);
    expect(data["limits"]).toMatchObject({ maxResults: 100 });
    // The per-language coverage rows are passed through: a language nothing was judged for says so.
    expect(Array.isArray(data["coverage"])).toBe(true);
    expect(JSON.stringify(data)).not.toMatch(/"verdict":"safe"|verified dead|"deadCode"/i);
  });

  it("dead_code: maxResults limits the list, says so in data and in a warning", async () => {
    const full = dataOf(await call({ mode: "dead_code" }));
    const total = (full["summary"] as { candidateCount: number }).candidateCount;
    expect(total).toBeGreaterThan(1);
    const envelope = await call({ mode: "dead_code", maxResults: 1 });
    const data = dataOf(envelope);
    expect((data["candidates"] as unknown[]).length).toBe(1);
    expect(data["truncated"]).toBe(true);
    expect(data["truncatedBy"]).toContain("maxResults");
    expect(envelope.warnings.some((warning) => /truncated/i.test(warning))).toBe(true);
  });

  it("dead_code: includeSymbols=false keeps file candidates only", async () => {
    const data = dataOf(await call({ mode: "dead_code", includeSymbols: false }));
    for (const candidate of data["candidates"] as readonly Candidate[]) {
      expect(candidate.kind).toBe("File");
    }
  });

  it("dependencies: reports the declared-but-unused dependency from the workspace manifest", async () => {
    const envelope = await call({ mode: "dependencies" });
    const data = dataOf(envelope);
    expect(data["mode"]).toBe("dependencies");
    const findings = data["findings"] as ReadonlyArray<{
      kind: string;
      name: string;
      manifestPath: string;
      confidence: string;
      reasons: readonly string[];
    }>;
    const unused = findings.find((finding) => finding.name === "left-pad");
    expect(unused, JSON.stringify(findings)).toMatchObject({
      kind: "unused-declared",
      manifestPath: "package.json",
    });
    expect(findings.some((finding) => finding.name === "lodash" && finding.kind === "unused-declared")).toBe(false);
    expect(data["manifests"]).toMatchObject({ read: 1, skipped: 0 });
    expect(String(data["notice"])).toMatch(/imports? the graph recorded|declared/i);
  });

  it("dependencies: the library's real limits equal the mirrors the empty result uses", async () => {
    const data = dataOf(await call({ mode: "dependencies" }));
    expect(data["limits"]).toEqual({
      maxFindings: DEPENDENCY_DEFAULT_MAX_FINDINGS,
      maxListedItems: INSIGHT_LISTED_ITEMS_CEILING,
    });
  });

  it("rename_preview: lists declaration and reference sites with resolution labels and edits nothing", async () => {
    const symbol = nodeNamed("helper");
    const data = dataOf(await call({ mode: "rename_preview", symbol, newName: "helperRenamed" }));
    expect(data["mode"]).toBe("rename_preview");
    expect(data["status"]).toBe("ok");
    const files = data["files"] as ReadonlyArray<{
      relativePath: string;
      sites: ReadonlyArray<{ kind: string; resolution: string; confidence: string; startLine: number }>;
    }>;
    const sites = files.flatMap((file) => file.sites);
    expect(sites.some((site) => site.kind === "declaration")).toBe(true);
    expect(sites.some((site) => site.kind === "reference")).toBe(true);
    for (const site of sites) {
      expect(["verified", "heuristic", "unresolved", "declaration"]).toContain(site.resolution);
      expect(["low", "medium", "high"]).toContain(site.confidence);
    }
    expect(files.map((file) => file.relativePath)).toContain("src/index.ts");
    expect(String(data["notice"])).toMatch(/preview/i);
    expect(String(data["notice"])).toMatch(/does not (edit|change|rename)/i);
    expect(JSON.stringify(data)).not.toMatch(/safe rename/i);
  });

  it("rename_preview: an invalid new name is a normal result with status invalid-name", async () => {
    const symbol = nodeNamed("helper");
    const data = dataOf(await call({ mode: "rename_preview", symbol, newName: "1 not valid" }));
    expect(data["status"]).toBe("invalid-name");
  });

  it("delete_preview: a used symbol is blocked, an unused one never gets a plain 'safe'", async () => {
    const used = dataOf(await call({ mode: "delete_preview", symbol: nodeNamed("helper") }));
    expect(used["mode"]).toBe("delete_preview");
    expect(used["verdict"]).toBe("blocked");
    expect((used["blockingUsages"] as unknown[]).length).toBeGreaterThan(0);

    const unused = dataOf(await call({ mode: "delete_preview", symbol: nodeNamed("unusedHelper") }));
    expect(["no_known_usage", "unsure"]).toContain(unused["verdict"]);
    expect(unused["verdict"]).not.toBe("safe");
    expect(String(unused["notice"])).toMatch(/graph/i);
    expect(String(unused["notice"])).toMatch(/not (proof|a guarantee)|cannot see|invisible/i);
    expect(unused["limits"]).toMatchObject({ maxSites: 500 });
  });

  it("delete_preview: includeImpact=false omits the impact summary", async () => {
    const data = dataOf(
      await call({ mode: "delete_preview", symbol: nodeNamed("helper"), includeImpact: false }),
    );
    expect(data["impact"]).toBeUndefined();
  });

  it("an unknown symbol is SYMBOL_NOT_FOUND with guidance that names only core tools", async () => {
    const envelope = await call({ mode: "rename_preview", symbol: "does.not.Exist", newName: "x" });
    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("SYMBOL_NOT_FOUND");
    expect(envelope.error?.userAction).toMatch(/causoryn_(map_system|find_symbols|status)/);
    const delete_ = await call({ mode: "delete_preview", symbol: "does.not.Exist" });
    expect(delete_.error?.code).toBe("SYMBOL_NOT_FOUND");
  });

  it("is deterministic: the same call twice gives byte-identical data", async () => {
    const first = await call({ mode: "dead_code" });
    const second = await call({ mode: "dead_code" });
    expect(JSON.stringify(second.data)).toBe(JSON.stringify(first.data));
    const depsA = await call({ mode: "dependencies" });
    const depsB = await call({ mode: "dependencies" });
    expect(JSON.stringify(depsB.data)).toBe(JSON.stringify(depsA.data));
  });

  it("never leaks an absolute workspace path and never writes into the workspace", () => {
    const rootForward = workspace.root.split("\\").join("/");
    for (const envelope of envelopes) {
      const text = JSON.stringify(envelope);
      expect(text).not.toContain(workspace.root);
      expect(text).not.toContain(rootForward);
      expect(text).not.toContain(JSON.stringify(workspace.root).slice(1, -1));
    }
    expect(workspace.git(["status", "--porcelain", "--untracked-files=all"]).trim()).toBe("");
  });
});

describe("causoryn_insights without a manifest", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;

  beforeAll(async () => {
    workspace = createInsightsWorkspace({ git: false });
    workspace.write("src/a.ts", "export function a(): number {\n  return 1;\n}\n");
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  it("dependencies: an empty, honest result with a warning, not an error and not a stub", async () => {
    const envelope = await conn.call(TOOL, { mode: "dependencies" });
    expect(envelope.error).toBeNull();
    const data = envelope.data as Record<string, unknown>;
    expect(data["findings"]).toEqual([]);
    expect(data["manifests"]).toMatchObject({ read: 0 });
    expect(data["evaluated"]).toBe(false);
    expect(data["limits"]).toEqual({
      maxFindings: DEPENDENCY_DEFAULT_MAX_FINDINGS,
      maxListedItems: INSIGHT_LISTED_ITEMS_CEILING,
    });
    expect(envelope.status).toBe("partial");
    expect(envelope.warnings.some((warning) => /no supported manifest/i.test(warning))).toBe(true);
    expect(String(data["notice"])).toMatch(/not evaluated|no manifest/i);
  });

  it("dead_code still runs and says so when nothing is known about entry points", async () => {
    const envelope = await conn.call(TOOL, { mode: "dead_code" });
    expect(envelope.error).toBeNull();
    expect((envelope.data as Record<string, unknown>)["mode"]).toBe("dead_code");
  });
});

describe("causoryn_insights with a manifest path the library cannot accept", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;
  const TOO_LONG_PATH = `${"d/".repeat(520)}package.json`;

  beforeAll(async () => {
    workspace = createInsightsWorkspace({ git: false });
    writeProject(workspace, 1);
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  /** The inventory lists one more manifest whose relative path is longer than the library's 1024 characters. */
  function listOverlongManifest(): void {
    const repository = conn.context.repository;
    const original = repository.listFiles.bind(repository);
    vi.spyOn(repository, "listFiles").mockImplementation((workspaceId) => {
      const files = original(workspaceId);
      const template = files[0];
      if (template === undefined) throw new Error("the fixture inventory is empty");
      return [...files, { ...template, relativePath: TOO_LONG_PATH }];
    });
  }

  it.each(["dead_code", "dependencies"] as const)(
    "%s: skips it, counts it, warns and finishes as partial instead of failing the call",
    async (mode) => {
      listOverlongManifest();

      const envelope = await conn.call(TOOL, { mode });

      expect(envelope.error, JSON.stringify(envelope.error)).toBeNull();
      expect(envelope.status).toBe("partial");
      const manifests = (envelope.data as Record<string, unknown>)["manifests"] as {
        found: number;
        read: number;
        skipped: number;
        skippedBy: Record<string, number>;
        paths: readonly string[];
      };
      expect(manifests.skippedBy["pathTooLong"]).toBe(1);
      expect(manifests.skipped).toBe(1);
      expect(manifests.found).toBe(manifests.read + 1);
      expect(manifests.paths).not.toContain(TOO_LONG_PATH);
      expect(envelope.warnings.some((warning) => /path/i.test(warning) && /1024/.test(warning))).toBe(true);
    },
  );
});

describe("causoryn_insights with a manifest that names huge entry points", { timeout: 120_000 }, () => {
  const HUGE = 250_000;
  let workspace: InsightsWorkspace;
  let conn: Connected;

  beforeAll(async () => {
    workspace = createInsightsWorkspace({ git: false });
    workspace.write("src/a.ts", "export function a(): number {\n  return 1;\n}\n");
    workspace.write(
      "package.json",
      JSON.stringify({
        name: "hostile",
        version: "1.0.0",
        bin: {
          one: `./${"x".repeat(HUGE)}.js`,
          two: `./${"y".repeat(HUGE)}.js`,
          three: `./${"z".repeat(HUGE)}.js`,
          short: "./missing/short.js",
        },
      }),
    );
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  it("clips every unmatched entry, keeps the total, says it clipped, and keeps the response small", async () => {
    const raw = await conn.raw(TOOL, { mode: "dead_code" });
    const envelope = raw.structuredContent as unknown as ToolEnvelope;
    expect(envelope.error, JSON.stringify(envelope.error)?.slice(0, 500)).toBeNull();
    const entryPoints = (envelope.data as Record<string, unknown>)["entryPoints"] as {
      unmatched: ReadonlyArray<{ manifestPath: string; entry: string }>;
      totals: { unmatched: number };
    };
    expect(entryPoints.totals.unmatched).toBe(4);
    expect(entryPoints.unmatched).toHaveLength(4);
    for (const row of entryPoints.unmatched) expect(row.entry.length).toBeLessThanOrEqual(256);
    expect(entryPoints.unmatched.filter((row) => row.entry.endsWith("..."))).toHaveLength(3);
    expect(entryPoints.unmatched.map((row) => row.entry)).toContain("missing/short.js");
    expect(envelope.warnings.some((warning) => /clipped/i.test(warning) && /3/.test(warning))).toBe(true);
    // Both copies of the result (structured content and text block) stay far below the hostile input.
    expect(JSON.stringify(raw).length).toBeLessThan(100_000);
  });
});
