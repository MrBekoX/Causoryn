import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { pathRuleFilter } from "../src/history-commit-analysis.js";
import { buildWorkspaceAutoConfig, createCausorynContext, type CausorynContext } from "../src/index.js";
import { discoverWorkspaceIgnoreConfig } from "../src/workspace-ignore-discovery.js";

/**
 * Claude Security F44 (option C), end to end through ignore discovery:
 *
 * - The patterns read from the workspace's `.gitignore` files and
 *   `.git/info/exclude` stay marked as `.gitignore`-derived (`gitignorePatterns`),
 *   separate from the caller's own `extraIgnore` entries.
 * - `core.ignorecase` is read from the repository's own `.git/config` (never global
 *   or system config, never by running git). When it is true the `.gitignore`
 *   patterns also match other letter cases, as git matches them (a macOS or
 *   Windows clone has it set: `.gitignore` `Secrets/` ignores `secrets/`). When it
 *   is false or absent nothing changes.
 * - The configuration's deny patterns match any letter case on every platform.
 */

const IS_WIN = process.platform === "win32";

const cleanups: string[] = [];
const contexts: CausorynContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.close();
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeRepo(): string {
  const base = mkdtempSync(path.join(tmpdir(), "causoryn-ignorecase-"));
  cleanups.push(base);
  const repo = path.join(base, "repo");
  mkdirSync(repo);
  return repo;
}

function writeFile(root: string, relative: string, content = "x\n"): void {
  const target = path.join(root, ...relative.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function gitConfig(repo: string, text: string): void {
  writeFile(repo, ".git/config", text);
}

function contextFor(repo: string, rawBaseConfig: Record<string, unknown> = {}): CausorynContext {
  const config = buildWorkspaceAutoConfig({
    roots: [repo],
    autoDataDir: false,
    rawBaseConfig: { autoIndex: false, ...rawBaseConfig },
  });
  const context = createCausorynContext(config);
  contexts.push(context);
  return context;
}

describe("core.ignorecase discovery (F44 option C)", () => {
  it("reads core.ignorecase = true from the repository's own .git/config", () => {
    const repo = makeRepo();
    gitConfig(repo, "[core]\n\trepositoryformatversion = 0\n\tignorecase = true\n");
    writeFile(repo, ".gitignore", "Secrets/\n");
    const discovery = discoverWorkspaceIgnoreConfig(repo);
    expect(discovery.gitignoreIgnoreCase).toBe(true);
    expect(discovery.extraIgnore).toEqual(["Secrets/"]);
  });

  it("parses the boolean as git does and lets the last [core] value win", () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ["[core]\n\tignorecase\n", true],
      ["[Core]\n\tIgnoreCase = YES\n", true],
      ["[core]\n\tignorecase = on\n", true],
      ["[core]\n\tignorecase = 1\n", true],
      ["[core]\n\tignorecase = 2\n", true],
      ["[core]\n\tignorecase = false\n", false],
      ["[core]\n\tignorecase = no\n", false],
      ["[core]\n\tignorecase = 0\n", false],
      ["[core]\n\tignorecase =\n", false],
      ["[core]\n\tignorecase = true\n[core]\n\tignorecase = false\n", false],
      ["[core]\n\tignorecase = false\n[core]\n\tignorecase = true\n", true],
      // git skips a UTF-8 byte order mark at the start of the file.
      [`${String.fromCharCode(0xfeff)}[core]\n\tignorecase = true\n`, true],
      ['[core "sub"]\n\tignorecase = true\n', false],
      ["[other]\n\tignorecase = true\n", false],
      // git refuses a value it cannot read as a boolean; folding is the closed side.
      ["[core]\n\tignorecase = maybe\n", true],
      // Unparsable config: git refuses it too; nothing is assumed (today's behavior).
      ["[core\n\tignorecase = true\n", false],
    ];
    for (const [text, expected] of cases) {
      const repo = makeRepo();
      gitConfig(repo, text);
      expect(discoverWorkspaceIgnoreConfig(repo).gitignoreIgnoreCase === true, JSON.stringify(text)).toBe(expected);
    }
  });

  it("does not read core.ignorecase through a .git link, a gitdir pointer file or a config link", () => {
    const viaPointer = makeRepo();
    const outsideGitDir = path.join(path.dirname(viaPointer), "elsewhere.git");
    writeFile(outsideGitDir, "config", "[core]\n\tignorecase = true\n");
    writeFileSync(path.join(viaPointer, ".git"), `gitdir: ${outsideGitDir}\n`);
    expect(discoverWorkspaceIgnoreConfig(viaPointer).gitignoreIgnoreCase).toBeUndefined();

    const viaLink = makeRepo();
    try {
      symlinkSync(outsideGitDir, path.join(viaLink, ".git"), IS_WIN ? "junction" : "dir");
    } catch {
      return; // links not available here; the pointer case above still ran
    }
    expect(discoverWorkspaceIgnoreConfig(viaLink).gitignoreIgnoreCase).toBeUndefined();

    const viaConfigLink = makeRepo();
    mkdirSync(path.join(viaConfigLink, ".git"));
    try {
      symlinkSync(path.join(outsideGitDir, "config"), path.join(viaConfigLink, ".git", "config"), "file");
    } catch {
      return;
    }
    expect(discoverWorkspaceIgnoreConfig(viaConfigLink).gitignoreIgnoreCase).toBeUndefined();
  });
});

describe("workspace policy built from discovery (F44 option C)", () => {
  it("denies secrets/a.json for a .gitignore `Secrets/` when core.ignorecase is true", () => {
    const repo = makeRepo();
    gitConfig(repo, "[core]\n\tignorecase = true\n");
    writeFile(repo, ".gitignore", "Secrets/\n");
    writeFile(repo, "secrets/a.json", "{}\n");
    writeFile(repo, "src/app.ts", "export const a = 1;\n");
    const context = contextFor(repo);
    expect(context.config.gitignoreIgnoreCase).toBe(true);
    expect(context.config.gitignorePatterns).toEqual(["Secrets/"]);
    const decision = context.policy.checkFile(repo, "secrets/a.json");
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.rule).toBe("Secrets/");
    expect(context.policy.checkFile(repo, "src/app.ts").allowed).toBe(true);
    // The indexing worker builds its own policy from the same fields.
    const workerPolicy = context.indexService.getWorkerConfig()?.policyConfig;
    expect(workerPolicy?.gitignorePatterns).toEqual(["Secrets/"]);
    expect(workerPolicy?.gitignoreIgnoreCase).toBe(true);
  });

  it("leaves the decision unchanged when core.ignorecase is false", () => {
    const baselineRepo = makeRepo();
    writeFile(baselineRepo, ".gitignore", "Secrets/\n");
    writeFile(baselineRepo, "secrets/a.json", "{}\n");
    const baseline = contextFor(baselineRepo).policy.checkFile(baselineRepo, "secrets/a.json").allowed;

    const repo = makeRepo();
    gitConfig(repo, "[core]\n\tignorecase = false\n");
    writeFile(repo, ".gitignore", "Secrets/\n");
    writeFile(repo, "secrets/a.json", "{}\n");
    const context = contextFor(repo);
    expect(context.config.gitignoreIgnoreCase).toBe(false);
    expect(context.policy.checkFile(repo, "secrets/a.json").allowed).toBe(baseline);
    // Windows already folds every pattern; elsewhere a .gitignore keeps git's case rule.
    expect(baseline).toBe(!IS_WIN);
  });

  it("keeps a tracked Build/x.ts indexed for a .gitignore `build/` when core.ignorecase is false", () => {
    const repo = makeRepo();
    gitConfig(repo, "[core]\n\tignorecase = false\n");
    writeFile(repo, ".gitignore", "build/\n");
    writeFile(repo, "Build/x.ts", "export const b = 1;\n");
    const context = contextFor(repo);
    expect(context.policy.checkFile(repo, "Build/x.ts").allowed).toBe(!IS_WIN);
  });

  it("denies a configuration deny pattern in any letter case on every platform, also when .gitignore repeats it", () => {
    const repo = makeRepo();
    writeFile(repo, ".gitignore", "Config/Secrets.json\nother/\n");
    writeFile(repo, "config/secrets.json", "{}\n");
    const context = contextFor(repo, { extraIgnore: ["Config/Secrets.json"] });
    expect(context.config.extraIgnore).toEqual(["Config/Secrets.json", "other/"]);
    // The caller's own entry stays a configuration pattern.
    expect(context.config.gitignorePatterns).toEqual(["other/"]);
    const decision = context.policy.checkFile(repo, "config/secrets.json");
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.rule).toBe("Config/Secrets.json");
  });

  it("gives the history inventory filter the same answers", () => {
    const repo = makeRepo();
    gitConfig(repo, "[core]\n\tignorecase = true\n");
    writeFile(repo, ".gitignore", "Secrets/\n");
    const context = contextFor(repo, { extraIgnore: ["Config/Secrets.json"] });
    const ruleOf = pathRuleFilter(context.policy.config);
    expect(ruleOf("secrets/a.json")).toBe("excluded");
    expect(ruleOf("config/secrets.json")).toBe("excluded");
    expect(ruleOf("src/app.ts")).toBe("included");

    const sensitiveRepo = makeRepo();
    writeFile(sensitiveRepo, ".gitignore", "Secrets/\n");
    const sensitive = pathRuleFilter(contextFor(sensitiveRepo).policy.config);
    expect(sensitive("secrets/a.json")).toBe(IS_WIN ? "excluded" : "included");
  });
});
