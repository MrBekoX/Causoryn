import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { findFirstAncestorIgnoreMatch } from "../src/ignore-matcher.js";
import {
  compileIgnorePattern,
  compileIgnoreRuleSet,
  DEFAULT_IGNORE_PATTERNS,
  findMatchingIgnorePattern,
  findMatchingIgnorePatternWithBudget,
  IGNORE_MATCH_WORK_BUDGET,
  WorkspaceAccessPolicy,
} from "../src/index.js";

const R11_PATTERNS: readonly string[] = [
  "tests/",
  "!/tests/",
  "/tests/*",
  "!/tests/workflows/",
  "/tests/workflows/*",
  "!/tests/workflows/test_workflow_security.py",
  "!/tests/workflows/test_local_compose.py",
  "!src/services/ai-agent-service/tests/",
];

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "causoryn-negation-r11-"));
  cleanups.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content = "x\n"): void {
  const full = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

describe("ignore-matcher — R-11 exact .gitignore negation semantics", () => {
  const fresh = () => ({ remaining: IGNORE_MATCH_WORK_BUDGET });

  it("evaluates the exact R-11 pattern chain with git ancestor semantics", () => {
    const rules = compileIgnoreRuleSet([...DEFAULT_IGNORE_PATTERNS, ...R11_PATTERNS]);

    // `tests/` ignored dir `tests`, then `!/tests/` un-ignored it.
    expect(rules.match("tests", true, fresh())).toEqual({ kind: "none" });
    // `/tests/*` ignores immediate children of `/tests` and everything inside them.
    expect(rules.match("tests/BlogApp.Server.Api.Tests", true, fresh())).toEqual({
      kind: "matched",
      pattern: "/tests/*",
      depth: 2,
    });
    expect(rules.match("tests/BlogApp.Server.Api.Tests/ErrorAndResultTests.cs", false, fresh())).toEqual({
      kind: "matched",
      pattern: "/tests/*",
      depth: 2,
    });
    expect(rules.match("tests/readme.md", false, fresh())).toEqual({
      kind: "matched",
      pattern: "/tests/*",
      depth: 2,
    });

    // `!/tests/workflows/` un-ignores the directory; `/tests/workflows/*` ignores its children
    // except the two explicitly negated test files.
    expect(rules.match("tests/workflows", true, fresh())).toEqual({ kind: "none" });
    expect(rules.match("tests/workflows/test_workflow_security.py", false, fresh())).toEqual({ kind: "none" });
    expect(rules.match("tests/workflows/test_local_compose.py", false, fresh())).toEqual({ kind: "none" });
    expect(rules.match("tests/workflows/other_ignored.py", false, fresh())).toEqual({
      kind: "matched",
      pattern: "/tests/workflows/*",
      depth: 3,
    });

    // `!src/services/ai-agent-service/tests/` un-ignores that nested `tests/` dir,
    // while unrelated `tests/` dirs remain ignored by `tests/`.
    expect(rules.match("src/services/ai-agent-service/tests", true, fresh())).toEqual({ kind: "none" });
    expect(rules.match("src/services/ai-agent-service/tests/test_agent.py", false, fresh())).toEqual({ kind: "none" });
    expect(rules.match("other/tests/ignored.py", false, fresh())).toEqual({
      kind: "matched",
      pattern: "tests/",
      depth: 2,
    });
  });

  it("cannot re-include a file whose parent directory remains excluded", () => {
    const patterns = [
      "tests/",
      "!/tests/",
      "/tests/*",
      "!/tests/BlogApp.Server.Api.Tests/Foo.cs",
    ];
    const rules = compileIgnoreRuleSet(patterns);
    expect(rules.match("tests/BlogApp.Server.Api.Tests/Foo.cs", false, fresh())).toEqual({
      kind: "matched",
      pattern: "/tests/*",
      depth: 2,
    });
  });

  it("never allows a negation pattern to bypass hard secret / VCS deny rules (.git, .env*, *.pem)", () => {
    const hostile = [
      ...DEFAULT_IGNORE_PATTERNS,
      "!.git/",
      "!.git/config",
      "!.env",
      "!.env.local",
      "!secrets/key.pem",
      "!*",
    ];
    const rules = compileIgnoreRuleSet(hostile);
    expect(rules.match(".git/config", false, fresh()).kind).toBe("matched");
    expect(rules.match(".GIT/config", false, fresh()).kind).toBe("matched");
    expect(rules.match(".env.local", false, fresh()).kind).toBe("matched");
    expect(rules.match("secrets/key.pem", false, fresh()).kind).toBe("matched");
  });

  it("keeps findMatchingIgnorePattern and findMatchingIgnorePatternWithBudget in parity with negations", () => {
    const compiled = R11_PATTERNS.map(compileIgnorePattern);
    const cases: ReadonlyArray<readonly [string, boolean, string | undefined]> = [
      ["tests", true, undefined],
      ["tests/BlogApp.Server.Api.Tests", true, "/tests/*"],
      ["tests/workflows", true, undefined],
      ["tests/workflows/test_workflow_security.py", false, undefined],
      ["tests/workflows/other.py", false, "/tests/workflows/*"],
      ["src/services/ai-agent-service/tests", true, undefined],
      ["other/tests", true, "tests/"],
    ];
    for (const [candidate, isDir, expected] of cases) {
      expect(findMatchingIgnorePattern(candidate, isDir, R11_PATTERNS), candidate).toBe(expected);
      const b1 = fresh();
      expect(findMatchingIgnorePatternWithBudget(candidate, isDir, R11_PATTERNS, b1), candidate).toBe(expected);
      expect(b1.remaining).toBeGreaterThanOrEqual(0);
      const b2 = fresh();
      expect(findMatchingIgnorePatternWithBudget(candidate, isDir, compiled, b2), candidate).toBe(expected);
      expect(b2.remaining).toBeGreaterThanOrEqual(0);
    }
  });

  it("enforces the work budget and fails closed even when negation patterns are present", () => {
    const chain = Array.from({ length: 64 }, () => "a").join("/");
    const patterns = [
      ...Array.from({ length: 50 }, (_, i) => `**/${chain}/b${String(i)}`),
      "!keep.txt",
    ];
    const deep = Array.from({ length: 200 }, () => "a").join("/");
    const budget = { remaining: 10_000 };
    expect(findFirstAncestorIgnoreMatch(deep, true, patterns, { budget })).toEqual({
      kind: "budget-exhausted",
    });
    expect(budget.remaining).toBeLessThanOrEqual(0);
  });

  it("enforces R-11 end-to-end through WorkspaceAccessPolicy", () => {
    const root = makeRoot();
    writeFile(root, "tests/BlogApp.Server.Api.Tests/ErrorAndResultTests.cs", "class T {}\n");
    writeFile(root, "tests/workflows/test_workflow_security.py", "def test_ok(): pass\n");
    writeFile(root, "tests/workflows/test_local_compose.py", "def test_ok(): pass\n");
    writeFile(root, "tests/workflows/extra_ignored.py", "def test_no(): pass\n");
    writeFile(root, "src/services/ai-agent-service/tests/test_agent.py", "def test_agent(): pass\n");
    writeFile(root, "other/tests/ignored.py", "x = 1\n");

    const policy = WorkspaceAccessPolicy.create({
      allowRoots: [root],
      extraIgnore: [...R11_PATTERNS],
    });
    expect(policy.checkFile(root, "tests/BlogApp.Server.Api.Tests/ErrorAndResultTests.cs").allowed).toBe(false);
    expect(policy.checkFile(root, "tests/workflows/test_workflow_security.py").allowed).toBe(true);
    expect(policy.checkFile(root, "tests/workflows/test_local_compose.py").allowed).toBe(true);
    expect(policy.checkFile(root, "tests/workflows/extra_ignored.py").allowed).toBe(false);
    expect(policy.checkFile(root, "src/services/ai-agent-service/tests/test_agent.py").allowed).toBe(true);
    expect(policy.checkFile(root, "other/tests/ignored.py").allowed).toBe(false);
  });
});
