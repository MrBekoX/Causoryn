import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseArchitecturePolicy, type ForbiddenDependencyRule } from "@causoryn/graph";
import { describe, expect, it } from "vitest";

/**
 * WP9-check guardrails for `packages/mcp-server/src/check/`: the ring rule that covers
 * the directory, and the "no network, no shell, no LLM, bounded file size" red lines of
 * the project contract (AGENTS.md, code constraints 1-5) checked on the source itself.
 */

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CHECK_DIR = path.join(REPO_ROOT, "packages", "mcp-server", "src", "check");

function checkSources(): readonly { readonly relative: string; readonly text: string }[] {
  return readdirSync(CHECK_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => ({
      relative: `packages/mcp-server/src/check/${entry.name}`,
      text: readFileSync(path.join(CHECK_DIR, entry.name), "utf8"),
    }));
}

describe("check directory guardrails", () => {
  it("has the expected modules (guards against a vacuous pass)", () => {
    const names = checkSources().map((source) => path.basename(source.relative));
    const expectedModules = [
      "architecture-findings.ts",
      "check-args.ts",
      "check-errors.ts",
      "check-main.ts",
      "check-runner.ts",
      "check-stages.ts",
      "check-types.ts",
      "contract-findings.ts",
      "fail-on.ts",
      "findings-cap.ts",
      "findings-order.ts",
      "insight-findings.ts",
      "manifest-reader.ts",
      "output-writer.ts",
      "path-guard.ts",
      "report-json.ts",
      "report-text.ts",
      "sanitize.ts",
      "sarif.ts",
      "tracked-files.ts",
    ];
    // The directory holds exactly these modules: a new one is added here and to the README agent map.
    expect([...names].sort()).toEqual(expectedModules);
  });

  it("is covered by an adapters/** forbidden-dependency rule in the architecture policy", () => {
    const policy = parseArchitecturePolicy(
      readFileSync(path.join(REPO_ROOT, ".causoryn", "architecture.rules.yaml"), "utf8"),
    );
    const rule = policy.rules.find(
      (candidate): candidate is ForbiddenDependencyRule =>
        candidate.type === "forbidden-dependency" && candidate.id === "mcp-server-check-dir-no-adapters",
    );
    expect(rule, "rule mcp-server-check-dir-no-adapters is missing").toBeDefined();
    expect(rule?.to.source).toBe("adapters/**");
    for (const source of checkSources()) {
      expect(rule?.from.matches(source.relative), source.relative).toBe(true);
    }
  });

  it("uses no network, shell, subprocess or model API", () => {
    const forbidden = [
      /from\s+["']node:(?:http|https|http2|net|tls|dgram|dns|child_process|vm|worker_threads)["']/,
      /\bfetch\s*\(/,
      /\bXMLHttpRequest\b/,
      /\bWebSocket\b/,
      /\bchild_process\b/,
      /\bexecSync\b|\bspawnSync\b|\bexec\s*\(/,
      /from\s+["'](?:openai|@anthropic-ai\/sdk|langchain|@langchain\/[^"']+)["']/,
    ];
    for (const source of checkSources()) {
      for (const pattern of forbidden) {
        expect(pattern.test(source.text), `${source.relative} matches ${String(pattern)}`).toBe(false);
      }
    }
  });

  it("keeps every module below the 500-line production limit", () => {
    for (const source of checkSources()) {
      expect(source.text.split("\n").length, source.relative).toBeLessThanOrEqual(500);
    }
  });

  it("keeps one string comparator, one UNC/device guard and one error path in the entry (no copies)", () => {
    const sources = checkSources();
    const named = (match: (text: string) => boolean): string[] =>
      sources.filter((source) => match(source.text)).map((source) => path.basename(source.relative));
    expect(named((text) => /function compareStrings\b/.test(text))).toEqual(["findings-order.ts"]);
    expect(named((text) => /\?\s*-1\s*:\s*[\w.]+\s*>\s*[\w.]+\s*\?\s*1\s*:\s*0/.test(text))).toEqual(["findings-order.ts"]);
    expect(named((text) => /\bisUncOrDevicePath\(/.test(text))).toEqual(["path-guard.ts"]);
    const entry = sources.find((source) => source.relative.endsWith("check-main.ts"));
    expect(entry?.text).not.toContain("CheckOutputError");
  });

  it("takes the language list from the indexing planner instead of keeping a copy that can drift", () => {
    const sources = checkSources();
    const tracked = sources.find((source) => source.relative.endsWith("tracked-files.ts"));
    expect(tracked?.text).toMatch(/import\s*\{[^}]*\bisLanguageSource\b[^}]*\}\s*from\s*"@causoryn\/indexing"/);
    // No extension literal of the planner's lists in the check directory.
    for (const source of sources) {
      expect(/["']\.(?:tsx|mts|cts|jsx|mjs|cjs|py|rs)["']/.test(source.text), source.relative).toBe(false);
    }
  });

  it("writes to stdout only through the injected sink, never with console.log or process.stdout", () => {
    for (const source of checkSources()) {
      if (source.relative.endsWith("check-main.ts")) continue;
      expect(/console\.log|process\.stdout/.test(source.text), source.relative).toBe(false);
    }
  });
});
