import { writeFileSync } from "node:fs";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MAX_COVERAGE_REPORTS } from "@causoryn/preflight";
import { afterEach, describe, expect, it } from "vitest";

import {
  CausorynToolError,
  createCausorynContext,
  createCausorynMcpServer,
  deriveTestPlan,
  DeriveTestPlanDataSchema,
  preflightChange,
  type CausorynContext,
} from "../src/index.js";
import {
  COVERAGE_AGGREGATE_MAX_BYTES,
  COVERAGE_REPORT_MAX_BYTES,
} from "../src/tools/preflight/coverage-input.js";
import {
  LCOV_WITH_TEST_IDENTITY,
  LCOV_WITHOUT_TEST_IDENTITY,
  makeTempDir,
  paddedLcov,
  removeTempDirs,
  writeSampleWorkspace,
} from "./coverage-wiring-fixtures.js";

/**
 * WP8 wiring end to end: coverage reports named by the host reach the test plan through
 * causoryn_derive_test_plan and the full-profile causoryn_preflight_change.
 */

const FIXED_NOW = "2026-11-24T10:00:00.000Z";
const CHANGE_SET = { changedSymbols: ["OrderService.create"] };
const REPORT = { path: "reports/lcov.info" };
/** The sample workspace imports an unresolvable package, so its index state is "partial". */
const OK_STATUSES = ["ok", "partial"];

const contexts: CausorynContext[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  while (contexts.length > 0) contexts.pop()?.close();
  removeTempDirs();
});

function indexedWorkspace(report: string | undefined = LCOV_WITH_TEST_IDENTITY): {
  readonly root: string;
  readonly context: CausorynContext;
} {
  const root = makeTempDir("e2e");
  writeSampleWorkspace(root);
  if (report !== undefined) writeFileSync(path.join(root, "reports", "lcov.info"), report, "utf8");
  const context = createCausorynContext(
    { workspaceId: "default", allowRoots: [root], autoIndex: true },
    { clock: () => FIXED_NOW },
  );
  contexts.push(context);
  return { root, context };
}

async function rejection(work: Promise<unknown>): Promise<CausorynToolError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof CausorynToolError) return error;
    throw error;
  }
  throw new Error("expected the call to be rejected");
}

function dataOf(envelope: { readonly data: unknown }) {
  return DeriveTestPlanDataSchema.parse(envelope.data);
}

describe("causoryn_derive_test_plan with coverageReports", () => {
  it("without coverage the plan has no coverage fields (shape unchanged)", async () => {
    const { context } = indexedWorkspace();
    const envelope = await deriveTestPlan(context, "req-1", { changeSet: CHANGE_SET });
    expect(OK_STATUSES).toContain(envelope.status);
    const data = dataOf(envelope);
    expect(Object.keys(data)).not.toContain("coverage");
    expect(Object.keys(data.summary)).not.toContain("observed");
  }, 60_000);

  it("adds summary.observed and a coverage section labelled observed + heuristic", async () => {
    const { context } = indexedWorkspace();
    const plain = dataOf(await deriveTestPlan(context, "req-plain", { changeSet: CHANGE_SET }));
    const envelope = await deriveTestPlan(context, "req-cov", {
      changeSet: CHANGE_SET,
      coverageReports: [REPORT],
    });
    expect(OK_STATUSES).toContain(envelope.status);
    const data = dataOf(envelope);
    const coverage = data.coverage;
    expect(coverage).toBeDefined();
    expect(coverage?.reports).toEqual([
      { index: 1, format: "lcov", testIdentity: "recorded", files: 1, mappedFiles: 1, unmatchedFiles: 0, ambiguousFiles: 0 },
    ]);
    expect(coverage?.observedCandidates).toHaveLength(1);
    const observed = coverage?.observedCandidates[0];
    expect(observed?.matchLevel).toBe("observed");
    expect(observed?.resolution).toBe("heuristic");
    expect(observed?.evidenceIds).toEqual([]);
    expect(observed?.testQualifiedName).toBe("OrderService > creates");
    expect(observed?.changedQualifiedName).toBe("OrderService.create");
    expect(observed?.source).toEqual({ reportIndex: 1, format: "lcov", file: "src/order-service.ts" });
    expect(data.summary.observed).toBe(1);
    // ordinary candidates keep their own match levels and stay out of the observed list
    for (const candidate of data.candidates) {
      expect(["direct", "naming", "call-site"]).toContain(candidate.matchLevel);
    }
    expect(data.planId).not.toBe(plain.planId);
    expect(data.rationales.length).toBeGreaterThanOrEqual(plain.rationales.length);
  }, 60_000);

  it("reports suite coverage without inventing a test when the report names no test", async () => {
    const { context } = indexedWorkspace(LCOV_WITHOUT_TEST_IDENTITY);
    const data = dataOf(
      await deriveTestPlan(context, "req-suite", { changeSet: CHANGE_SET, coverageReports: [REPORT] }),
    );
    expect(data.coverage?.observedCandidates).toEqual([]);
    expect(data.coverage?.suiteCovered).toHaveLength(1);
    expect(data.coverage?.suiteCovered[0]?.testIdentity).toBe("unknown");
    expect(data.summary.observed).toBe(0);
  }, 60_000);

  it("is deterministic: two identical calls return identical data and warnings", async () => {
    const { context } = indexedWorkspace();
    const input = { changeSet: CHANGE_SET, coverageReports: [REPORT] };
    const first = await deriveTestPlan(context, "req-a", input);
    const second = await deriveTestPlan(context, "req-b", input);
    expect(JSON.stringify(second.data)).toBe(JSON.stringify(first.data));
    expect(second.warnings).toEqual(first.warnings);
  }, 60_000);

  it("the plan id follows the report content", async () => {
    const { root, context } = indexedWorkspace();
    const first = dataOf(await deriveTestPlan(context, "req-1", { changeSet: CHANGE_SET, coverageReports: [REPORT] }));
    writeFileSync(path.join(root, "reports", "lcov.info"), LCOV_WITH_TEST_IDENTITY.replace("DA:4,1", "DA:4,0"), "utf8");
    const second = dataOf(await deriveTestPlan(context, "req-2", { changeSet: CHANGE_SET, coverageReports: [REPORT] }));
    expect(second.planId).not.toBe(first.planId);
  }, 60_000);

  it("rejects coverageReports together with preflightId (a stored plan is content-addressed and coverage-free)", async () => {
    const { context } = indexedWorkspace();
    const error = await rejection(
      deriveTestPlan(context, "req-pf", { preflightId: "preflight:abc", coverageReports: [REPORT] }),
    );
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain(
      'parameter "coverageReports" is not used by causoryn_derive_test_plan with preflightId',
    );
    expect(error.message).toContain("it applies to changeSet calls");
  }, 60_000);

  it("rejects that combination before it looks at the workspace", async () => {
    const { context } = indexedWorkspace();
    const error = await rejection(
      deriveTestPlan(context, "req-pf-ws", {
        workspaceId: "not-a-workspace",
        preflightId: "preflight:abc",
        coverageReports: [REPORT],
      }),
    );
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain('parameter "coverageReports"');
  }, 60_000);

  it("never echoes the workspace root or report-internal absolute paths", async () => {
    const { root, context } = indexedWorkspace();
    const slashed = root.replaceAll("\\", "/");
    const leaky = [
      "TN:OrderService > creates",
      `SF:${slashed}/src/order-service.ts`,
      "DA:2,1",
      "DA:3,1",
      "DA:4,1",
      "end_of_record",
      "SF:/srv/build-agent/src/other.ts",
      "DA:1,1",
      "end_of_record",
      "",
    ].join("\n");
    writeFileSync(path.join(root, "reports", "lcov.info"), leaky, "utf8");
    const envelope = await deriveTestPlan(context, "req-leak", { changeSet: CHANGE_SET, coverageReports: [REPORT] });
    const text = JSON.stringify(envelope);
    expect(text).not.toContain("/srv/build-agent");
    expect(text).not.toContain(slashed);
    expect(text).not.toContain(root);
    expect(dataOf(envelope).coverage?.observedCandidates).toHaveLength(1);
  }, 60_000);

  it("surfaces reader failures through existing codes without a path", async () => {
    const { root, context } = indexedWorkspace();
    const missing = await rejection(
      deriveTestPlan(context, "req-missing", { changeSet: CHANGE_SET, coverageReports: [{ path: "reports/none.info" }] }),
    );
    expect(missing.code).toBe("PATH_DENIED");
    writeFileSync(path.join(root, "reports", "junk.info"), "not a report\n", "utf8");
    const junk = await rejection(
      deriveTestPlan(context, "req-junk", { changeSet: CHANGE_SET, coverageReports: [{ path: "reports/junk.info" }] }),
    );
    expect(junk.code).toBe("INVALID_ARGUMENT");
    for (const error of [missing, junk]) {
      expect(error.message).not.toContain(root);
      expect(error.message).not.toContain("none.info");
      expect(error.message).not.toContain("junk.info");
    }
  }, 60_000);

  it("truncates at the real aggregate cap with one fixed warning", async () => {
    const { root, context } = indexedWorkspace();
    const seven = COVERAGE_REPORT_MAX_BYTES - 1024 * 1024;
    writeFileSync(path.join(root, "reports", "one.info"), paddedLcov(seven), "utf8");
    writeFileSync(path.join(root, "reports", "two.info"), paddedLcov(seven), "utf8");
    writeFileSync(path.join(root, "reports", "three.info"), paddedLcov(3 * 1024 * 1024), "utf8");
    expect(seven * 2 + 3 * 1024 * 1024).toBeGreaterThan(COVERAGE_AGGREGATE_MAX_BYTES);
    const envelope = await deriveTestPlan(context, "req-cap", {
      changeSet: CHANGE_SET,
      coverageReports: [{ path: "reports/one.info" }, { path: "reports/two.info" }, { path: "reports/three.info" }],
    });
    expect(dataOf(envelope).coverage?.reports).toHaveLength(2);
    expect(envelope.warnings).toContain(
      "coverage reports truncated: the aggregate read limit was reached after 2 of 3 report(s); the rest were not used",
    );
  }, 120_000);
});

describe("causoryn_preflight_change (full manifest path) with coverageReports", () => {
  it("derives the plan with coverage; testPlanId and preflightId follow the coverage-backed plan", async () => {
    const { context } = indexedWorkspace();
    const base = { intent: "change OrderService.create", targetSymbols: ["OrderService.create"] };
    const plain = await preflightChange(context, "req-plain", base);
    const withCoverage = await preflightChange(context, "req-cov", { ...base, coverageReports: [REPORT] });
    expect(OK_STATUSES).toContain(withCoverage.status);
    const plainData = plain.data as Record<string, unknown>;
    const data = withCoverage.data as Record<string, unknown>;
    const testPlan = data["testPlan"] as { planId: string; coverage?: { observedCandidates: unknown[] } };
    expect(testPlan.coverage?.observedCandidates).toHaveLength(1);
    expect(data["testPlanId"]).toBe(testPlan.planId);
    expect(data["testPlanId"]).not.toBe(plainData["testPlanId"]);
    expect(data["preflightId"]).not.toBe(plainData["preflightId"]);
  }, 60_000);

  it("without coverage the manifest and plan are exactly what they were (no coverage fields)", async () => {
    const { context } = indexedWorkspace();
    const envelope = await preflightChange(context, "req-plain", {
      intent: "change OrderService.create",
      targetSymbols: ["OrderService.create"],
    });
    const data = envelope.data as Record<string, unknown>;
    const testPlan = data["testPlan"] as Record<string, unknown>;
    expect(Object.keys(testPlan)).not.toContain("coverage");
    expect(Object.keys(testPlan["summary"] as Record<string, unknown>)).not.toContain("observed");
  }, 60_000);

  it("rejects coverageReports when no test plan is derived", async () => {
    const { context } = indexedWorkspace();
    const error = await rejection(
      preflightChange(context, "req-noplan", {
        intent: "change OrderService.create",
        targetSymbols: ["OrderService.create"],
        includeTestPlan: false,
        coverageReports: [REPORT],
      }),
    );
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain('parameter "coverageReports"');
  }, 60_000);
});

const COVERAGE_LIMITATION =
  "test plan includes coverage reports (testPlanId binds them); a later test-plan call with this preflightId re-derives the plan without coverage, so its planId differs";
const COVERAGE_FREE_WARNING =
  "the stored manifest's test plan was built with coverage reports; this re-derived plan has none, so its planId differs from the manifest's testPlanId";

describe("a coverage-backed manifest and the preflightId path", () => {
  const BASE = { intent: "change OrderService.create", targetSymbols: ["OrderService.create"] };

  it("records one fixed limitation on a manifest whose plan used coverage, and none otherwise", async () => {
    const { context } = indexedWorkspace();
    const plain = (await preflightChange(context, "req-plain", BASE)).data as { limitations: string[] };
    const withCoverage = (await preflightChange(context, "req-cov", { ...BASE, coverageReports: [REPORT] }))
      .data as { limitations: string[] };
    expect(plain.limitations).not.toContain(COVERAGE_LIMITATION);
    expect(withCoverage.limitations).toContain(COVERAGE_LIMITATION);
    expect(withCoverage.limitations.filter((entry) => entry === COVERAGE_LIMITATION)).toHaveLength(1);
  }, 60_000);

  it("derive_test_plan on that preflightId warns that the plan is coverage-free and its id differs", async () => {
    const { context } = indexedWorkspace();
    const stored = (await preflightChange(context, "req-cov", { ...BASE, coverageReports: [REPORT] })).data as {
      preflightId: string;
      testPlanId: string;
    };
    const replay = await deriveTestPlan(context, "req-replay", { preflightId: stored.preflightId });
    const data = dataOf(replay);
    expect(replay.warnings).toContain(COVERAGE_FREE_WARNING);
    expect(Object.keys(data)).not.toContain("coverage");
    expect(data.planId).not.toBe(stored.testPlanId);
  }, 60_000);

  it("a coverage-free manifest keeps the invariant: same planId, no coverage warning", async () => {
    const { context } = indexedWorkspace();
    const stored = (await preflightChange(context, "req-plain", BASE)).data as {
      preflightId: string;
      testPlanId: string;
    };
    const replay = await deriveTestPlan(context, "req-replay", { preflightId: stored.preflightId });
    expect(dataOf(replay).planId).toBe(stored.testPlanId);
    expect(replay.warnings).not.toContain(COVERAGE_FREE_WARNING);
  }, 60_000);

  it("the include test-plan call of preflight_change gives the same warning", async () => {
    const { context } = indexedWorkspace();
    const stored = (await preflightChange(context, "req-cov", { ...BASE, coverageReports: [REPORT] })).data as {
      preflightId: string;
    };
    const server = createCausorynMcpServer(context, { toolProfile: "full", outputSchemaProfile: "full" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "vitest-client", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    const result = (await client.callTool({
      name: "causoryn_preflight_change",
      arguments: { include: ["test-plan"], preflightId: stored.preflightId },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    const envelope = result.structuredContent as { warnings: string[] };
    expect(envelope.warnings).toContain(COVERAGE_FREE_WARNING);
  }, 60_000);
});

describe("MCP surface", () => {
  async function connect(
    context: CausorynContext,
    toolProfile: "core" | "full",
  ): Promise<Client> {
    const server = createCausorynMcpServer(context, { toolProfile, outputSchemaProfile: "full" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "vitest-client", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    return client;
  }

  it("advertises coverageReports on the full-profile tools only (core listing untouched)", async () => {
    const { context } = indexedWorkspace(undefined);
    const full = await connect(context, "full");
    const fullTools = (await full.listTools()).tools;
    for (const name of ["causoryn_preflight_change", "causoryn_derive_test_plan"]) {
      const tool = fullTools.find((candidate) => candidate.name === name);
      const property = (tool?.inputSchema.properties as Record<string, unknown> | undefined)?.["coverageReports"] as
        | { maxItems?: number; type?: string; description?: string }
        | undefined;
      expect(property, `${name} should advertise coverageReports`).toBeDefined();
      expect(property?.type).toBe("array");
      expect(property?.maxItems).toBe(MAX_COVERAGE_REPORTS);
      expect(property?.description ?? "").not.toBe("");
    }
    const core = await connect(context, "core");
    const corePreflight = (await core.listTools()).tools.find((tool) => tool.name === "causoryn_preflight_change");
    expect(Object.keys(corePreflight?.inputSchema.properties ?? {})).not.toContain("coverageReports");
  }, 60_000);

  it("a full-profile client gets a coverage-backed plan from derive_test_plan", async () => {
    const { context } = indexedWorkspace();
    const client = await connect(context, "full");
    const result = (await client.callTool({
      name: "causoryn_derive_test_plan",
      arguments: { changeSet: CHANGE_SET, coverageReports: [REPORT] },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    const envelope = result.structuredContent as { status: string; data: { coverage?: { observedCandidates: unknown[] } } };
    expect(OK_STATUSES).toContain(envelope.status);
    expect(envelope.data.coverage?.observedCandidates).toHaveLength(1);
  }, 60_000);

  it("the core profile refuses the parameter at the schema (it is not part of that surface)", async () => {
    const { context } = indexedWorkspace();
    const client = await connect(context, "core");
    const result = (await client.callTool({
      name: "causoryn_preflight_change",
      arguments: { intent: "x", targetSymbols: ["OrderService.create"], coverageReports: [REPORT] },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
  }, 60_000);
});
