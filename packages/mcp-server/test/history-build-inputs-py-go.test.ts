import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import { readCommitBuildInputs } from "../src/history/commit-build-inputs.js";
import { collectCommitInventory } from "../src/history/commit-inventory.js";
import { HistoryBudgetError, type CommitAnalysisMeter } from "../src/history/types.js";
import { createCausorynContext, createCausorynMcpServer, EnvelopeSchema } from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function makeFilesRepo(files: Readonly<Record<string, string>>): { readonly root: string; readonly sha: string } {
  const root = makeTempDir("causoryn-history-py-go-inputs-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd: root,
      stdio: "pipe",
      encoding: "utf8",
    }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "fixture@causoryn.local");
  git("config", "user.name", "Causoryn Fixture");
  git("config", "commit.gpgsign", "false");
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  git("add", "-A");
  git("commit", "-m", "init");
  return { root, sha: git("rev-parse", "HEAD") };
}

function meterOf(failAfterBytes?: number): CommitAnalysisMeter & { readonly accepted: () => number } {
  let accepted = 0;
  const expired = new HistoryBudgetError("analysis-deadline-exceeded", "test deadline");
  return {
    checkDeadline: () => {},
    deadlineError: () => undefined,
    acceptBytes: (bytes) => {
      accepted += bytes;
      if (failAfterBytes !== undefined && accepted > failAfterBytes) {
        throw new HistoryBudgetError("commit-byte-budget-exceeded", "test byte budget");
      }
    },
    gitTimeoutMs: () => 30_000,
    remainingMs: () => 1_000_000,
    expiredError: () => expired,
    workerHeapMb: 256,
    accepted: () => accepted,
  };
}

describe("#40: history commit build inputs for Python runner configs and Go go.work", { timeout: 120_000 }, () => {
  it("reads committed Python runner configs and go.work from git objects, ignores working-tree changes, skips unrelated subtrees, and counts bytes", async () => {
    const COMMIT_PYTEST = "[pytest]\npython_files = check_*.py\n";
    const COMMIT_PYPROJECT = "[tool.pytest.ini_options]\ntestpaths = ['svc']\n";
    const COMMIT_GOWORK = "go 1.22\n\nuse (\n\t./svc-a\n)\n";
    const repo = makeFilesRepo({
      "pyproject.toml": COMMIT_PYPROJECT,
      "svc/pytest.ini": COMMIT_PYTEST,
      "svc/check_ok.py": "def check_one(): assert True\n",
      "unused-py/setup.cfg": "[tool:pytest]\n",
      "go.work": COMMIT_GOWORK,
      "svc-a/go.mod": "module example.com/a\n\ngo 1.22\n",
      "svc-a/main.go": "package main\nfunc main() {}\n",
      "unused-go/go.work": "go 1.22\n",
    });

    // Mutate working tree after commit: history build inputs MUST read commit blobs, never live disk.
    writeFileSync(path.join(repo.root, "svc", "pytest.ini"), "[pytest]\npython_files = mutated_*.py\n", "utf8");
    writeFileSync(path.join(repo.root, "go.work"), "go 1.23\nuse ./mutated\n", "utf8");

    const policy = WorkspaceAccessPolicy.create({
      allowRoots: [repo.root],
      extensionFilterMode: "whitelist",
      allowedExtensions: [".py", ".go"],
    });
    const inventory = await collectCommitInventory({ policy }, repo.root, repo.sha, 1000, meterOf());

    expect(inventory.buildInputPaths).toContain("pyproject.toml");
    expect(inventory.buildInputPaths).toContain("svc/pytest.ini");
    expect(inventory.buildInputPaths).toContain("go.work");

    const meter = meterOf();
    const result = await readCommitBuildInputs({
      canonicalRoot: repo.root,
      commitSha: repo.sha,
      candidates: inventory.buildInputPaths,
      inventory: inventory.entries,
      meter,
    });

    expect(Object.fromEntries(result.files.map((f) => [f.relativePath, f.content]))).toEqual({
      "go.work": COMMIT_GOWORK,
      "pyproject.toml": COMMIT_PYPROJECT,
      "svc/pytest.ini": COMMIT_PYTEST,
    });
    expect(result.notes).toEqual([]);
    const expectedBytes =
      Buffer.byteLength(COMMIT_GOWORK, "utf8") +
      Buffer.byteLength(COMMIT_PYPROJECT, "utf8") +
      Buffer.byteLength(COMMIT_PYTEST, "utf8");
    expect(meter.accepted()).toBe(expectedBytes);
  });

  it("enforces the history byte budget and go.work 256 KiB per-file cap", async () => {
    const repo = makeFilesRepo({
      "go.work": `go 1.22\n// ${"x".repeat(300 * 1024)}\n`,
      "main.go": "package main\nfunc main() {}\n",
      "pytest.ini": "[pytest]\npython_files = check_*.py\n",
      "app.py": "def f(): return 1\n",
    });
    const policy = WorkspaceAccessPolicy.create({
      allowRoots: [repo.root],
      extensionFilterMode: "whitelist",
      allowedExtensions: [".py", ".go"],
    });
    const inventory = await collectCommitInventory({ policy }, repo.root, repo.sha, 1000, meterOf());

    const result = await readCommitBuildInputs({
      canonicalRoot: repo.root,
      commitSha: repo.sha,
      candidates: inventory.buildInputPaths,
      inventory: inventory.entries,
      meter: meterOf(),
    });
    expect(result.files.map((f) => f.relativePath)).toEqual(["pytest.ini"]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain("go.work");

    await expect(
      readCommitBuildInputs({
        canonicalRoot: repo.root,
        commitSha: repo.sha,
        candidates: inventory.buildInputPaths,
        inventory: inventory.entries,
        meter: meterOf(5),
      }),
    ).rejects.toMatchObject({ code: "commit-byte-budget-exceeded" });
  });

  it("isolates historical Python commit analysis end-to-end from uncommitted working-tree pytest.ini (A-06(1))", async () => {
    const repo = makeFilesRepo({
      "check_math.py": "def add(a, b): return a + b\ndef check_add(): assert add(1, 2) == 3\n",
      "src.py": "def ok(): return 1\n",
    });
    // Add uncommitted live-disk pytest.ini AFTER the commit: working-tree sees check_add as Test,
    // while historical commit analysis MUST see check_add as Function (never leaking live disk).
    writeFileSync(
      path.join(repo.root, "pytest.ini"),
      "[pytest]\npython_files = check_*.py\npython_functions = check_*\n",
      "utf8",
    );

    const ctx = createCausorynContext(
      { workspaceId: "a06-py-e2e", allowRoots: [repo.root], autoIndex: false },
      { logger: () => {} },
    );
    const server = createCausorynMcpServer(ctx, { toolProfile: "history" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "a06-py-e2e", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      // Async live index runs the Python sidecar against live working tree (with pytest.ini).
      await ctx.indexService.runIndexAsync(repo.root);
      const res = (await client.callTool(
        { name: "causoryn_compare_architecture", arguments: { baseRef: repo.sha, targetRef: "working-tree" } },
        { timeout: 120_000 },
      )) as CallToolResult;
      const parsed = EnvelopeSchema.parse(res.structuredContent);
      const data = parsed.data as {
        diff: {
          added: Array<{ node: { kind: string; qualifiedName: string } }>;
          removed: Array<{ node: { kind: string; qualifiedName: string } }>;
        };
      };
      expect(
        data.diff.added.some((entry) => entry.node.kind === "Test" && entry.node.qualifiedName.includes("check_add")),
      ).toBe(true);
      expect(
        data.diff.removed.some(
          (entry) => entry.node.kind === "Function" && entry.node.qualifiedName.includes("check_add"),
        ),
      ).toBe(true);
    } finally {
      await client.close();
      await server.close();
      ctx.close();
    }
  }, 120_000);
});
