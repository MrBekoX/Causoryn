import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { GraphRepositoryError } from "@causoryn/domain/ports";

import {
  CODEOWNERS_MAX_BYTES,
  CodeownersBudgetExceeded,
  createMatchBudget,
  findOwningRule,
  parseCodeowners,
} from "../src/insights-codeowners-match.js";

/** Owners of the last matching rule: `null` when no rule matches, `[]` for an explicitly unowned path. */
function ownersOf(text: string, path: string): readonly string[] | null {
  const parsed = parseCodeowners(text);
  const rule = findOwningRule(parsed.rules, path, createMatchBudget(10_000_000));
  return rule === undefined ? null : rule.owners;
}

function rejectionCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return (error as GraphRepositoryError).code;
  }
  throw new Error("expected a GraphRepositoryError");
}

describe("parseCodeowners — syntax", () => {
  it("reads comments, blank lines, tabs, CRLF and a byte order mark", () => {
    const text = "﻿# header\r\n\r\n*.js\t@js-owner  # trailing note\r\n/docs/ @doc @org/team user@example.com\r\n";
    const parsed = parseCodeowners(text);
    expect(parsed.rules.map((rule) => [rule.line, rule.pattern, rule.owners])).toEqual([
      [3, "*.js", ["@js-owner"]],
      [4, "/docs/", ["@doc", "@org/team", "user@example.com"]],
    ]);
    expect(parsed.skipped.total).toBe(0);
  });

  it("keeps an owner-less rule as an explicit 'no owner' rule", () => {
    const parsed = parseCodeowners("/apps/ @octocat\n/apps/github\n");
    expect(parsed.rules.map((rule) => rule.owners)).toEqual([["@octocat"], []]);
  });

  it("skips invalid lines and counts them by reason without echoing the content", () => {
    const text = [
      "!negated @a",
      "\\#escaped @a",
      "*.js not-an-owner",
      "*.ts @",
      "*.go @a/b/c",
      "*.rs foo@",
      "*.py @a#glued",
      "[Docs] @a",
      "^[Docs][2] @a",
      "/ @a",
      "dangling\\",
      "*.ok @fine",
    ].join("\n");
    const parsed = parseCodeowners(text);
    expect(parsed.rules.map((rule) => rule.pattern)).toEqual(["*.ok"]);
    expect(parsed.skipped.byReason).toEqual({
      "negation-unsupported": 1,
      "escaped-hash-unsupported": 1,
      "invalid-owner": 5,
      "section-header-unsupported": 2,
      "empty-pattern": 1,
      "dangling-escape": 1,
    });
    expect(parsed.skipped.total).toBe(11);
    expect(parsed.warnings.every((warning) => !JSON.stringify(warning).includes("@a"))).toBe(true);
  });

  it("keeps the number of reported warnings bounded", () => {
    const text = Array.from({ length: 500 }, () => "*.x bad-owner").join("\n");
    const parsed = parseCodeowners(text);
    expect(parsed.skipped.total).toBe(500);
    expect(parsed.warnings.length).toBeLessThanOrEqual(50);
  });
});

describe("findOwningRule — GitHub pattern semantics", () => {
  it("lets the last matching rule win", () => {
    const text = "* @default\n*.js @js\n/src/*.js @src-js\n";
    expect(ownersOf(text, "README.md")).toEqual(["@default"]);
    expect(ownersOf(text, "lib/a.js")).toEqual(["@js"]);
    expect(ownersOf(text, "src/a.js")).toEqual(["@src-js"]);
    expect(ownersOf("*.js @js\n", "README.md")).toBeNull();
  });

  it("treats an empty owner list as 'unowned again' for the matched subtree", () => {
    const text = "/apps/ @octocat\n/apps/github\n";
    expect(ownersOf(text, "apps/other/a.ts")).toEqual(["@octocat"]);
    expect(ownersOf(text, "apps/github/a.ts")).toEqual([]);
  });

  it("anchors patterns with a leading or middle slash at the repository root", () => {
    expect(ownersOf("/docs/ @o", "docs/a.md")).toEqual(["@o"]);
    expect(ownersOf("/docs/ @o", "docs/x/y.md")).toEqual(["@o"]);
    expect(ownersOf("/docs/ @o", "other/docs/a.md")).toBeNull();
    expect(ownersOf("/docs @o", "docs/a.md")).toEqual(["@o"]);
    expect(ownersOf("/docs @o", "docs")).toEqual(["@o"]);
    expect(ownersOf("apps/web @o", "apps/web/a.ts")).toEqual(["@o"]);
    expect(ownersOf("apps/web @o", "x/apps/web/a.ts")).toBeNull();
  });

  it("matches a pattern without a slash at any depth, files and directories alike", () => {
    expect(ownersOf("docs/ @o", "docs/a.md")).toEqual(["@o"]);
    expect(ownersOf("docs/ @o", "x/y/docs/a.md")).toEqual(["@o"]);
    expect(ownersOf("docs/ @o", "docs")).toBeNull();
    expect(ownersOf("Makefile @o", "src/Makefile")).toEqual(["@o"]);
    expect(ownersOf("Makefile @o", "src/Makefile/inner.txt")).toEqual(["@o"]);
    expect(ownersOf("*.md @o", "docs/deep/a.md")).toEqual(["@o"]);
    expect(ownersOf("*.md @o", "a.mdx")).toBeNull();
  });

  it("matches a directory pattern only for files below it", () => {
    expect(ownersOf("/build/logs/ @o", "build/logs/a.txt")).toEqual(["@o"]);
    expect(ownersOf("/build/logs/ @o", "build/logs/x/a.txt")).toEqual(["@o"]);
    expect(ownersOf("/build/logs/ @o", "build/logs")).toBeNull();
    expect(ownersOf("/build/logs/ @o", "other/build/logs/a.txt")).toBeNull();
  });

  it("matches 'dir/*' against direct children only", () => {
    expect(ownersOf("docs/* @o", "docs/getting-started.md")).toEqual(["@o"]);
    expect(ownersOf("docs/* @o", "docs/build-app/troubleshooting.md")).toBeNull();
    expect(ownersOf("docs/* @o", "x/docs/a.md")).toBeNull();
    expect(ownersOf("/* @o", "README.md")).toEqual(["@o"]);
    expect(ownersOf("/* @o", "src/a.ts")).toBeNull();
    expect(ownersOf("* @o", "src/a.ts")).toEqual(["@o"]);
  });

  it("handles ** as a whole segment", () => {
    expect(ownersOf("**/logs @o", "logs")).toEqual(["@o"]);
    expect(ownersOf("**/logs @o", "build/logs/a.txt")).toEqual(["@o"]);
    expect(ownersOf("**/logs @o", "a/b/logs/c.txt")).toEqual(["@o"]);
    expect(ownersOf("**/logs @o", "a/mylogs/c.txt")).toBeNull();
    expect(ownersOf("abc/** @o", "abc/x")).toEqual(["@o"]);
    expect(ownersOf("abc/** @o", "abc/x/y")).toEqual(["@o"]);
    expect(ownersOf("abc/** @o", "abc")).toBeNull();
    expect(ownersOf("a/**/b @o", "a/b")).toEqual(["@o"]);
    expect(ownersOf("a/**/b @o", "a/x/y/b/c.ts")).toEqual(["@o"]);
    expect(ownersOf("a/**/b @o", "x/a/b")).toBeNull();
    expect(ownersOf("** @o", "any/where.txt")).toEqual(["@o"]);
    expect(ownersOf("**/* @o", "deep/nested/file.txt")).toEqual(["@o"]);
  });

  it("never lets * or ? cross a slash and treats runs of three stars as one star", () => {
    expect(ownersOf("/src/*.ts @o", "src/a.ts")).toEqual(["@o"]);
    expect(ownersOf("/src/*.ts @o", "src/a/b.ts")).toBeNull();
    expect(ownersOf("/a?.txt @o", "ab.txt")).toEqual(["@o"]);
    expect(ownersOf("/a?.txt @o", "a.txt")).toBeNull();
    expect(ownersOf("/a?.txt @o", "a/b.txt")).toBeNull();
    expect(ownersOf("/src/***.ts @o", "src/a.ts")).toEqual(["@o"]);
    expect(ownersOf("/src/***.ts @o", "src/a/b.ts")).toBeNull();
    expect(ownersOf("/src/*.ts @o", "src/dir.ts/inner.js")).toEqual(["@o"]);
  });

  it("is case sensitive", () => {
    expect(ownersOf("/Docs/ @o", "docs/a.md")).toBeNull();
    expect(ownersOf("*.MD @o", "a.md")).toBeNull();
  });

  it("supports backslash escapes and treats brackets as literal characters", () => {
    expect(ownersOf("\\*.js @o", "*.js")).toEqual(["@o"]);
    expect(ownersOf("\\*.js @o", "a.js")).toBeNull();
    expect(ownersOf("/dir\\ with\\ space/ @o", "dir with space/x.txt")).toEqual(["@o"]);
    expect(ownersOf("/a[1].js @o", "a[1].js")).toEqual(["@o"]);
    expect(ownersOf("/a[1].js @o", "a1.js")).toBeNull();
  });

  it("matches non-ASCII names literally", () => {
    expect(ownersOf("/docs/café/ @o", "docs/café/a.md")).toEqual(["@o"]);
    expect(ownersOf("/docs/café/ @o", "docs/cafe/a.md")).toBeNull();
  });
});

describe("parseCodeowners — hostile input", () => {
  it("rejects a file with a NUL byte", () => {
    expect(rejectionCode(() => parseCodeowners("* @a\n\u0000\n"))).toBe("insights/codeowners-rejected");
  });

  it("rejects a file above the 3 MiB limit and accepts one just below it", () => {
    const filler = "# ".padEnd(1000, "x") + "\n";
    const repeats = Math.floor(CODEOWNERS_MAX_BYTES / filler.length);
    const below = filler.repeat(repeats);
    expect(below.length).toBeLessThanOrEqual(CODEOWNERS_MAX_BYTES);
    expect(parseCodeowners(below).rules).toEqual([]);
    expect(rejectionCode(() => parseCodeowners(below + filler.repeat(2)))).toBe("insights/codeowners-rejected");
    // Multi-byte characters count by their UTF-8 size, not by UTF-16 units.
    const wide = "€".repeat(Math.floor(CODEOWNERS_MAX_BYTES / 3) + 1);
    expect(rejectionCode(() => parseCodeowners(`# ${wide}`))).toBe("insights/codeowners-rejected");
  });

  it("skips a line above 4096 characters and keeps reading", () => {
    const text = `/a/ @a\n/${"x".repeat(5000)} @b\n/c/ @c\n`;
    const parsed = parseCodeowners(text);
    expect(parsed.rules.map((rule) => rule.owners[0])).toEqual(["@a", "@c"]);
    expect(parsed.skipped.byReason["line-too-long"]).toBe(1);
  });

  it("skips patterns with more than 256 segments", () => {
    const parsed = parseCodeowners(`${"a/".repeat(300)}b @o\n/ok @o\n`);
    expect(parsed.rules.map((rule) => rule.pattern)).toEqual(["/ok"]);
    expect(parsed.skipped.byReason["pattern-too-deep"]).toBe(1);
  });

  it("rejects a rule set above the rule limit instead of truncating it", () => {
    const text = Array.from({ length: 51 }, (_, index) => `/f${String(index)} @o`).join("\n");
    expect(parseCodeowners(text, { maxRules: 51 }).rules).toHaveLength(51);
    expect(rejectionCode(() => parseCodeowners(text, { maxRules: 50 }))).toBe("insights/codeowners-rejected");
  });

  it("finishes pathological wildcard patterns quickly and within the step budget", () => {
    const evil = `${"*a".repeat(30)}*b`;
    const text = `${evil} @o\n**/**/**/**/**/**/x @o\n${"a/**/".repeat(20)}z @o\n`;
    const parsed = parseCodeowners(text);
    const path = `${"a".repeat(200)}.txt`;
    const started = performance.now();
    const budget = createMatchBudget(5_000_000);
    expect(findOwningRule(parsed.rules, path, budget)).toBeUndefined();
    expect(findOwningRule(parsed.rules, `${"a/".repeat(60)}y`, budget)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("throws a dedicated error when the step budget is exhausted", () => {
    const parsed = parseCodeowners("*a*a*a*a*b @o\n");
    expect(() => findOwningRule(parsed.rules, "a".repeat(500), createMatchBudget(100))).toThrow(
      CodeownersBudgetExceeded,
    );
  });

  it("evaluates a large rule set without building anything from the file content", () => {
    const text = Array.from({ length: 20_000 }, (_, index) => `/dir${String(index)}/ @team${String(index % 7)}`).join("\n");
    const parsed = parseCodeowners(text);
    expect(parsed.rules).toHaveLength(20_000);
    const budget = createMatchBudget(50_000_000);
    expect(findOwningRule(parsed.rules, "dir19990/x.ts", budget)?.owners).toEqual(["@team5"]);
    expect(findOwningRule(parsed.rules, "elsewhere/x.ts", budget)).toBeUndefined();
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "insights-codeowners-match.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/new\s+RegExp|RegExp\s*\(/);
  });
});

describe("findOwningRule — what the step budget is charged", () => {
  const spent = (budget: { remaining: number }, from: number): number => from - budget.remaining;

  it("does not visit, and so does not charge, anchored rules whose first directory cannot match", () => {
    const text = Array.from({ length: 10_000 }, (_, index) => `/dir${String(index)}/sub/** @team`).join("\n");
    const parsed = parseCodeowners(text);
    const budget = createMatchBudget(1_000_000);
    expect(findOwningRule(parsed.rules, "other/sub/file.ts", budget)).toBeUndefined();
    expect(spent(budget, 1_000_000)).toBeLessThan(200);
    expect(findOwningRule(parsed.rules, "dir77/sub/file.ts", budget)?.pattern).toBe("/dir77/sub/**");
  });

  it("charges every rule it does visit a realistic fixed cost, not one step", () => {
    const text = Array.from({ length: 1000 }, (_, index) => `*.ext${String(index)} @team`).join("\n");
    const parsed = parseCodeowners(text);
    const budget = createMatchBudget(10_000_000);
    expect(findOwningRule(parsed.rules, "a.ts", budget)).toBeUndefined();
    // One real visit costs on the order of a hundred nanoseconds; the budget counts steps of a few.
    expect(spent(budget, 10_000_000)).toBeGreaterThanOrEqual(1000 * 20);
  });

  it("returns the same owner as scanning every rule from the last one, whatever mix of rules it indexes", () => {
    const patterns = [
      "/src/** @a", "*.ts @b", "/src/core/ @c", "docs/ @d", "/docs/*.md @e", "**/test/** @f",
      "/apps/web/ @g", "*.md @h", "/src/core/internal/ @i", "/README.md @j", "src/legacy/* @k", "/apps/*/package.json @l",
    ];
    const rules = parseCodeowners(patterns.join("\n")).rules;
    const paths = [
      "src/a.ts", "src/core/x.ts", "src/core/internal/y.ts", "docs/readme.md", "docs/guide/x.md", "apps/web/index.ts",
      "apps/api/package.json", "README.md", "test/a.ts", "src/legacy/old.ts", "src/legacy/deep/old.ts", "misc/other.txt",
    ];
    for (const path of paths) {
      let expected: string | undefined;
      for (let position = rules.length - 1; position >= 0; position -= 1) {
        const single = rules[position];
        if (single !== undefined && findOwningRule([single], path, createMatchBudget(1_000_000)) !== undefined) {
          expected = single.pattern;
          break;
        }
      }
      expect(findOwningRule(rules, path, createMatchBudget(1_000_000))?.pattern, path).toBe(expected);
    }
  });
});
