import { statSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  commitHistory,
  connectWorkspace,
  createInsightsWorkspace,
  type Connected,
  type InsightsWorkspace,
  type ToolEnvelope,
} from "./insights-fixture.js";

/**
 * D17 churn + coupling and D19 CODEOWNERS ownership over MCP: `causoryn_git_insights`
 * reads a real temp repository through the hardened read-only git reader and keeps the
 * published snapshot's file list as the scope. In-memory client, output schema enforced.
 */

const TOOL = "causoryn_git_insights";
const COMMIT_ID = /^[0-9a-f]{40,64}$/;

function dataOf(envelope: ToolEnvelope): Record<string, unknown> {
  expect(envelope.error, JSON.stringify(envelope.error)).toBeNull();
  return envelope.data as Record<string, unknown>;
}

describe("causoryn_git_insights", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;
  let tip = "";
  const envelopes: ToolEnvelope[] = [];

  async function call(args: Record<string, unknown>): Promise<ToolEnvelope> {
    const envelope = await conn.call(TOOL, args);
    envelopes.push(envelope);
    return envelope;
  }

  beforeAll(async () => {
    workspace = createInsightsWorkspace();
    tip = commitHistory(workspace);
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  it("is registered as a read-only, idempotent, closed-world tool", async () => {
    const tool = (await conn.client.listTools()).tools.find((candidate) => candidate.name === TOOL);
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
      destructiveHint: false,
    });
  });

  it("churn: counts revisions per snapshot file with evidence commits and the history window", async () => {
    const data = dataOf(await call({ mode: "churn", minRevisions: 2 }));
    expect(data["mode"]).toBe("churn");
    expect(data["commit"]).toBe(tip);
    const files = data["files"] as ReadonlyArray<{
      path: string;
      revisions: number;
      evidenceCommits: readonly string[];
      authors: number | null;
    }>;
    const util = files.find((file) => file.path === "src/util.ts");
    expect(util, JSON.stringify(files)).toBeDefined();
    expect(util?.revisions).toBe(4);
    expect(util?.evidenceCommits.length).toBeGreaterThan(0);
    for (const id of util?.evidenceCommits ?? []) expect(id).toMatch(COMMIT_ID);
    expect(data["window"]).toMatchObject({ commitsInWindow: 4, mergePolicy: "skip-merges" });
    expect(String(data["notice"])).toMatch(/history/i);
    expect(typeof data["truncated"]).toBe("boolean");
  });

  it("churn: sizeProxy bytes weights by the inventory's file size, symbols by the symbol count", async () => {
    const bytes = dataOf(await call({ mode: "churn", minRevisions: 2, sizeProxy: "bytes" }));
    const symbols = dataOf(await call({ mode: "churn", minRevisions: 2, sizeProxy: "symbols" }));
    expect(bytes["sizeProxy"]).toBe("bytes");
    expect(symbols["sizeProxy"]).toBe("symbols");
    const sizeOf = (data: Record<string, unknown>): number | null | undefined =>
      (data["files"] as ReadonlyArray<{ path: string; sizeValue: number | null }>).find(
        (file) => file.path === "src/util.ts",
      )?.sizeValue;
    const onDisk = statSync(path.join(workspace.root, "src", "util.ts")).size;
    expect(sizeOf(bytes)).toBe(onDisk);
    expect(sizeOf(symbols)).not.toBe(onDisk);
    expect(typeof sizeOf(symbols)).toBe("number");
  });

  it("coupling: reports the files that always change together with their degree and shared revisions", async () => {
    const data = dataOf(
      await call({ mode: "coupling", minRevisions: 2, minSharedRevisions: 2, minDegree: 10 }),
    );
    expect(data["mode"]).toBe("coupling");
    const pairs = data["pairs"] as ReadonlyArray<{
      a: string;
      b: string;
      sharedRevisions: number;
      degree: number;
      evidenceCommits: readonly string[];
    }>;
    const pair = pairs.find((candidate) => candidate.a === "src/index.ts" && candidate.b === "src/util.ts");
    expect(pair, JSON.stringify(pairs)).toBeDefined();
    expect(pair?.sharedRevisions).toBe(4);
    expect(pair?.degree).toBe(100);
    expect(pair?.evidenceCommits.length).toBeGreaterThan(0);
    expect(data["thresholds"]).toMatchObject({ minRevisions: 2, minSharedRevisions: 2, minDegree: 10 });
  });

  it("ownership: takes owners from CODEOWNERS only and reports unowned files", async () => {
    const data = dataOf(await call({ mode: "ownership" }));
    expect(data["mode"]).toBe("ownership");
    expect(data["source"]).toMatchObject({ path: "CODEOWNERS" });
    const owners = (data["owners"] as ReadonlyArray<{ owner: string; files: number }>).map(
      (entry) => entry.owner,
    );
    expect(owners).toContain("@team-all");
    expect(owners).toContain("@team-util");
    const files = data["files"] as ReadonlyArray<{ path: string; owners: readonly string[] }>;
    expect(files.find((file) => file.path === "src/util.ts")?.owners).toEqual(["@team-util"]);
    expect(data["unowned"]).toMatchObject({ total: 0 });
    expect(data["totals"]).toMatchObject({ unowned: 0, notEvaluated: 0 });
  });

  it("ownership: ref working-tree reads the checked-out CODEOWNERS", async () => {
    const data = dataOf(await call({ mode: "ownership", ref: "working-tree" }));
    expect(data["source"]).toMatchObject({ path: "CODEOWNERS" });
  });

  it.each([
    { mode: "churn", minRevisions: 1 },
    { mode: "coupling", minRevisions: 2, minSharedRevisions: 2, minDegree: 10 },
    { mode: "ownership" },
  ])("is deterministic: %j gives the same data twice", async (args) => {
    const first = dataOf(await call(args));
    const second = dataOf(await call(args));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("never returns an author name or e-mail address", () => {
    for (const envelope of envelopes) {
      const text = JSON.stringify(envelope);
      expect(text).not.toContain("Fixture Author");
      expect(text).not.toContain("causoryn.invalid");
    }
  });

  it("an unknown ref is INVALID_REVISION; a malformed ref is rejected before git runs", async () => {
    const unknown = await call({ mode: "churn", ref: "no-such-branch" });
    expect(unknown.status).toBe("error");
    expect(unknown.error?.code).toBe("INVALID_REVISION");
    const malformed = await call({ mode: "churn", ref: "--upload-pack=evil" });
    expect(malformed.status).toBe("error");
    expect(["INVALID_ARGUMENT", "INVALID_REVISION"]).toContain(malformed.error?.code);
  });

  it.each(["churn", "coupling", "ownership"])(
    "%s: refs that look like options, contain control characters or spaces never reach git",
    async (mode) => {
      for (const ref of ["--upload-pack=evil", "-h", "HEAD\nmain", "HEAD main", "a\u0000b", "HEAD;rm -rf x", "$(id)"]) {
        const envelope = await call({ mode, ref });
        expect(envelope.status, `${mode} ${JSON.stringify(ref)}`).toBe("error");
        expect(["INVALID_ARGUMENT", "INVALID_REVISION"]).toContain(envelope.error?.code);
      }
    },
  );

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

describe("causoryn_git_insights without a git repository", { timeout: 120_000 }, () => {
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

  it.each(["churn", "coupling", "ownership"] as const)(
    "%s answers INVALID_REVISION with a fixed, path-free message and git-specific guidance",
    async (mode) => {
      const envelope = await conn.call(TOOL, { mode });
      expect(envelope.status).toBe("error");
      expect(envelope.error?.code).toBe("INVALID_REVISION");
      const text = JSON.stringify(envelope);
      expect(text).not.toContain(workspace.root);
      expect(envelope.error?.userAction).toMatch(/git/i);
      expect(envelope.error?.userAction).not.toMatch(/causoryn_(compare|architecture|wiki)/);
    },
  );
});
