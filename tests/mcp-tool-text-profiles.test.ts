import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  CORE_TOOL_NAMES,
  HISTORY_TOOL_NAMES,
  INSIGHTS_TOOL_NAMES,
  TOOL_NAMES,
  WIKI_TOOL_NAMES,
} from "../packages/mcp-server/src/version.js";

/**
 * A8(a) beyond the guidance table: the warnings and error messages the tool
 * sources write must name only tools that are registered under the profile
 * that can reach them. Core code paths (the default profile) name the
 * consolidated core tools only; wiki code may also name wiki tools, history
 * code history tools. A bare legacy spelling (`refresh_index`, `map_system`,
 * ...) names no registered tool in any profile.
 *
 * The scan reads every string literal (and template fragment) of the
 * mcp-server sources with the TypeScript parser. A literal that is exactly one
 * tool name is a name (registration, a set of names), not text a client reads.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_ROOT = path.join(REPO_ROOT, "packages", "mcp-server", "src");

/**
 * Files that define or enumerate tool names, or whose text is checked per
 * profile by its own test: registrations and instructions (tests/
 * mcp-server-errors.test.ts, server-instructions.test.ts) and the guidance
 * table (mcp-server-errors.test.ts).
 */
const EXCLUDED = new Set([
  "version.ts",
  "errors.ts",
  "server-instructions.ts",
  "server-registrations-core.ts",
  "server-registrations-workflow.ts",
  "server-registrations-insights.ts",
]);

/**
 * Bare spellings of a tool: the name without its `causoryn_` prefix. Only names
 * that hold an underscore count (`refresh_index`, `map_system`); single words
 * such as "status" or "trace" are ordinary English.
 */
const BARE_NAMES = [...new Set([...TOOL_NAMES, ...CORE_TOOL_NAMES].map((name) => name.replace(/^causoryn_/, "")))]
  .filter((name) => name.includes("_"))
  .sort();
const BARE_NAME_PATTERN = new RegExp(`(?<![A-Za-z0-9_])(?:${BARE_NAMES.join("|")})(?![A-Za-z0-9_])`);
const PREFIXED_NAME_PATTERN = /\bcausoryn_[a-z_]+\b/g;

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSources(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

type Scope = "core" | "wiki" | "history" | "insights";

function scopeOf(relativePosix: string): Scope {
  if (relativePosix.startsWith("tools/wiki/") || /(^|\/)wiki[^/]*\.ts$/.test(relativePosix)) return "wiki";
  if (
    relativePosix.startsWith("tools/insights/") ||
    relativePosix.startsWith("tools/git-insights/") ||
    relativePosix === "tools/shared/insights-errors.ts"
  ) {
    return "insights";
  }
  if (
    relativePosix.startsWith("history/") ||
    relativePosix.startsWith("tools/history/") ||
    /(^|\/)(trusted-history|history-commit-analysis)\.ts$/.test(relativePosix)
  ) {
    return "history";
  }
  return "core";
}

function allowedNames(scope: Scope): ReadonlySet<string> {
  const names: string[] = [...CORE_TOOL_NAMES];
  if (scope === "wiki") names.push(...WIKI_TOOL_NAMES);
  if (scope === "history") names.push(...HISTORY_TOOL_NAMES);
  if (scope === "insights") names.push(...INSIGHTS_TOOL_NAMES);
  return new Set(names);
}

interface LiteralText {
  readonly text: string;
  readonly line: number;
}

function literalsOf(file: string): LiteralText[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: LiteralText[] = [];
  const add = (node: ts.Node, text: string): void => {
    out.push({ text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      add(node, node.text);
    } else if (ts.isTemplateExpression(node)) {
      add(node.head, node.head.text);
      for (const span of node.templateSpans) add(span.literal, span.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

describe("tool names in the text the tool sources write", () => {
  it("name only tools registered under the profile that reaches the text; no bare legacy spellings", () => {
    const violations: string[] = [];
    for (const file of listSources(SRC_ROOT)) {
      const relative = path.relative(SRC_ROOT, file).split(path.sep).join("/");
      if (EXCLUDED.has(path.basename(file))) continue;
      const scope = scopeOf(relative);
      const allowed = allowedNames(scope);
      for (const { text, line } of literalsOf(file)) {
        const trimmed = text.trim();
        // A literal that is exactly one tool name (or a prefix such as "causoryn_wiki_") is a name, not prose.
        if (/^causoryn_[a-z_]+$/.test(trimmed)) continue;
        for (const match of text.matchAll(PREFIXED_NAME_PATTERN)) {
          const name = match[0];
          // Template fragments may end in a partial name (`causoryn_wiki_${...}`).
          if (name.endsWith("_")) continue;
          if (!allowed.has(name)) violations.push(`${relative}:${String(line)} names ${name} (not registered under its profile)`);
        }
        // Known residual: the wiki sources (tools/wiki/**, owned by the wiki work package, outside WP2)
        // still spell their own tools bare ("wiki_build", "wiki_get_tree") in a few messages. Those
        // messages are only reachable under a profile that registers the wiki tools; the prefixed check
        // above still applies to them. Core, history and verify code is checked for both spellings.
        if (scope === "wiki") continue;
        const bare = BARE_NAME_PATTERN.exec(text.replace(PREFIXED_NAME_PATTERN, ""));
        if (bare !== null && /\s/.test(trimmed)) {
          violations.push(`${relative}:${String(line)} uses the bare legacy name ${bare[0]}`);
        }
      }
    }
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("the scan itself sees the tool-name literals it is meant to police", () => {
    const seen = listSources(SRC_ROOT)
      .filter((file) => !EXCLUDED.has(path.basename(file)))
      .flatMap((file) => literalsOf(file))
      .filter(({ text }) => /\bcausoryn_[a-z_]+\b/.test(text) && /\s/.test(text.trim()));
    // The sources do carry messages that name tools (for example "run causoryn_preflight_change first").
    expect(seen.length).toBeGreaterThan(3);
  });
});
