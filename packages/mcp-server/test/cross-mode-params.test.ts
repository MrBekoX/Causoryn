import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createCausorynContext,
  createCausorynMcpServer,
  type CausorynContext,
} from "../src/index.js";

/**
 * A7 — cross-mode parameters are never silently dropped. Every parameter that
 * is read in only some modes of a consolidated tool is rejected with
 * INVALID_ARGUMENT (naming the parameter and where it applies) when it is sent
 * in a mode that ignores it, and still accepted in the mode that reads it.
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(path.dirname(PKG_DIR));
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");

const GUARD_MARKER = "is not used by";

interface RejectRow {
  readonly tool: string;
  readonly shape: string;
  readonly base: Record<string, unknown>;
  readonly param: string;
  readonly value: unknown;
  /** Text the message must carry to tell the caller where the parameter applies. */
  readonly appliesTo: string;
}

interface AcceptRow {
  readonly tool: string;
  readonly shape: string;
  readonly base: Record<string, unknown>;
  readonly param: string;
  readonly value: unknown;
}

const TRACE_EXEC = { mode: "execution", entrypoint: "OrdersService.create" };
const TRACE_FLOW = { mode: "business-flow", flowSeed: "OrdersService.create" };
const MAP_DEFAULT = { profile: "default" };
const MAP_ONBOARDING = { profile: "onboarding" };
const PREFLIGHT_FULL = { intent: "rename a field" };
const COVERAGE_REPORTS = [{ path: "reports/lcov.info" }];
const PREFLIGHT_IMPACT = { include: ["impact"], targetSymbols: ["OrdersService.create"] };
const PREFLIGHT_PLAN = { include: ["test-plan"], preflightId: "preflight:missing" };
const CONTRACTS_CHECK = { action: "check", contracts: [{ base: "a.yaml", target: "b.yaml" }] };
const CONTRACTS_DRIFT = { action: "drift", base: ["a.yaml"], target: ["b.yaml"] };
const STATUS_INSPECT = { action: "inspect" };
const STATUS_REFRESH = { action: "refresh" };

const REJECT_ROWS: readonly RejectRow[] = [
  // causoryn_trace: execution drops the business-flow knobs.
  ...(
    [
      ["boundaries", ["CALLS"]],
      ["maxHops", 2],
      ["maxFlows", 2],
      ["maxNodes", 5],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_trace",
      shape: "mode execution",
      base: TRACE_EXEC,
      param,
      value,
      appliesTo: "business-flow",
    }),
  ),
  // causoryn_trace: business-flow drops the execution knobs.
  ...(
    [
      ["maxDepth", 2],
      ["maxPaths", 2],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_trace",
      shape: "mode business-flow",
      base: TRACE_FLOW,
      param,
      value,
      appliesTo: "execution",
    }),
  ),
  // causoryn_map_system: onboarding drops the paging/filter knobs.
  ...(
    [
      ["level", "L1"],
      ["filters", { pathPrefix: "src" }],
      ["maxNodes", 5],
      ["cursor", "abc"],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_map_system",
      shape: "profile onboarding",
      base: MAP_ONBOARDING,
      param,
      value,
      appliesTo: "default",
    }),
  ),
  // causoryn_map_system: default drops the onboarding knobs.
  ...(
    [
      ["audience", "beginner"],
      ["limits", { entryPointLimit: 3 }],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_map_system",
      shape: "profile default",
      base: MAP_DEFAULT,
      param,
      value,
      appliesTo: "onboarding",
    }),
  ),
  // causoryn_preflight_change: the full manifest path drops three narrow-path knobs.
  ...(
    [
      ["edgeKinds", ["CALLS"]],
      ["maxCandidates", 3],
      ["preflightId", "preflight:abc"],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_preflight_change",
      shape: "full manifest path",
      base: PREFLIGHT_FULL,
      param,
      value,
      appliesTo: param === "edgeKinds" ? "impact" : "test-plan",
    }),
  ),
  // causoryn_preflight_change: includeTestPlan is decided by include when include is set.
  {
    tool: "causoryn_preflight_change",
    shape: "full manifest path with include set",
    base: { intent: "rename a field", include: ["impact", "test-plan"] },
    param: "includeTestPlan",
    value: true,
    appliesTo: "without include",
  },
  // causoryn_preflight_change: coverage reports feed the test plan, so a call without one drops them.
  {
    tool: "causoryn_preflight_change",
    shape: "full manifest path without a test plan (includeTestPlan false)",
    base: { intent: "rename a field", includeTestPlan: false },
    param: "coverageReports",
    value: COVERAGE_REPORTS,
    appliesTo: "derive a test plan",
  },
  {
    tool: "causoryn_preflight_change",
    shape: "full manifest path without a test plan (include without test-plan)",
    base: { intent: "rename a field", include: ["impact"] },
    param: "coverageReports",
    value: COVERAGE_REPORTS,
    appliesTo: "derive a test plan",
  },
  // causoryn_derive_test_plan: a stored plan (preflightId) carries no coverage.
  {
    tool: "causoryn_derive_test_plan",
    shape: "preflightId path",
    base: { preflightId: "preflight:missing" },
    param: "coverageReports",
    value: COVERAGE_REPORTS,
    appliesTo: "changeSet",
  },
  // causoryn_preflight_change: the impact-only path.
  ...(
    [
      ["maxCandidates", 3],
      ["preflightId", "preflight:abc"],
      ["baseSnapshot", "snapshot:abc"],
      ["coverageReports", COVERAGE_REPORTS],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_preflight_change",
      shape: "impact-only path",
      base: PREFLIGHT_IMPACT,
      param,
      value,
      appliesTo: param === "baseSnapshot" || param === "coverageReports" ? "full" : "test-plan",
    }),
  ),
  // causoryn_preflight_change: the test-plan-only path.
  ...(
    [
      ["edgeKinds", ["CALLS"]],
      ["maxPaths", 3],
      ["maxNodes", 3],
      ["intent", "something"],
      ["baseSnapshot", "snapshot:abc"],
      ["coverageReports", COVERAGE_REPORTS],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_preflight_change",
      shape: "test-plan-only path",
      base: PREFLIGHT_PLAN,
      param,
      value,
      appliesTo: param === "edgeKinds" || param === "maxPaths" || param === "maxNodes" ? "impact" : "full",
    }),
  ),
  // causoryn_contracts: check drops the drift inputs.
  ...(
    [
      ["base", ["a.yaml"]],
      ["target", ["b.yaml"]],
      ["scope", ["key"]],
      ["anchorFiles", ["src/a.ts"]],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_contracts",
      shape: "action check",
      base: CONTRACTS_CHECK,
      param,
      value,
      appliesTo: "drift",
    }),
  ),
  // causoryn_contracts: drift drops the check inputs.
  ...(
    [
      ["contracts", [{ base: "a.yaml", target: "b.yaml" }]],
      ["snapshotId", "snapshot:abc"],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_contracts",
      shape: "action drift",
      base: CONTRACTS_DRIFT,
      param,
      value,
      appliesTo: "check",
    }),
  ),
  // causoryn_status: refresh drops the inspect inputs; inspect drops the refresh mode.
  ...(
    [
      ["jobId", "job:1"],
      ["workspace", "."],
    ] as const
  ).map(
    ([param, value]): RejectRow => ({
      tool: "causoryn_status",
      shape: "action refresh",
      base: STATUS_REFRESH,
      param,
      value,
      appliesTo: "inspect",
    }),
  ),
  {
    tool: "causoryn_status",
    shape: "action inspect",
    base: STATUS_INSPECT,
    param: "mode",
    value: "full",
    appliesTo: "refresh",
  },
];

const ACCEPT_ROWS: readonly AcceptRow[] = [
  { tool: "causoryn_trace", shape: "mode execution", base: TRACE_EXEC, param: "maxDepth", value: 2 },
  { tool: "causoryn_trace", shape: "mode execution", base: TRACE_EXEC, param: "maxPaths", value: 2 },
  { tool: "causoryn_trace", shape: "mode business-flow", base: TRACE_FLOW, param: "boundaries", value: ["CALLS"] },
  { tool: "causoryn_trace", shape: "mode business-flow", base: TRACE_FLOW, param: "maxHops", value: 2 },
  { tool: "causoryn_trace", shape: "mode business-flow", base: TRACE_FLOW, param: "maxFlows", value: 2 },
  { tool: "causoryn_trace", shape: "mode business-flow", base: TRACE_FLOW, param: "maxNodes", value: 5 },
  { tool: "causoryn_map_system", shape: "profile default", base: MAP_DEFAULT, param: "level", value: "L1" },
  { tool: "causoryn_map_system", shape: "profile default", base: MAP_DEFAULT, param: "maxNodes", value: 5 },
  { tool: "causoryn_map_system", shape: "profile default", base: MAP_DEFAULT, param: "filters", value: { pathPrefix: "src" } },
  { tool: "causoryn_map_system", shape: "profile onboarding", base: MAP_ONBOARDING, param: "audience", value: "beginner" },
  { tool: "causoryn_map_system", shape: "profile onboarding", base: MAP_ONBOARDING, param: "limits", value: { entryPointLimit: 3 } },
  { tool: "causoryn_preflight_change", shape: "full manifest path", base: PREFLIGHT_FULL, param: "maxDepth", value: 2 },
  { tool: "causoryn_preflight_change", shape: "full manifest path", base: PREFLIGHT_FULL, param: "maxPaths", value: 2 },
  { tool: "causoryn_preflight_change", shape: "full manifest path", base: PREFLIGHT_FULL, param: "maxNodes", value: 2 },
  { tool: "causoryn_preflight_change", shape: "full manifest path", base: PREFLIGHT_FULL, param: "baseSnapshot", value: "snapshot:abc" },
  { tool: "causoryn_preflight_change", shape: "full manifest path", base: PREFLIGHT_FULL, param: "coverageReports", value: COVERAGE_REPORTS },
  {
    tool: "causoryn_derive_test_plan",
    shape: "changeSet path",
    base: { changeSet: { changedSymbols: ["OrdersService.create"] } },
    param: "coverageReports",
    value: COVERAGE_REPORTS,
  },
  { tool: "causoryn_preflight_change", shape: "impact-only path", base: PREFLIGHT_IMPACT, param: "edgeKinds", value: ["CALLS"] },
  { tool: "causoryn_preflight_change", shape: "impact-only path", base: PREFLIGHT_IMPACT, param: "maxPaths", value: 2 },
  { tool: "causoryn_preflight_change", shape: "test-plan-only path", base: PREFLIGHT_PLAN, param: "maxCandidates", value: 3 },
  { tool: "causoryn_preflight_change", shape: "test-plan-only path", base: PREFLIGHT_PLAN, param: "maxDepth", value: 2 },
  { tool: "causoryn_contracts", shape: "action check", base: CONTRACTS_CHECK, param: "snapshotId", value: "snapshot:abc" },
  { tool: "causoryn_contracts", shape: "action drift", base: CONTRACTS_DRIFT, param: "scope", value: ["key"] },
  { tool: "causoryn_contracts", shape: "action drift", base: CONTRACTS_DRIFT, param: "anchorFiles", value: ["src/a.ts"] },
  { tool: "causoryn_status", shape: "action inspect", base: STATUS_INSPECT, param: "jobId", value: "job:1" },
  { tool: "causoryn_status", shape: "action inspect", base: STATUS_INSPECT, param: "workspace", value: "." },
  { tool: "causoryn_status", shape: "action refresh", base: STATUS_REFRESH, param: "mode", value: "incremental" },
];

function envelopeOf(result: CallToolResult): {
  readonly status: string;
  readonly error: { readonly code: string; readonly message: string } | null;
} {
  return result.structuredContent as {
    status: string;
    error: { code: string; message: string } | null;
  };
}

describe("A7 cross-mode parameters", { timeout: 60_000 }, () => {
  let context: CausorynContext;
  let client: Client;
  let closeAll: () => Promise<void>;

  beforeAll(async () => {
    context = createCausorynContext({
      workspaceId: "default",
      allowRoots: [FIXTURE_ROOT],
      results: { maxNodes: 250, maxSymbols: 100 },
      autoIndex: true,
    });
    const server = createCausorynMcpServer(context, {
      toolProfile: "full",
      outputSchemaProfile: "full",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "vitest-client", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeAll = async () => {
      await client.close();
      await server.close();
    };
  }, 60_000);

  afterAll(async () => {
    await closeAll();
  });

  async function call(tool: string, args: Record<string, unknown>): Promise<ReturnType<typeof envelopeOf>> {
    const result = (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    return envelopeOf(result);
  }

  it.each(REJECT_ROWS)(
    "rejects $param on $tool ($shape) and names where it applies",
    async (row) => {
      const envelope = await call(row.tool, { ...row.base, [row.param]: row.value });
      expect(envelope.status).toBe("error");
      expect(envelope.error?.code).toBe("INVALID_ARGUMENT");
      const message = envelope.error?.message ?? "";
      expect(message).toContain(`parameter "${row.param}"`);
      expect(message).toContain(GUARD_MARKER);
      expect(message).toContain(row.tool);
      expect(message).toContain(row.appliesTo);
    },
  );

  it.each(ACCEPT_ROWS)(
    "still accepts $param on $tool ($shape)",
    async (row) => {
      const envelope = await call(row.tool, { ...row.base, [row.param]: row.value });
      expect(envelope.error?.message ?? "").not.toContain(GUARD_MARKER);
    },
  );
});
