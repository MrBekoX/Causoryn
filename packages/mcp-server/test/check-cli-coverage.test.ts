import { rmSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CLEAN_FILES,
  buildCheckCliBundle,
  createWorkspace,
  runCheck,
  type CheckCliBundle,
} from "./helpers/check-cli-fixture.js";

/**
 * `causoryn check` coverage honesty (fix round 1): what is capped in the report never
 * changes the summary or the exit code (C1), a listed contract file that yields no
 * contract is never reported as clean (C2), and the dependency insight says when its
 * manifests were skipped (SEC-7).
 */

let bundle: CheckCliBundle;
const workspaces: string[] = [];

function workspace(files: Readonly<Record<string, string>>, options: { readonly useGit?: boolean } = {}): string {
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

const LONG = 240_000;

interface JsonReport {
  readonly summary: { readonly findings: number; readonly errors: number; readonly warnings: number };
  readonly findings: readonly { readonly ruleId: string; readonly level: string }[];
  readonly notifications: readonly { readonly code: string; readonly message: string }[];
  readonly checks: readonly { readonly name: string; readonly status: string }[];
}

function parse(stdout: string): JsonReport {
  return JSON.parse(stdout) as JsonReport;
}

const TWO_LEVEL_RULES = [
  "version: 1",
  "rules:",
  "  - id: a-ui-no-db",
  "    type: forbidden-dependency",
  '    from: "src/ui/**"',
  '    to: "src/db/**"',
  "    edgeKinds: [IMPORTS]",
  "    severity: warning",
  '    description: "The UI layer should not import the database layer."',
  "  - id: z-special-no-admin",
  "    type: forbidden-dependency",
  '    from: "src/special/**"',
  '    to: "src/admin/**"',
  "    edgeKinds: [IMPORTS]",
  "    severity: error",
  '    description: "Special code must not import admin code."',
  "",
].join("\n");

describe("C1: a capped report keeps the full summary and the exit code", () => {
  it("fails on an error finding that sorts after more warnings than the report cap", () => {
    const files: Record<string, string> = {
      ".causoryn/architecture.rules.yaml": TWO_LEVEL_RULES,
      "package.json": CLEAN_FILES["package.json"] as string,
      "src/db/store.ts": "export function query(): number {\n  return 1;\n}\n",
      "src/admin/a.ts": "export function admin(): number {\n  return 2;\n}\n",
      "src/special/s.ts": 'import { admin } from "../admin/a";\n\nexport const s = admin();\n',
    };
    for (let index = 0; index < 1050; index += 1) {
      files[`src/ui/v${String(index).padStart(4, "0")}.ts`] =
        `import { query } from "../db/store";\n\nexport const v${String(index)} = query();\n`;
    }
    const root = workspace(files);
    const run = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"]);
    expect(run.status, run.stderr).toBe(1);
    const report = parse(run.stdout);
    expect(report.summary.errors).toBe(1);
    expect(report.summary.warnings).toBe(1050);
    expect(report.summary.findings).toBe(1051);
    expect(report.findings).toHaveLength(1000);
    expect(report.findings.some((finding) => finding.level === "error")).toBe(true);
    const note = report.notifications.find((entry) => entry.code === "architecture-findings-truncated");
    expect(note?.message).toContain("51");
    expect(note?.message).toContain("warnings");
  }, LONG);
});

const SWAGGER_TWO = ['swagger: "2.0"', "info:", "  title: Old", "  version: 1.0.0", "paths: {}", ""].join("\n");

describe("C2: a contract file that yields no contract is not reported as clean", () => {
  it("reports it as a notification by default and fails the run for an explicit --checks contracts", () => {
    const root = workspace({ ...CLEAN_FILES, "api/swagger.yaml": SWAGGER_TWO });
    const lenient = runCheck(bundle, [root, "--base", "HEAD", "--contract", "api/swagger.yaml", "--format", "json"]);
    expect(lenient.status, lenient.stderr).toBe(0);
    const report = parse(lenient.stdout);
    const note = report.notifications.find((entry) => entry.code === "contracts-file-not-recognised");
    expect(note?.message).toContain("api/swagger.yaml");
    expect(report.checks.find((entry) => entry.name === "contracts")?.status).toBe("not_evaluated");

    const strict = runCheck(bundle, [root, "--base", "HEAD", "--contract", "api/swagger.yaml", "--checks", "contracts"]);
    expect(strict.status).toBe(2);
    expect(strict.stdout).toBe("");
    expect(strict.stderr).toContain("api/swagger.yaml");
  }, LONG);
});

describe("SEC-7: skipped manifests are reported by the dependency insight", () => {
  it("tells apart a skipped (oversized) manifest from a workspace without manifests", () => {
    const oversized = JSON.stringify({
      name: "fixture-app",
      version: "1.0.0",
      description: "x".repeat(1_150_000),
      dependencies: { "left-pad": "^1.3.0" },
    });
    const root = workspace({ ...CLEAN_FILES, "package.json": oversized });
    const run = runCheck(bundle, [root, "--format", "json", "--insights", "dependencies"]);
    expect(run.status, run.stderr).toBe(0);
    const report = parse(run.stdout);
    const codes = report.notifications.map((entry) => entry.code);
    expect(codes).toContain("insights-manifests-skipped");
    expect(codes).not.toContain("insights-dependencies-no-manifest");
    expect(report.checks.find((entry) => entry.name === "dependencies")?.status).toBe("not_evaluated");

    const bare = workspace({
      ".causoryn/architecture.rules.yaml": CLEAN_FILES[".causoryn/architecture.rules.yaml"] as string,
      "src/a.ts": "export const a = 1;\n",
    });
    const absent = runCheck(bundle, [bare, "--format", "json", "--insights", "dependencies"]);
    const absentCodes = parse(absent.stdout).notifications.map((entry) => entry.code);
    expect(absentCodes).toContain("insights-dependencies-no-manifest");
    expect(absentCodes).not.toContain("insights-manifests-skipped");
  }, LONG);
});
