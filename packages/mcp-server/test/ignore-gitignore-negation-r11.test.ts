import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { pathRuleFilter } from "../src/history-commit-analysis.js";
import { buildWorkspaceAutoConfig, createCausorynContext, type CausorynContext } from "../src/index.js";
import { discoverWorkspaceIgnoreConfig } from "../src/workspace-ignore-discovery.js";

const R11_GITIGNORE = [
  "tests/",
  "!/tests/",
  "/tests/*",
  "!/tests/workflows/",
  "/tests/workflows/*",
  "!/tests/workflows/test_workflow_security.py",
  "!/tests/workflows/test_local_compose.py",
  "!src/services/ai-agent-service/tests/",
  "",
].join("\n");

const cleanups: string[] = [];
const contexts: CausorynContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.close();
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);

function makeGitRepo(prefix = "causoryn-r11-git-"): string {
  const base = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(base);
  const repo = path.join(base, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  return repo;
}

function writeFile(root: string, rel: string, content = "x\n"): void {
  const full = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function gitCheckIgnoredSet(repo: string, relPosixPaths: readonly string[]): ReadonlySet<string> {
  try {
    const out = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], {
      cwd: repo,
      input: `${relPosixPaths.join("\n")}\n`,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new Set(
      out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    );
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 1) return new Set();
    throw error;
  }
}

function contextFor(repo: string): CausorynContext {
  const config = buildWorkspaceAutoConfig({
    roots: [repo],
    autoDataDir: false,
    rawBaseConfig: { autoIndex: false },
  });
  const context = createCausorynContext(config, { logger: () => {} });
  contexts.push(context);
  return context;
}

describe("R-11 — .gitignore negation discovery & real git check-ignore parity", () => {
  it("matches real git check-ignore for a multi-step .gitignore negation sequence", () => {
    const repo = makeGitRepo();
    writeFile(repo, ".gitignore", R11_GITIGNORE);

    const files = [
      "tests/SampleApp.Server.Api.Tests/ErrorAndResultTests.cs",
      "tests/SampleApp.Server.Api.Tests/IdempotencyBehaviorTests.cs",
      "tests/SampleApp.Server.Api.Tests/ResultHttpExtensionsTests.cs",
      "tests/SampleApp.Server.Api.Tests/ValidationBehaviorTests.cs",
      "tests/stray.txt",
      "tests/workflows/test_workflow_security.py",
      "tests/workflows/test_local_compose.py",
      "tests/workflows/extra_ignored.py",
      "src/services/ai-agent-service/tests/test_agent.py",
      "other/tests/ignored.py",
      "src/app.ts",
    ];
    for (const rel of files) writeFile(repo, rel, "// content\n");

    const ctx = contextFor(repo);
    const historyRule = pathRuleFilter(ctx.policy.config);
    const gitIgnoredSet = gitCheckIgnoredSet(repo, files);

    for (const rel of files) {
      const gitIgnored = gitIgnoredSet.has(rel);
      const policyAllowed = ctx.policy.checkFile(repo, rel).allowed;
      const historyDecision = historyRule(rel);
      expect(policyAllowed, `policy vs git for ${rel}`).toBe(!gitIgnored);
      expect(historyDecision, `history vs git for ${rel}`).toBe(gitIgnored ? "excluded" : "included");
    }

    // Explicit sanity checks on the key R-11 paths.
    expect(ctx.policy.checkFile(repo, "tests/SampleApp.Server.Api.Tests/ErrorAndResultTests.cs").allowed).toBe(false);
    expect(ctx.policy.checkFile(repo, "tests/workflows/test_workflow_security.py").allowed).toBe(true);
    expect(ctx.policy.checkFile(repo, "tests/workflows/test_local_compose.py").allowed).toBe(true);
    expect(ctx.policy.checkFile(repo, "tests/workflows/extra_ignored.py").allowed).toBe(false);
    expect(ctx.policy.checkFile(repo, "src/services/ai-agent-service/tests/test_agent.py").allowed).toBe(true);
    expect(ctx.policy.checkFile(repo, "other/tests/ignored.py").allowed).toBe(false);
  });

  it("refuses to re-include a file inside an ignored directory whose parent was not un-ignored (matches git)", () => {
    const repo = makeGitRepo("causoryn-r11-parent-");
    writeFile(
      repo,
      ".gitignore",
      [
        "tests/",
        "!/tests/",
        "/tests/*",
        "!/tests/SampleApp.Server.Api.Tests/Foo.cs",
        "",
      ].join("\n"),
    );
    writeFile(repo, "tests/SampleApp.Server.Api.Tests/Foo.cs", "class Foo {}\n");

    const ctx = contextFor(repo);
    const gitIgnored = gitCheckIgnoredSet(repo, ["tests/SampleApp.Server.Api.Tests/Foo.cs"]).has(
      "tests/SampleApp.Server.Api.Tests/Foo.cs",
    );
    expect(gitIgnored).toBe(true);
    expect(ctx.policy.checkFile(repo, "tests/SampleApp.Server.Api.Tests/Foo.cs").allowed).toBe(false);
  });

  it("prunes ignored subdirs during discovery walks while descending into un-ignored dirs", () => {
    const repo = makeGitRepo("causoryn-r11-walk-");
    writeFile(repo, ".gitignore", R11_GITIGNORE);
    // Inside ignored dir -> MUST be pruned (nested .gitignore not loaded)
    writeFile(repo, "tests/SampleApp.Server.Api.Tests/.gitignore", "ignored-dir-sentinel/\n");
    // Inside un-ignored dir -> MUST be visited (nested .gitignore IS loaded)
    writeFile(repo, "src/services/ai-agent-service/tests/.gitignore", "local-scratch/\n");
    writeFile(repo, "src/services/ai-agent-service/tests/local-scratch/tmp.py", "x = 1\n");
    writeFile(repo, "src/services/ai-agent-service/tests/test_ok.py", "def test_ok(): pass\n");

    const discovered = discoverWorkspaceIgnoreConfig(repo);
    expect(discovered.extraIgnore.some((p) => p.includes("ignored-dir-sentinel"))).toBe(false);
    expect(discovered.extraIgnore.some((p) => p.includes("local-scratch"))).toBe(true);

    const ctx = contextFor(repo);
    expect(ctx.policy.checkFile(repo, "src/services/ai-agent-service/tests/local-scratch/tmp.py").allowed).toBe(false);
    expect(ctx.policy.checkFile(repo, "src/services/ai-agent-service/tests/test_ok.py").allowed).toBe(true);
  });

  it("never lets .gitignore negations un-ignore built-in secret / VCS rules (.git, .env*, *.pem)", () => {
    const repo = makeGitRepo("causoryn-r11-secrets-");
    writeFile(
      repo,
      ".gitignore",
      [
        "*.log",
        "!.git/config",
        "!.env",
        "!.env.local",
        "!certs/server.pem",
        "",
      ].join("\n"),
    );
    writeFile(repo, ".env", "SECRET=1\n");
    writeFile(repo, ".env.local", "SECRET=2\n");
    writeFile(repo, "certs/server.pem", "-----BEGIN\n");
    writeFile(repo, "src/app.ts", "export const a = 1;\n");

    const ctx = contextFor(repo);
    expect(ctx.policy.checkFile(repo, ".git/config").allowed).toBe(false);
    expect(ctx.policy.checkFile(repo, ".env").allowed).toBe(false);
    expect(ctx.policy.checkFile(repo, ".env.local").allowed).toBe(false);
    expect(ctx.policy.checkFile(repo, "certs/server.pem").allowed).toBe(false);
    expect(ctx.policy.checkFile(repo, "src/app.ts").allowed).toBe(true);
  });
});
