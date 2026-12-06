import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  defaultGitProcessRunner,
  resetGitRuntimeCachesForTesting,
  setGitProcessRunnerForTesting,
} from "@causoryn/workspace/git";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  commitHistory,
  connectWorkspace,
  createInsightsWorkspace,
  type Connected,
  type InsightsWorkspace,
  type ToolEnvelope,
} from "./insights-fixture.js";

/**
 * How `causoryn_git_insights` reports the failures that are not the caller's fault:
 * a workspace root that is not the repository root, a git process stopped by its
 * time limit, and a CODEOWNERS file the server will not read. Real temp repository,
 * the real read-only git launcher (only the process runner is replaced where a
 * stopped process has to be simulated), in-memory MCP client, output schema enforced.
 */

const TOOL = "causoryn_git_insights";
const MODES = ["churn", "coupling", "ownership"] as const;

afterEach(() => {
  setGitProcessRunnerForTesting(undefined);
  resetGitRuntimeCachesForTesting();
});

describe("causoryn_git_insights when the workspace root is a subdirectory of the repository", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;

  beforeAll(async () => {
    workspace = createInsightsWorkspace();
    commitHistory(workspace);
    // The analysed root is `<repository>/src`, not the repository root.
    conn = await connectWorkspace(path.join(workspace.root, "src"));
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  it.each(MODES)("%s: INVALID_REVISION whose guidance says the workspace root must be the repository root", async (mode) => {
    const envelope = await conn.call(TOOL, { mode });
    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("INVALID_REVISION");
    expect(envelope.error?.userAction).toMatch(/workspace root must be the repository root/i);
    expect(JSON.stringify(envelope)).not.toContain(workspace.root);
  });
});

describe("causoryn_git_insights when git is stopped by its time limit", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;

  beforeAll(async () => {
    workspace = createInsightsWorkspace();
    commitHistory(workspace);
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  /** What `execFile` rejects with when its `timeout` expires: the child is killed with SIGTERM. */
  function stoppedByTimeout(): Error {
    return Object.assign(new Error("Command failed: git"), { killed: true, signal: "SIGTERM", code: null });
  }

  it.each([
    ["churn", "log"],
    ["coupling", "log"],
    ["ownership", "ls-tree"],
  ] as const)("%s: a stopped `git %s` is LIMIT_EXCEEDED with guidance to lower maxCommits or maxAgeDays", async (mode, subcommand) => {
    setGitProcessRunnerForTesting((file, args, options) =>
      args.includes(subcommand) ? Promise.reject(stoppedByTimeout()) : defaultGitProcessRunner(file, args, options),
    );

    const envelope = await conn.call(TOOL, { mode });

    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("LIMIT_EXCEEDED");
    expect(envelope.error?.message).not.toMatch(/ref could not be resolved/i);
    expect(envelope.error?.userAction).toContain("maxCommits");
    expect(envelope.error?.userAction).toContain("maxAgeDays");
    expect(envelope.error?.userAction).not.toMatch(/pass a ref/i);
    expect(JSON.stringify(envelope)).not.toContain(workspace.root);
  });

  it("a git failure that is not a stop is still INVALID_REVISION", async () => {
    setGitProcessRunnerForTesting((file, args, options) =>
      args.includes("log")
        ? Promise.reject(Object.assign(new Error("Command failed: git"), { code: 128, stderr: "fatal: bad object" }))
        : defaultGitProcessRunner(file, args, options),
    );

    const envelope = await conn.call(TOOL, { mode: "churn" });

    expect(envelope.error?.code).toBe("INVALID_REVISION");
  });
});

describe("causoryn_git_insights ownership with a CODEOWNERS file it will not read", { timeout: 120_000 }, () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function ownershipOf(prepare: (workspace: InsightsWorkspace) => void): Promise<{
    readonly envelope: ToolEnvelope;
  }> {
    const workspace = createInsightsWorkspace();
    cleanups.push(() => workspace.dispose());
    workspace.write("src/a.ts", "export function a(): number {\n  return 1;\n}\n");
    prepare(workspace);
    workspace.commit("one", "2024-03-01T10:00:00+00:00");
    const conn = await connectWorkspace(workspace.root);
    cleanups.push(() => conn.close());
    const envelope = await conn.call(TOOL, { mode: "ownership", ref: "working-tree" });
    return { envelope };
  }

  it("a CODEOWNERS that is a directory is PATH_DENIED and the guidance names the real cause", async () => {
    const { envelope } = await ownershipOf((workspace) => {
      workspace.write("CODEOWNERS/owners.txt", "* @someone\n");
    });

    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("PATH_DENIED");
    expect(envelope.error?.userAction).toMatch(/CODEOWNERS must be a regular file inside the workspace/);
    expect(envelope.error?.userAction).not.toMatch(/invalid input argument/i);
  });

  it("a CODEOWNERS that is a symbolic link is PATH_DENIED, never followed, and nothing behind it appears", async (testContext) => {
    const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-codeowners-outside-")));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const outsideFile = path.join(outside, "CODEOWNERS");
    writeFileSync(outsideFile, "* @outside-secret-owner\n");

    let linked: { envelope: ToolEnvelope } | undefined;
    try {
      linked = await ownershipOf((workspace) => {
        symlinkSync(outsideFile, path.join(workspace.root, "CODEOWNERS"), "file");
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") {
        testContext.skip(`symbolic links cannot be created on this machine (${String(code)})`);
        return;
      }
      throw error;
    }

    expect(linked.envelope.status).toBe("error");
    expect(linked.envelope.error?.code).toBe("PATH_DENIED");
    expect(linked.envelope.error?.userAction).toMatch(/CODEOWNERS must be a regular file inside the workspace/);
    expect(JSON.stringify(linked.envelope)).not.toContain("outside-secret-owner");
  });

  it("a CODEOWNERS that is too large is POLICY_INVALID with guidance about the file", async () => {
    const { envelope } = await ownershipOf((workspace) => {
      workspace.write("CODEOWNERS", `# ${"x".repeat(3 * 1024 * 1024 + 16)}\n* @someone\n`);
    });

    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("POLICY_INVALID");
    expect(envelope.error?.userAction).toMatch(/CODEOWNERS/);
  });
});
