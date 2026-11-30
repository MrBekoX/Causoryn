import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { findFirstAncestorIgnoreMatch, lookAlikeFold } from "../src/ignore-matcher.js";
import {
  compileIgnoreRuleSet,
  DEFAULT_IGNORE_PATTERNS,
  IGNORE_MATCH_WORK_BUDGET,
  ignoreRuleSetInputOf,
  parseWorkspacePolicyConfig,
} from "../src/index.js";

/**
 * Letter case of the ignore rules by origin (Claude Security F44, option C):
 *
 * - The deny patterns of the Causoryn configuration (`ignore` / `extraIgnore`,
 *   explicit deny intent) also match letter-case and look-alike spellings on every
 *   platform. Causoryn's built-in default patterns (build output, caches) keep the
 *   platform's case rule, except the `.git` / `.env*` / `*.pem` secret rules.
 * - Patterns that ignore discovery read from the workspace's `.gitignore` files and
 *   `.git/info/exclude` (`gitignorePatterns`, a subset of `extraIgnore`) follow
 *   git: they are folded only when the repository's `core.ignorecase` is true
 *   (`gitignoreIgnoreCase`). Marking a pattern as `.gitignore`-derived never
 *   unfolds a configuration pattern or a secret rule.
 */

const IS_WIN = process.platform === "win32";

const cleanups: string[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "causoryn-ignore-case-origin-"));
  cleanups.push(dir);
  return dir;
}

function writeFile(root: string, relative: string, content = "x\n"): void {
  const target = path.join(root, ...relative.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** Imports a fresh copy of the package with `process.platform` reporting `platform` at load time. */
async function importWorkspaceAs(platform: NodeJS.Platform): Promise<typeof import("../src/index.js")> {
  const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  Object.defineProperty(process, "platform", { ...real, value: platform });
  try {
    vi.resetModules();
    return await import("../src/index.js");
  } finally {
    Object.defineProperty(process, "platform", real);
  }
}

/** The host package, and on non-Windows hosts nothing else; a Windows host also simulates linux. */
async function workspaceVariants(): Promise<Array<readonly [string, typeof import("../src/index.js")]>> {
  const host = ["host", await import("../src/index.js")] as const;
  return IS_WIN ? [host, ["linux simulated", await importWorkspaceAs("linux")] as const] : [host];
}

describe("policy config schema — .gitignore origin fields", () => {
  it("defaults gitignorePatterns to [] and gitignoreIgnoreCase to false, and accepts both", () => {
    const empty = parseWorkspacePolicyConfig({});
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.config.gitignorePatterns).toEqual([]);
    expect(empty.config.gitignoreIgnoreCase).toBe(false);

    const given = parseWorkspacePolicyConfig({
      extraIgnore: ["Secrets/"],
      gitignorePatterns: ["Secrets/"],
      gitignoreIgnoreCase: true,
    });
    expect(given.ok).toBe(true);
    if (!given.ok) return;
    expect(given.config.gitignorePatterns).toEqual(["Secrets/"]);
    expect(given.config.gitignoreIgnoreCase).toBe(true);
    expect(Object.isFrozen(given.config.gitignorePatterns)).toBe(true);
  });

  it("rejects a gitignore pattern with a null byte and a non-boolean ignore-case flag", () => {
    expect(parseWorkspacePolicyConfig({ gitignorePatterns: ["a\u0000b"] }).ok).toBe(false);
    expect(parseWorkspacePolicyConfig({ gitignoreIgnoreCase: "true" }).ok).toBe(false);
  });
});

describe("ignoreRuleSetInputOf — which patterns are folded", () => {
  it("folds configuration patterns, keeps built-in defaults and .gitignore patterns at the platform rule", () => {
    const parsed = parseWorkspacePolicyConfig({
      ignore: [...DEFAULT_IGNORE_PATTERNS, "Generated/"],
      extraIgnore: ["Config/Secrets.json", "Build/", "**/.env*"],
      gitignorePatterns: ["Build/", "**/.env*"],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const input = ignoreRuleSetInputOf(parsed.config);
    expect(input.patterns).toEqual([...DEFAULT_IGNORE_PATTERNS, "Generated/", "Config/Secrets.json", "Build/", "**/.env*"]);
    expect(input.foldedPatterns).toContain("Generated/");
    expect(input.foldedPatterns).toContain("Config/Secrets.json");
    expect(input.foldedPatterns).not.toContain("Build/");
    expect(input.foldedPatterns).not.toContain("**/dist/**");
    expect(input.foldedPatterns).not.toContain("**/Pods/**");
  });

  it("folds every .gitignore pattern when the repository's core.ignorecase is true", () => {
    const parsed = parseWorkspacePolicyConfig({
      extraIgnore: ["Build/"],
      gitignorePatterns: ["Build/"],
      gitignoreIgnoreCase: true,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(ignoreRuleSetInputOf(parsed.config).foldedPatterns).toContain("Build/");
  });

  it("never unfolds a configuration pattern that a .gitignore entry repeats", () => {
    const parsed = parseWorkspacePolicyConfig({
      ignore: ["Secrets/"],
      extraIgnore: ["Secrets/"],
      gitignorePatterns: ["Secrets/"],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(ignoreRuleSetInputOf(parsed.config).foldedPatterns).toContain("Secrets/");
  });
});

describe("compileIgnoreRuleSet — folded patterns", () => {
  const fresh = () => ({ remaining: IGNORE_MATCH_WORK_BUDGET });

  it("matches a folded pattern against letter-case and look-alike spellings", () => {
    const rules = compileIgnoreRuleSet(["Config/Secrets.json", "keep/"], { foldedPatterns: ["Config/Secrets.json"] });
    expect(rules.match("config/secrets.json", false, fresh())).toMatchObject({
      kind: "matched",
      pattern: "Config/Secrets.json",
    });
    expect(rules.match("CONFİG/SECRETS.json", false, fresh())).toMatchObject({ kind: "matched" });
    expect(rules.match("config/other.json", false, fresh())).toEqual({ kind: "none" });
  });

  it("keeps folding the configured secret / VCS rules whatever the folded list says", () => {
    const rules = compileIgnoreRuleSet(["**/.env*"], { foldedPatterns: [] });
    expect(rules.match(".ENV.local", false, fresh())).toMatchObject({ kind: "matched", pattern: "**/.env*" });
  });

  it("gives the same answer as an exact pass followed by a full folded pass", () => {
    // The folded pass is skipped when neither the path nor the pattern changes
    // under folding; this checks that shortcut against the unshortened decision.
    const segments = ["src", "Src", "SRC", "config", "Config", ".git", ".GIT", "build", "Build", "ﬁle", "file", "a"];
    const patterns = ["src/", "Config/", "**/build/**", "**/.git/**", "*.TS", "file", "**/Ａ/**", "a/**/b"];
    let state = 7;
    const random = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
    for (let index = 0; index < 2_000; index += 1) {
      const depth = 1 + Math.floor(random() * 4);
      const candidate = Array.from({ length: depth }, () => segments[Math.floor(random() * segments.length)]).join("/");
      const chosen = patterns.filter(() => random() < 0.5);
      const folded = chosen.filter(() => random() < 0.5);
      const lastIsDirectory = random() < 0.5;
      const actual = compileIgnoreRuleSet(chosen, { foldedPatterns: folded }).match(candidate, lastIsDirectory, fresh());
      const exact = findFirstAncestorIgnoreMatch(candidate, lastIsDirectory, chosen, { budget: fresh() });
      const foldedAll = [...new Set([...folded, ...chosen.filter((p) => p === "**/.git/**")])].filter((p) =>
        chosen.includes(p),
      );
      const reference =
        exact.kind !== "none"
          ? exact
          : findFirstAncestorIgnoreMatch(candidate, lastIsDirectory, chosen.filter((p) => foldedAll.includes(p)), {
              budget: fresh(),
              lookAlikeFold: true,
            });
      expect(actual.kind, `${candidate} vs ${JSON.stringify(chosen)} folded ${JSON.stringify(folded)}`).toBe(
        reference.kind,
      );
    }
    expect(lookAlikeFold("ﬁle")).toBe("file");
  });
});

describe("WorkspaceAccessPolicy — letter case by rule origin (F44 option C)", () => {
  it("denies a configuration deny pattern in any letter case on every platform", async () => {
    for (const [label, ws] of await workspaceVariants()) {
      const root = makeRoot();
      writeFile(root, "config/secrets.json", "{}\n");
      writeFile(root, "secrets/a.json", "{}\n");
      writeFile(root, "src/app.ts", "export const a = 1;\n");
      const policy = ws.WorkspaceAccessPolicy.create({
        allowRoots: [root],
        extraIgnore: ["Config/Secrets.json"],
        ignore: [...DEFAULT_IGNORE_PATTERNS, "**/Secrets/**"],
      });
      const viaExtra = policy.checkFile(root, "config/secrets.json");
      expect(viaExtra.allowed, label).toBe(false);
      if (!viaExtra.allowed) expect(viaExtra.rule, label).toBe("Config/Secrets.json");
      const viaIgnore = policy.checkFile(root, "secrets/a.json");
      expect(viaIgnore.allowed, label).toBe(false);
      if (!viaIgnore.allowed) expect(viaIgnore.rule, label).toBe("**/Secrets/**");
      expect(policy.checkFile(root, "src/app.ts").allowed, label).toBe(true);
    }
  });

  it("keeps built-in default patterns at the platform's case rule (linux simulated)", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    // A Kubernetes `pods/` directory is not the CocoaPods `Pods/` default rule here.
    writeFile(root, "pods/manifest.yaml", "kind: Pod\n");
    const policy = ws.WorkspaceAccessPolicy.create({ allowRoots: [root], extraIgnore: ["Other/"] });
    expect(policy.checkPath(root, "Pods/app.ts").allowed).toBe(false);
    expect(policy.checkFile(root, "pods/manifest.yaml").allowed).toBe(true);
  });

  it("matches .gitignore patterns case-sensitively when core.ignorecase is not true (linux simulated)", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    writeFile(root, "Build/x.ts", "export const b = 1;\n");
    writeFile(root, "build/out.js", "1;\n");
    writeFile(root, "secrets/a.json", "{}\n");
    const policy = ws.WorkspaceAccessPolicy.create({
      allowRoots: [root],
      extraIgnore: ["build/", "Secrets/"],
      gitignorePatterns: ["build/", "Secrets/"],
    });
    expect(policy.checkFile(root, "build/out.js").allowed).toBe(false);
    expect(policy.checkFile(root, "Build/x.ts").allowed).toBe(true);
    expect(policy.checkFile(root, "secrets/a.json").allowed).toBe(true);
  });

  it("folds .gitignore patterns when the repository's core.ignorecase is true (linux simulated)", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    writeFile(root, "Build/x.ts", "export const b = 1;\n");
    writeFile(root, "secrets/a.json", "{}\n");
    writeFile(root, "src/app.ts", "export const a = 1;\n");
    const policy = ws.WorkspaceAccessPolicy.create({
      allowRoots: [root],
      extraIgnore: ["build/", "Secrets/"],
      gitignorePatterns: ["build/", "Secrets/"],
      gitignoreIgnoreCase: true,
    });
    const secrets = policy.checkFile(root, "secrets/a.json");
    expect(secrets.allowed).toBe(false);
    if (!secrets.allowed) expect(secrets.rule).toBe("Secrets/");
    expect(policy.checkFile(root, "Build/x.ts").allowed).toBe(false);
    expect(policy.checkFile(root, "src/app.ts").allowed).toBe(true);
  });

  it("does not let a .gitignore marker unfold a configuration or secret rule (linux simulated)", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    writeFile(root, "secrets/a.json", "{}\n");
    writeFile(root, ".ENV.local", "SECRET=1\n");
    const policy = ws.WorkspaceAccessPolicy.create({
      allowRoots: [root],
      ignore: ["Secrets/", "**/.env*"],
      extraIgnore: ["Secrets/", "**/.env*"],
      gitignorePatterns: ["Secrets/", "**/.env*"],
    });
    expect(policy.checkFile(root, "secrets/a.json").allowed).toBe(false);
    expect(policy.checkFile(root, ".ENV.local").allowed).toBe(false);
  });
});
