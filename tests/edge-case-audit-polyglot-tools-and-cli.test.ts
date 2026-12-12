import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";

import {
  EnvelopeSchema,
  createCausorynContext,
  createCausorynMcpServer,
  type ToolProfile,
} from "@causoryn/mcp-server";

import { parseSarifOrThrow } from "../packages/mcp-server/test/helpers/sarif-schema.js";
import {
  BUILT_CAUSORYN_CLI,
  FIXED_CLOCK_T0,
  REPO_ROOT,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Tools & CLI End-to-End Audit (Group 4):
 * Spec sources:
 * - docs/en/tool-contracts.md (preflight_change, verify_change, insights, git_insights)
 * - CHANGELOG.md [0.6.0] (causoryn check CLI, SARIF 2.1.0, exit codes 0/1/2)
 * - SARIF 2.1.0 (OASIS): always validated with the strict structural validator of
 *   packages/mcp-server/test/helpers/sarif-schema.ts; additionally cross-checked against the
 *   official OASIS JSON Schema when a local copy exists (the schema is governed by the OASIS
 *   IPR policy and is not vendored into this MIT repository, so CI checkouts skip that part).
 */

const WS = "ws_audit_tools_cli";
const SARIF_SCHEMA_PATH = path.join(REPO_ROOT, "raw", "context-inject", "standards", "sarif-oasis-2.1.0-schema.json");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
}

function writeRel(root: string, rel: string, content: string): void {
  const full = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function createGitProject(files: Readonly<Record<string, string>>): { readonly root: string; readonly tip: string } {
  const ws = createTempWorkspace("causoryn-audit-tools-", files);
  cleanups.push(ws.cleanup);
  git(ws.root, "init", "-b", "main");
  git(ws.root, "config", "user.email", "audit-dev@example.invalid");
  git(ws.root, "config", "user.name", "Audit Dev");
  git(ws.root, "config", "commit.gpgsign", "false");
  git(ws.root, "add", "-A");
  git(ws.root, "commit", "-m", "initial commit");
  const tip = git(ws.root, "rev-parse", "HEAD").trim();
  return { root: ws.root, tip };
}

async function openClient(root: string, toolProfile: ToolProfile): Promise<Client> {
  const ctx = createCausorynContext(
    { workspaceId: WS, allowRoots: [root], autoIndex: true },
    { clock: () => FIXED_CLOCK_T0, logger: () => {} },
  );
  const server = createCausorynMcpServer(ctx, { toolProfile, outputSchemaProfile: "full" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "audit-tools-client", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    ctx.close();
  });
  return client;
}

async function callOk(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  expect(res.isError, `${name}: ${JSON.stringify(res.content)}`).toBeFalsy();
  const parsed = EnvelopeSchema.safeParse(res.structuredContent);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  const env = (parsed as { success: true; data: Record<string, unknown> }).data;
  expect(env["error"], `${name} envelope error: ${JSON.stringify(env["error"])}`).toBeNull();
  return env;
}

interface AjvValidateFn {
  (doc: unknown): boolean;
  readonly errors?: unknown;
}

interface AjvInstance {
  compile(schema: Record<string, unknown>): AjvValidateFn;
  errorsText(errors?: unknown): string;
}

const requireCjs = createRequire(import.meta.url);

function buildOfficialSarifValidator(): { validate: (doc: unknown) => boolean; errorsText: () => string } | null {
  if (!existsSync(SARIF_SCHEMA_PATH)) return null;
  const raw = JSON.parse(readFileSync(SARIF_SCHEMA_PATH, "utf8")) as Record<string, unknown>;
  const schema = { ...raw };
  delete schema["$schema"];
  delete schema["id"];
  const AjvCtor = requireCjs("ajv") as new (opts: Record<string, unknown>) => AjvInstance;
  const applyFormats = requireCjs("ajv-formats") as (instance: AjvInstance) => void;
  const ajv = new AjvCtor({ strict: false, validateSchema: false, allErrors: true });
  applyFormats(ajv);
  const fn = ajv.compile(schema);
  return {
    validate: (doc: unknown) => Boolean(fn(doc)),
    errorsText: () => ajv.errorsText(fn.errors),
  };
}

const OFFICIAL_SARIF_VALIDATOR = buildOfficialSarifValidator();

/** Strict structural SARIF 2.1.0 validation, plus the official OASIS schema when a local copy exists. */
function validateSarifOutput(stdout: string): void {
  parseSarifOrThrow(stdout);
  if (OFFICIAL_SARIF_VALIDATOR !== null) {
    const doc: unknown = JSON.parse(stdout);
    expect(OFFICIAL_SARIF_VALIDATOR.validate(doc), OFFICIAL_SARIF_VALIDATOR.errorsText()).toBe(true);
  }
}

function runCausorynCheck(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BUILT_CAUSORYN_CLI, "check", ...args], {
    encoding: "utf8",
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

const BASE_PROJECT: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify(
    {
      name: "@audit/orders",
      version: "1.0.0",
      type: "module",
      main: "src/api/server.ts",
      dependencies: { express: "^5.0.0", "unused-pkg": "^1.0.0" },
    },
    null,
    2,
  ),
  ".github/CODEOWNERS": "*.ts @platform-team\nsrc/api/** @api-team\n",
  ".causoryn/architecture.rules.yaml": [
    "version: 1",
    "rules:",
    "  - id: ui-no-db",
    "    type: forbidden-dependency",
    '    from: "src/ui/**"',
    '    to: "src/db/**"',
    "    edgeKinds: [IMPORTS]",
    "    severity: error",
    '    description: "UI must not import DB."',
    "",
  ].join("\n"),
  "openapi.yaml": [
    'openapi: "3.1.0"',
    "info: { title: Orders, version: '1.0.0' }",
    "paths:",
    "  /orders/{id}:",
    "    get:",
    "      operationId: getOrder",
    "      responses:",
    '        "200":',
    "          description: ok",
    "          content:",
    "            application/json:",
    "              schema:",
    "                type: object",
    "                required: [id, total]",
    "                properties: { id: { type: string }, total: { type: number } }",
    "",
  ].join("\n"),
  "src/db/repo.ts": "export function loadOrder(id: string): { id: string; total: number } { return { id, total: 10 }; }\n",
  "src/ui/view.ts": "export function renderOrder(id: string): string { return id; }\n",
  "src/api/server.ts": [
    'import express from "express";',
    'import { loadOrder } from "../db/repo.js";',
    "export function getOrderHandler(req: { params: { id: string } }): { id: string; total: number } {",
    "  return loadOrder(req.params.id);",
    "}",
    "export function startServer(): void {",
    "  const svc = express();",
    '  svc.get("/orders/:id", getOrderHandler);',
    "}",
    "export function complexBrancher(a: number, b: number, c: boolean): number {",
    "  if (a > 0 && b > 0) return c ? a + b : a - b;",
    "  if (a < 0 || b < 0) return -1;",
    "  for (let i = 0; i < 3; i += 1) { if (i === a) return i; }",
    "  return 0;",
    "}",
    "",
  ].join("\n"),
  "src/internal/unused.ts": "export function orphanDeadHelper(): number { return 42; }\n",
  "src/api/server.test.ts": [
    'import { describe, expect, it } from "vitest";',
    'import { getOrderHandler } from "./server.js";',
    'describe("orders", () => {',
    '  it("loads order", () => { expect(getOrderHandler({ params: { id: "1" } }).id).toBe("1"); });',
    "});",
    "",
  ].join("\n"),
};

describe("preflight_change (includeContracts) & verify_change (all 4 checks)", { timeout: 120_000 }, () => {
  it("preflight_change honors includeContracts true/false in full profile and verify_change detects breaking contracts + untrusted rule weakening", async () => {
    const { root } = createGitProject(BASE_PROJECT);
    const client = await openClient(root, "full");

    // 1. preflight_change with includeContracts: true lists produces/unknown contractChecks
    const pfWith = await callOk(client, "causoryn_preflight_change", {
      intent: "update getOrder response shape",
      targetFiles: ["src/api/server.ts"],
      includeContracts: true,
    });
    const pfData = pfWith["data"] as {
      preflightId: string;
      contractChecks: Array<{ contractName?: string; relation?: string; classification: string; status: string }>;
      testPlan: { candidates: unknown[] };
    };
    expect(pfData.preflightId).toMatch(/^preflight:[0-9a-f]{64}$/);
    const getOrderCheck = pfData.contractChecks.find((c) => c.contractName === "getOrder");
    expect(getOrderCheck).toBeDefined();
    expect(getOrderCheck?.relation).toBe("produces");
    expect(getOrderCheck?.classification).toBe("unknown");
    expect(getOrderCheck?.status).toBe("unknown");

    // 2. preflight_change with includeContracts: false omits contract checks
    const pfWithout = await callOk(client, "causoryn_preflight_change", {
      intent: "update getOrder response shape",
      targetFiles: ["src/api/server.ts"],
      includeContracts: false,
    });
    expect((pfWithout["data"] as { contractChecks: unknown[] }).contractChecks).toHaveLength(0);

    // 3. Edit working tree: break response type (number -> string), add forbidden UI->DB import, weaken rules in working tree!
    writeRel(
      root,
      "openapi.yaml",
      BASE_PROJECT["openapi.yaml"]!.replace("total: { type: number }", "total: { type: string }"),
    );
    writeRel(
      root,
      "src/ui/view.ts",
      'import { loadOrder } from "../db/repo.js";\nexport function renderOrder(id: string): string { return String(loadOrder(id).total); }\n',
    );
    writeRel(root, ".causoryn/architecture.rules.yaml", "version: 1\nrules: []\n");

    const verify1 = await callOk(client, "causoryn_verify_change", {
      preflightId: pfData.preflightId,
      checks: ["architecture", "graph-diff", "test-plan", "contracts"],
      observedTestRun: {
        state: "host_asserted",
        evidenceRef: "vitest-run-1",
        observedCount: 1,
        passedCount: 1,
        failedCount: 0,
        evidenceIds: ["host:custom-run-1"],
      },
    });
    const verify2 = await callOk(client, "causoryn_verify_change", {
      preflightId: pfData.preflightId,
      checks: ["architecture", "graph-diff", "test-plan", "contracts"],
      observedTestRun: {
        state: "host_asserted",
        evidenceRef: "vitest-run-1",
        observedCount: 1,
        passedCount: 1,
        failedCount: 0,
        evidenceIds: ["host:custom-run-1"],
      },
    });

    const vData = verify1["data"] as {
      reportId: string;
      verdict: string;
      architectureFindings: Array<{ ruleId: string }>;
      contractDrift: Array<{ compatibility: string; summary: string }>;
      tests: { state: string; engineVerified: boolean };
      checks: {
        architecture: { status: string };
        contracts: { status: string };
        graphDiff: { status: string };
        testPlan: { status: string };
      };
    };
    expect(vData.reportId).toBe((verify2["data"] as { reportId: string }).reportId);
    expect(vData.verdict).toBe("blocking_findings");
    // Trusted HEAD rules still caught ui-no-db despite working-tree weakening!
    expect(vData.architectureFindings.some((f) => f.ruleId === "ui-no-db")).toBe(true);
    expect(vData.checks.contracts.status).toBe("evaluated");
    expect(vData.contractDrift.some((d) => d.compatibility === "breaking_candidate")).toBe(true);
    expect(vData.checks.graphDiff.status).toBe("evaluated");
    expect(vData.tests.state).toBe("host_asserted");
    expect(vData.tests.engineVerified).toBe(false);
  });
});

describe("causoryn_insights & causoryn_git_insights (insights profile)", { timeout: 120_000 }, () => {
  it("runs dead_code, dependencies, complexity, rename_preview, delete_preview, and git churn/coupling/ownership", async () => {
    const { root } = createGitProject(BASE_PROJECT);
    // Add 3 extra commits touching src/api/server.ts + src/db/repo.ts together for churn & coupling.
    for (let i = 1; i <= 3; i += 1) {
      writeRel(root, "src/db/repo.ts", `${BASE_PROJECT["src/db/repo.ts"]}// rev ${i}\n`);
      writeRel(root, "src/api/server.ts", `${BASE_PROJECT["src/api/server.ts"]}// rev ${i}\n`);
      git(root, "add", "-A");
      git(root, "commit", "-m", `coupled change ${i}`);
    }

    const client = await openClient(root, "insights");

    // 1. dead_code
    const deadEnv = await callOk(client, "causoryn_insights", { mode: "dead_code" });
    const deadData = deadEnv["data"] as { candidates: Array<{ qualifiedName: string; confidence: string }> };
    const orphan = deadData.candidates.find((c) => c.qualifiedName.endsWith("orphanDeadHelper"));
    expect(orphan).toBeDefined();
    expect(["low", "medium"]).toContain(orphan?.confidence); // clamped without REFERENCES

    // 2. dependencies
    const depEnv = await callOk(client, "causoryn_insights", { mode: "dependencies" });
    const depData = depEnv["data"] as { findings: Array<{ kind: string; name: string }> };
    expect(depData.findings.some((f) => f.kind === "unused-declared" && f.name === "unused-pkg")).toBe(true);

    // 3. complexity
    const cxEnv = await callOk(client, "causoryn_insights", { mode: "complexity", minCyclomatic: 5 });
    const cxData = cxEnv["data"] as { rows: Array<{ qualifiedName: string; cyclomatic: number }> };
    expect(cxData.rows.some((r) => r.qualifiedName.endsWith("complexBrancher") && r.cyclomatic >= 5)).toBe(true);

    // 4. rename_preview (valid & reserved keyword invalid-name)
    const renOk = await callOk(client, "causoryn_insights", {
      mode: "rename_preview",
      symbol: "loadOrder",
      newName: "fetchOrder",
    });
    expect((renOk["data"] as { status: string }).status).toBe("ok");
    const renBad = await callOk(client, "causoryn_insights", {
      mode: "rename_preview",
      symbol: "loadOrder",
      newName: "return",
    });
    expect((renBad["data"] as { status: string }).status).toBe("invalid-name");

    // 5. delete_preview (blocked on used symbol)
    const delBlocked = await callOk(client, "causoryn_insights", { mode: "delete_preview", symbol: "loadOrder" });
    expect((delBlocked["data"] as { verdict: string }).verdict).toBe("blocked");

    // 6. git_insights: churn (authors count only — NEVER author name/email!)
    const churnEnv = await callOk(client, "causoryn_git_insights", { mode: "churn", minRevisions: 2 });
    const churnText = JSON.stringify(churnEnv);
    expect(churnText).not.toContain("audit-dev@example.invalid");
    expect(churnText).not.toContain("Audit Dev");
    const churnFiles = (churnEnv["data"] as { files: Array<{ path: string; revisions: number; authors: number }> }).files;
    expect(churnFiles.some((f) => f.path === "src/api/server.ts" && f.revisions === 4 && f.authors === 1)).toBe(true);

    // 7. git_insights: coupling
    const coupEnv = await callOk(client, "causoryn_git_insights", {
      mode: "coupling",
      minRevisions: 2,
      minSharedRevisions: 2,
      minDegree: 50,
    });
    const pairs = (coupEnv["data"] as { pairs: Array<{ a: string; b: string; sharedRevisions: number }> }).pairs;
    expect(
      pairs.some(
        (p) =>
          (p.a === "src/api/server.ts" && p.b === "src/db/repo.ts") ||
          (p.b === "src/api/server.ts" && p.a === "src/db/repo.ts"),
      ),
    ).toBe(true);

    // 8. git_insights: ownership (CODEOWNERS last matching rule wins)
    const ownEnv = await callOk(client, "causoryn_git_insights", { mode: "ownership" });
    const ownFiles = (ownEnv["data"] as { files: Array<{ path: string; owners: string[] }> }).files;
    const apiFile = ownFiles.find((f) => f.path === "src/api/server.ts");
    expect(apiFile?.owners).toEqual(["@api-team"]);
  });
});

describe("causoryn check CLI: SARIF 2.1.0 validation & exit codes 0/1/2", { timeout: 120_000 }, () => {
  it("exits 0 on clean workspace and emits SARIF that passes the strict SARIF 2.1.0 validation", () => {
    const { root } = createGitProject(BASE_PROJECT);
    const run = runCausorynCheck([root, "--format", "sarif", "--base", "HEAD"]);
    expect(run.status, run.stderr).toBe(0);
    validateSarifOutput(run.stdout);
    expect(run.stdout).not.toContain(root);
  });

  it("exits 1 on architecture + contract + insights findings, emits valid SARIF 2.1.0, and is byte-deterministic", () => {
    const { root } = createGitProject(BASE_PROJECT);
    writeRel(
      root,
      "src/ui/view.ts",
      'import { loadOrder } from "../db/repo.js";\nexport function renderOrder(id: string): string { return String(loadOrder(id).total); }\n',
    );
    writeRel(
      root,
      "openapi.yaml",
      BASE_PROJECT["openapi.yaml"]!.replace("total: { type: number }", "total: { type: string }"),
    );

    const args = [
      root,
      "--format",
      "sarif",
      "--base",
      "HEAD",
      "--checks",
      "architecture,contracts",
      "--contract",
      "openapi.yaml",
      "--insights",
      "dead-code,dependencies",
      "--fail-on",
      "error",
    ];
    const run1 = runCausorynCheck(args);
    const run2 = runCausorynCheck(args);
    expect(run1.status, run1.stderr).toBe(1);
    expect(run1.stdout).toBe(run2.stdout); // byte-for-byte deterministic

    validateSarifOutput(run1.stdout);
    const doc = JSON.parse(run1.stdout) as { runs: Array<{ results: Array<{ ruleId: string }> }> };
    const ruleIds = (doc.runs[0]?.results ?? []).map((r) => r.ruleId);
    expect(ruleIds.some((id) => id.includes("ui-no-db"))).toBe(true);
    expect(ruleIds.some((id) => id.startsWith("causoryn/contracts/"))).toBe(true);
    expect(ruleIds.some((id) => id.startsWith("causoryn/insights/"))).toBe(true);

    // --fail-on none exits 0 even with findings
    const runNone = runCausorynCheck([...args.slice(0, -1), "none"]);
    expect(runNone.status, runNone.stderr).toBe(0);
  });

  it("exits 2 with empty stdout on bad flag, unknown --base ref, and UNC workspace path", () => {
    const { root } = createGitProject(BASE_PROJECT);
    for (const badArgs of [
      ["--unknown-flag"],
      [root, "--base", "refs/heads/no-such-branch-xyz"],
      ["\\\\192.0.2.1\\share\\repo"],
    ]) {
      const res = runCausorynCheck(badArgs);
      expect(res.status, `args=${badArgs.join(" ")}`).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("[causoryn]");
    }
  });
});
