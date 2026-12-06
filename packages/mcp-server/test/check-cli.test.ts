import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CLEAN_FILES,
  VIOLATING_VIEW,
  buildCheckCliBundle,
  createWorkspace,
  runCheck,
  treeDigest,
  writeFiles,
  type CheckCliBundle,
} from "./helpers/check-cli-fixture.js";
import { parseSarifOrThrow } from "./helpers/sarif-schema.js";

/**
 * `causoryn check` end to end (WP9-check, feature gap D16): the built CLI entry is
 * spawned on fixture workspaces with real git history. Exit codes: 0 = no finding at
 * or above --fail-on, 1 = findings, 2 = usage or runtime error. stdout carries only the
 * report; logs and errors go to stderr.
 */

let bundle: CheckCliBundle;
const workspaces: string[] = [];

function workspace(
  files: Readonly<Record<string, string>> = CLEAN_FILES,
  options: { readonly useGit?: boolean } = {},
): string {
  const root = createWorkspace(files, options);
  workspaces.push(root);
  return root;
}

beforeAll(() => {
  bundle = buildCheckCliBundle();
}, 120_000);

afterAll(() => {
  bundle.dispose();
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LONG = 120_000;

describe("causoryn check: exit codes and formats", () => {
  it("prints usage and exits 0 for --help", () => {
    const run = runCheck(bundle, ["--help"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("causoryn check");
    expect(run.stdout).toContain("--fail-on");
    expect(run.stdout).toContain("Exit codes");
  }, LONG);

  it("exits 0 for a clean workspace and prints a text summary", () => {
    const root = workspace();
    const run = runCheck(bundle, [root]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Summary: findings=0 errors=0 warnings=0 notes=0 suppressed=0");
  }, LONG);

  it("exits 1 and reports the forbidden import as a SARIF error with a relative location", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    const run = runCheck(bundle, [root, "--format", "sarif", "--base", "HEAD"]);
    expect(run.status, run.stderr).toBe(1);
    const log = parseSarifOrThrow(run.stdout);
    const results = log.runs[0]?.results ?? [];
    expect(results).toHaveLength(1);
    const result = results[0];
    expect(result?.ruleId).toBe("causoryn/architecture/ui-no-db");
    expect(result?.level).toBe("error");
    expect(result?.locations?.[0]?.physicalLocation.artifactLocation).toEqual({
      uri: "src/ui/view.ts",
      uriBaseId: "%SRCROOT%",
    });
    expect(result?.partialFingerprints?.["causorynFinding/v1"]).toMatch(/^[0-9a-f]{64}$/);
    expect(log.runs[0]?.tool.driver.name).toBe("causoryn");
    expect(log.runs[0]?.tool.driver.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(run.stdout).not.toContain(root);
    expect(run.stdout).not.toContain(os.tmpdir());
    expect(run.stdout.endsWith("\n")).toBe(true);
  }, LONG);

  it("applies --fail-on to the threshold: none and note-level runs stay 0, warning is not hit by an error-only run", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    expect(runCheck(bundle, [root, "--fail-on", "none"]).status).toBe(0);
    expect(runCheck(bundle, [root, "--fail-on", "warning"]).status).toBe(1);
    expect(runCheck(bundle, [root, "--fail-on", "error"]).status).toBe(1);
  }, LONG);

  it("prints the JSON format with the same findings", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    const run = runCheck(bundle, [root, "--format", "json"]);
    expect(run.status, run.stderr).toBe(1);
    const parsed = JSON.parse(run.stdout) as { summary: { errors: number }; findings: { ruleId: string }[] };
    expect(parsed.summary.errors).toBe(1);
    expect(parsed.findings[0]?.ruleId).toBe("causoryn/architecture/ui-no-db");
  }, LONG);

  it("defaults the workspace to the current directory", () => {
    const root = workspace();
    const run = runCheck(bundle, [], { cwd: root });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Summary: findings=0");
  }, LONG);

  it("exits 2 with empty stdout for a bad flag, a missing workspace and an unknown ref", () => {
    const root = workspace();
    const bad = runCheck(bundle, ["--bogus"]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("[causoryn] error:");

    const missing = runCheck(bundle, [path.join(root, "does-not-exist")]);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");

    const ref = runCheck(bundle, [root, "--base", "no-such-ref-anywhere"]);
    expect(ref.status).toBe(2);
    expect(ref.stdout).toBe("");
    expect(ref.stderr).toContain("[causoryn] error:");
  }, LONG);

  it("rejects UNC and device paths lexically, for the workspace and for --output (exit 2, no network access)", () => {
    const root = workspace();
    const unc = runCheck(bundle, ["\\\\192.0.2.1\\share\\repo"]);
    expect(unc.status).toBe(2);
    expect(unc.stdout).toBe("");
    expect(unc.stderr).toContain("UNC");

    const device = runCheck(bundle, ["\\\\?\\GLOBALROOT\\Device\\x"]);
    expect(device.status).toBe(2);
    expect(device.stderr).toContain("UNC");

    const out = runCheck(bundle, [root, "--output", "\\\\192.0.2.1\\share\\r.sarif"]);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("UNC");
  }, LONG);

  it("keeps stdout machine-readable: the whole stdout is one JSON document and logs stay on stderr", () => {
    const root = workspace();
    const run = runCheck(bundle, [root, "--format", "sarif"]);
    expect(run.status).toBe(0);
    expect(() => JSON.parse(run.stdout)).not.toThrow();
    expect(run.stdout).not.toContain("[causoryn]");
  }, LONG);
});

describe("causoryn check: trusted rules and determinism", () => {
  it("still finds the violation when the rules were weakened in the working tree (rules come from --base)", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    writeFiles(root, { ".causoryn/architecture.rules.yaml": "version: 1\nrules: []\n" });
    const run = runCheck(bundle, [root, "--format", "sarif", "--base", "HEAD"]);
    expect(run.status, run.stderr).toBe(1);
    const log = parseSarifOrThrow(run.stdout);
    expect(log.runs[0]?.results?.[0]?.ruleId).toBe("causoryn/architecture/ui-no-db");
  }, LONG);

  it("falls back to the working-tree rules outside git and says so in a notification", () => {
    const root = workspace({ ...CLEAN_FILES, "src/ui/view.ts": VIOLATING_VIEW }, { useGit: false });
    const run = runCheck(bundle, [root, "--format", "sarif"]);
    expect(run.status, run.stderr).toBe(1);
    const log = parseSarifOrThrow(run.stdout);
    const ids = (log.runs[0]?.invocations?.[0]?.toolExecutionNotifications ?? []).map((n) => n.descriptor?.id);
    expect(ids).toContain("rules-untrusted-working-tree");
  }, LONG);

  it("honours a baseline from the trusted ref: a suppressed finding does not fail the run", () => {
    const root = workspace({
      ...CLEAN_FILES,
      "src/ui/view.ts": VIOLATING_VIEW,
      ".causoryn/architecture.baseline.yaml": [
        "version: 1",
        "suppressions:",
        "  - ruleId: ui-no-db",
        '    from: "src/ui/view.ts"',
        '    to: "src/db/store.ts"',
        '    reason: "Known legacy import"',
        "    owner: team-a",
        '    date: "2026-12-01"',
        "",
      ].join("\n"),
    });
    const run = runCheck(bundle, [root, "--format", "sarif", "--base", "HEAD"]);
    expect(run.status, run.stderr).toBe(0);
    const results = parseSarifOrThrow(run.stdout).runs[0]?.results ?? [];
    expect(results).toHaveLength(1);
    expect(results[0]?.suppressions).toEqual([{ kind: "external", status: "accepted" }]);
  }, LONG);

  it("is byte-identical across runs and across two copies of the fixture in different directories", () => {
    const first = workspace();
    const second = workspace();
    for (const root of [first, second]) writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    const a = runCheck(bundle, [first, "--format", "sarif", "--base", "HEAD"]);
    const b = runCheck(bundle, [first, "--format", "sarif", "--base", "HEAD"]);
    const c = runCheck(bundle, [second, "--format", "sarif", "--base", "HEAD"]);
    expect(a.status).toBe(1);
    expect(b.stdout).toBe(a.stdout);
    expect(c.stdout).toBe(a.stdout);
  }, LONG);

  it("reports a missing rules file as not evaluated by default and as an error for an explicit --checks", () => {
    const root = workspace({ "package.json": CLEAN_FILES["package.json"] as string, "src/a.ts": "export const a = 1;\n" });
    const lenient = runCheck(bundle, [root, "--format", "sarif"]);
    expect(lenient.status, lenient.stderr).toBe(0);
    const ids = (parseSarifOrThrow(lenient.stdout).runs[0]?.invocations?.[0]?.toolExecutionNotifications ?? []).map(
      (n) => n.descriptor?.id,
    );
    expect(ids).toContain("architecture-rules-missing");

    const strict = runCheck(bundle, [root, "--checks", "architecture"]);
    expect(strict.status).toBe(2);
    expect(strict.stdout).toBe("");
  }, LONG);
});

describe("causoryn check: read-only and --output", () => {
  it("leaves the analysed workspace byte-for-byte unchanged and creates no data directory", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    const before = treeDigest(root);
    const run = runCheck(bundle, [root, "--format", "sarif", "--base", "HEAD", "--insights", "dead-code,dependencies"]);
    expect(run.status, run.stderr).toBe(1);
    expect(treeDigest(root)).toBe(before);
    expect(readdirSync(root).sort()).toEqual([".causoryn", ".git", "package.json", "src"]);
  }, LONG);

  it("writes the report only to the path the user names, keeps stdout empty and keeps the exit code", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    const outDir = mkdtempSync(path.join(os.tmpdir(), "causoryn-check-out-"));
    workspaces.push(outDir);
    const target = path.join(outDir, "results.sarif");
    const run = runCheck(bundle, [root, "--format", "sarif", "--output", target]);
    expect(run.status, run.stderr).toBe(1);
    expect(run.stdout).toBe("");
    const log = parseSarifOrThrow(readFileSync(target, "utf8"));
    expect(log.runs[0]?.results).toHaveLength(1);
    expect(readdirSync(outDir)).toEqual(["results.sarif"]);
  }, LONG);

  it("writes nothing into the workspace when --output is not given", () => {
    const root = workspace();
    const run = runCheck(bundle, [root, "--format", "sarif"]);
    expect(run.status).toBe(0);
    expect(existsSync(path.join(root, "results.sarif"))).toBe(false);
  }, LONG);

  it("refuses an --output inside .git of the workspace (exit 2, nothing written)", () => {
    const root = workspace();
    const target = path.join(root, ".git", "causoryn-report.sarif");
    const run = runCheck(bundle, [root, "--format", "sarif", "--output", target]);
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
    expect(existsSync(target)).toBe(false);
  }, LONG);

  it("allows --output inside the workspace only when the user names that path", () => {
    const root = workspace();
    const target = path.join(root, "causoryn.sarif");
    const run = runCheck(bundle, [root, "--format", "sarif", "--output", target]);
    expect(run.status, run.stderr).toBe(0);
    expect(parseSarifOrThrow(readFileSync(target, "utf8")).version).toBe("2.1.0");
  }, LONG);

  it("refuses an --output whose directory does not exist (exit 2)", () => {
    const root = workspace();
    const target = path.join(os.tmpdir(), "causoryn-missing-dir-xyz", "r.sarif");
    const run = runCheck(bundle, [root, "--output", target]);
    expect(run.status).toBe(2);
    expect(existsSync(path.dirname(target))).toBe(false);
  }, LONG);
});

describe("causoryn check: contract drift", () => {
  const SPEC_V1 = [
    "openapi: 3.0.3",
    "info:",
    "  title: Pets",
    "  version: 1.0.0",
    "paths:",
    "  /pets:",
    "    get:",
    "      operationId: listPets",
    "      responses:",
    '        "200":',
    "          description: ok",
    "  /pets/{id}:",
    "    get:",
    "      operationId: getPet",
    "      parameters:",
    "        - name: id",
    "          in: path",
    "          required: true",
    "          schema:",
    "            type: string",
    "      responses:",
    '        "200":',
    "          description: ok",
    "",
  ].join("\n");
  const SPEC_V2 = SPEC_V1.split("\n").slice(0, 11).concat([""]).join("\n");

  it("reports a removed endpoint against the trusted base as a SARIF error and exits 1", () => {
    const root = workspace({ ...CLEAN_FILES, "api/openapi.yaml": SPEC_V1 });
    writeFiles(root, { "api/openapi.yaml": SPEC_V2 });
    const run = runCheck(bundle, [root, "--base", "HEAD", "--contract", "api/openapi.yaml", "--format", "sarif"]);
    expect(run.status, run.stderr).toBe(1);
    const results = parseSarifOrThrow(run.stdout).runs[0]?.results ?? [];
    const drift = results.filter((result) => result.ruleId.startsWith("causoryn/contracts/"));
    expect(drift.length).toBeGreaterThan(0);
    expect(drift.some((result) => result.level === "error")).toBe(true);
    expect(drift[0]?.locations?.[0]?.physicalLocation.artifactLocation.uri).toBe("api/openapi.yaml");
  }, LONG);

  it("is clean when the contract file did not change", () => {
    const root = workspace({ ...CLEAN_FILES, "api/openapi.yaml": SPEC_V1 });
    const run = runCheck(bundle, [root, "--base", "HEAD", "--contract", "api/openapi.yaml"]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Summary: findings=0");
  }, LONG);

  it("rejects --contract without --base and a contract that exists nowhere (exit 2)", () => {
    const root = workspace({ ...CLEAN_FILES, "api/openapi.yaml": SPEC_V1 });
    expect(runCheck(bundle, [root, "--contract", "api/openapi.yaml"]).status).toBe(2);
    const gone = runCheck(bundle, [root, "--base", "HEAD", "--contract", "api/missing.yaml"]);
    expect(gone.status).toBe(2);
    expect(gone.stdout).toBe("");
  }, LONG);

  it("never reads a contract path outside the workspace (exit 2)", () => {
    const root = workspace();
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "causoryn-outside-"));
    const outside = path.join(outsideDir, "spec.yaml");
    writeFileSync(outside, SPEC_V1);
    try {
      const run = runCheck(bundle, [root, "--base", "HEAD", "--contract", outside]);
      expect(run.status).toBe(2);
      expect(run.stdout).toBe("");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  }, LONG);
});

describe("causoryn check: insights", () => {
  const FILES: Readonly<Record<string, string>> = {
    ...CLEAN_FILES,
    "package.json": `${JSON.stringify(
      { name: "fixture-app", version: "1.0.0", main: "src/app/main.ts", dependencies: { "left-pad": "^1.3.0" } },
      null,
      2,
    )}\n`,
    "src/app/main.ts": 'import { view } from "../ui/view";\n\nexport function run(): number {\n  return view();\n}\n',
    "src/orphan.ts": "export function neverCalled(): number {\n  return 3;\n}\n",
  };

  it("reports an unused declared dependency and dead code as notes: exit 0 by default, 1 with --fail-on note", () => {
    const root = workspace(FILES);
    const base = [root, "--format", "sarif", "--insights", "dead-code,dependencies"];
    const run = runCheck(bundle, base);
    expect(run.status, run.stderr).toBe(0);
    const results = parseSarifOrThrow(run.stdout).runs[0]?.results ?? [];
    const ruleIds = results.map((result) => result.ruleId);
    expect(ruleIds).toContain("causoryn/insights/unused-dependency");
    expect(ruleIds).toContain("causoryn/insights/dead-code");
    expect(results.every((result) => result.level === "note")).toBe(true);
    const dependency = results.find((result) => result.ruleId === "causoryn/insights/unused-dependency");
    expect(dependency?.locations?.[0]?.physicalLocation.artifactLocation.uri).toBe("package.json");

    expect(runCheck(bundle, [...base, "--fail-on", "note"]).status).toBe(1);
  }, LONG);

  it("emits no insight results unless they are requested", () => {
    const root = workspace(FILES);
    const run = runCheck(bundle, [root, "--format", "sarif"]);
    expect(run.status, run.stderr).toBe(0);
    expect(parseSarifOrThrow(run.stdout).runs[0]?.results).toEqual([]);
  }, LONG);
});

describe("causoryn check: configuration", () => {
  it("drops storage settings from CAUSORYN_CONFIG so a data database is never opened", () => {
    const root = workspace();
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "causoryn-check-data-"));
    workspaces.push(dataDir);
    const config = JSON.stringify({ storage: { dataDbPath: path.join(dataDir, "graph.sqlite") }, index: { maxFiles: 500 } });
    const run = runCheck(bundle, [root], { env: { CAUSORYN_CONFIG: config } });
    expect(run.status, run.stderr).toBe(0);
    expect(readdirSync(dataDir)).toEqual([]);
  }, LONG);

  it("fails with exit 2 when the file limit from the shared configuration is exceeded", () => {
    const root = workspace();
    const run = runCheck(bundle, [root], { env: { CAUSORYN_CONFIG: JSON.stringify({ index: { maxFiles: 1 } }) } });
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
  }, LONG);
});
