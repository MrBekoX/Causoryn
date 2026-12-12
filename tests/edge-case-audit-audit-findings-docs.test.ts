import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  CORE_TOOL_NAMES,
  INSIGHTS_TOOL_NAMES,
  SERVER_VERSION,
  TOOL_NAMES,
} from "@causoryn/mcp-server";

import { REPO_ROOT } from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Cheap, deterministic doc & version consistency regression tests for Audit Findings:
 * A-16, A-17, A-18, A-19, A-20.
 *
 * Purely external findings (A-21 GitHub repo labels, S-01 external CVE-2026-104850
 * advisory verification, S-03 cross-OS/4-host pre-tag measurements) are tracked
 * outside this test suite.
 */

function readRepoFile(...segments: string[]): string {
  return readFileSync(path.join(REPO_ROOT, ...segments), "utf8");
}

function countFilesNamed(dir: string, filename: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += countFilesNamed(full, filename);
    else if (entry.isFile() && entry.name === filename) total += 1;
  }
  return total;
}

function headingCount(markdown: string): number {
  return markdown.split(/\r?\n/).filter((line) => /^#{1,6}\s+/.test(line)).length;
}

describe("Audit Findings — Post-Bump Drift, Claims-vs-Code & TR/EN Parity (A-16..A-20)", () => {
  // Finding A-16 [MEDIUM]: CHANGELOG.md:24, 41, 52, 54, 71, 87, 93, 107
  it("GAP: [A-16] CHANGELOG.md must have no internal contradictions or post-bump drift against lockfile, fixtures, and built dist", () => {
    const changelog = readRepoFile("CHANGELOG.md");
    const lock = JSON.parse(readRepoFile("package-lock.json")) as {
      packages?: Record<string, { version?: string }>;
    };
    const minimatchVersion = lock.packages?.["node_modules/minimatch"]?.version ?? "";

    // 1. minimatch 11.0.9 advisory already fixed by PR #71 (11.0.10)
    if (minimatchVersion >= "11.0.10") {
      expect(changelog, "CHANGELOG still lists minimatch 11.0.9 advisory as open").not.toContain("minimatch` 11.0.9");
    }

    // 2. Conflicting tools/list char counts (14,601 vs 14,996)
    expect(changelog, "CHANGELOG contains stale 14,996 tools/list figure alongside 14,601").not.toContain("14,996");

    // 3. Conflicting bundle manifest entry count (36-entry vs 41 entries)
    expect(changelog, "CHANGELOG line 41 says 36-entry manifest while actual is 41").not.toContain("36-entry bundle manifest");

    // 4. Actual oracle.txt count on disk vs claimed 233
    const actualOracles = countFilesNamed(path.join(REPO_ROOT, "tests", "fixtures"), "oracle.txt");
    expect(changelog, `CHANGELOG claims 233 oracle.txt fixtures, disk has ${String(actualOracles)}`).not.toMatch(
      /\b233 fixtures hold an `oracle\.txt`/,
    );

    // 5. Built worker + 4 wasm bytes vs claimed 5,538,429
    const distDir = path.join(REPO_ROOT, "packages", "causoryn", "dist");
    const actualBytes =
      statSync(path.join(distDir, "tree-sitter-worker.mjs")).size +
      statSync(path.join(distDir, "tree-sitter", "web-tree-sitter.wasm")).size +
      statSync(path.join(distDir, "tree-sitter", "tree-sitter-java.wasm")).size +
      statSync(path.join(distDir, "tree-sitter", "tree-sitter-kotlin.wasm")).size +
      statSync(path.join(distDir, "tree-sitter", "tree-sitter-php.wasm")).size;
    expect(changelog, `CHANGELOG claims 5,538,429 bytes, actual built dist is ${String(actualBytes)} bytes`).not.toContain(
      "5,538,429",
    );

    // 6. Package layer manifest list must include pom.xml / gradle / composer.json
    const pkgBullet = changelog.split(/\r?\n/).find((l) => l.includes("A Package/Module layer is derived for every language")) ?? "";
    expect(pkgBullet, "CHANGELOG Package/Module bullet omits Maven/Gradle/Composer").toContain("pom.xml");
  });

  // Finding A-17 [MEDIUM]: package.json:5
  it("GAP: [A-17] root package.json _versionDecision must reflect post-bump MCP SDK v2 (2.4.0) and -32602 breaking change", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as { version: string; _versionDecision?: string };
    expect(pkg.version).toBe(SERVER_VERSION);
    expect(pkg._versionDecision ?? "").toContain("2.4.0");
    expect(pkg._versionDecision ?? "").toContain("-32602");
  });

  // Finding A-18 [MEDIUM]: docs/{,en/}security-pass.md:71, 84, 102, 110-111
  it("GAP: [A-18] docs/{,en/}security-pass.md must match actual 34-tool full profile, bare bundle lib.d.ts, and tree-sitter bundle contents", () => {
    // Full profile count: 29 legacy TOOL_NAMES + 3 consolidated (status, trace, contracts) + 2 insights = 34
    const actualFullCount = new Set([
      ...TOOL_NAMES,
      ...CORE_TOOL_NAMES,
      ...INSIGHTS_TOOL_NAMES,
    ]).size;
    expect(actualFullCount).toBe(34);

    for (const rel of ["docs/security-pass.md", "docs/en/security-pass.md"]) {
      const text = readRepoFile(...rel.split("/"));
      expect(text, `${rel} still states 32 tools in full profile instead of 34`).not.toMatch(/\b32 (?:tools|araç)\b/);
      expect(text, `${rel} still claims bare bundle carries no lib.*.d.ts`).not.toMatch(/carries no TypeScript default library|lib\.\*\.d\.ts.*taşımaz/i);
    }
  });

  // Finding A-19 [MEDIUM]: ADR-015, language-analyzers.md, implementation-status.md, project-overview.tr-en.md
  it("GAP: [A-19] technical claims and TR/EN docs must be consistent with 0.6.0 code (Laravel resource, Directory.Build.targets, insights profile, 8 languages)", () => {
    const adrEn = readRepoFile("docs", "en", "adr", "ADR-015-tree-sitter-wasm-languages.md");
    const adrTr = readRepoFile("docs", "adr", "ADR-015-tree-sitter-wasm-languages.md");
    expect(adrEn, "ADR-015 EN contradicts route-resources.ts").not.toMatch(/Route::resource.*produce no routes/i);
    expect(adrTr, "ADR-015 TR omits [English] twin link").toContain("[English]");

    const langEn = readRepoFile("docs", "en", "language-analyzers.md");
    expect(langEn, "language-analyzers.md still claims Directory.Build.targets is not evaluated").not.toMatch(
      /Not evaluated.*Directory\.Build\.targets/,
    );

    const statusTr = readRepoFile("docs", "implementation-status.md");
    const statusEn = readRepoFile("docs", "en", "implementation-status.md");
    expect(statusEn, "implementation-status.md retains stale 14,996 tools/list figure").not.toContain("14,996");
    expect(
      headingCount(statusTr),
      `TR/EN implementation-status.md heading count drift (TR=${String(headingCount(statusTr))}, EN=${String(headingCount(statusEn))})`,
    ).toBe(headingCount(statusEn));

    const overview = readRepoFile("docs", "project-overview.tr-en.md");
    expect(overview, "project-overview.tr-en.md still says 5 dilli instead of 8").not.toContain("5 dilli");
  });

  // Finding A-20 [MEDIUM]: wiki/index.md, wiki/decisions.md, wiki/log.md (local-only wiki when present)
  it("GAP: [A-20] wiki/ must be synchronized with 0.6.0 release (version, ADR-015, and 0.6.0 log entry)", () => {
    if (!existsSync(path.join(REPO_ROOT, "wiki"))) return;
    const wikiIndex = readRepoFile("wiki", "index.md");
    const wikiDecisions = readRepoFile("wiki", "decisions.md");
    const wikiLog = readRepoFile("wiki", "log.md");

    expect(wikiIndex, "wiki/index.md still states v0.5.0").toContain(`v${SERVER_VERSION}`);
    expect(wikiDecisions, "wiki/decisions.md omits ADR-015").toContain("ADR-015");
    expect(wikiLog, "wiki/log.md has no 0.6.0 entry").toContain(SERVER_VERSION);
  });
});
