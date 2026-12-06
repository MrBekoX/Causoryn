import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

import { nodeId } from "@causoryn/domain";

import { createCausorynContext, createCausorynMcpServer } from "../src/index.js";
import { hasContractIndex } from "../src/tools/preflight/contract-index.js";
import { PreflightChangeDataSchema } from "../src/tools/preflight/index.js";
import { REPO_ROOT, call, dataOf, useWikiHarness } from "./wiki-surface-harness.js";

/**
 * `causoryn_preflight_change` lists the contract links of its targets over a real index
 * of the contract fixture (a copy of examples/fixture-contract-drift plus a consumer service).
 * No record ever carries a compatibility verdict: there is no after-spec at preflight time.
 * Evidence: TS v2.1 §10.3 (contractChecks), §11, §16A.1.
 */

const harness = useWikiHarness("causoryn-preflight-links-");

const CONTRACT_FIXTURE = path.join(REPO_ROOT, "examples", "fixture-contract-drift");

const CONSUMER_SERVICE = [
  "export interface Bus {",
  "  subscribe(topic: string, handler: () => void): void;",
  "}",
  "",
  "export function consumeOrderCreated(bus: Bus): void {",
  '  bus.subscribe("order-created-v1", () => undefined);',
  "}",
  "",
].join("\n");

function contractWorkspace(): string {
  const root = path.join(harness.tempRoot, "workspace");
  cpSync(CONTRACT_FIXTURE, root, { recursive: true });
  writeFileSync(path.join(root, "src", "services", "invoice-consumer.ts"), CONSUMER_SERVICE, "utf8");
  return realpathSync.native(root);
}

type Check = {
  contractId: string;
  status: string;
  classification: string;
  summary?: string;
  relation?: string;
  contractName?: string;
  resolution?: string;
  counterparts?: Array<{
    qualifiedName: string;
    relation: string;
    resolution: string;
    kind: string;
    relativePath?: string;
  }>;
  counterpartsOmitted?: number;
};

function checksOf(data: Record<string, unknown>): Check[] {
  return data.contractChecks as Check[];
}

function find(checks: readonly Check[], contractName: string, relation: string): Check | undefined {
  return checks.find((check) => check.contractName === contractName && check.relation === relation);
}

describe("causoryn_preflight_change contractChecks over the indexed contract fixture", { timeout: 120_000 }, () => {
  it("a producer target lists what it produces, the consumers on the other side, all unknown", async () => {
    const pair = await harness.connect({ root: contractWorkspace(), toolProfile: "full" });
    const data = dataOf(
      await call(pair, "causoryn_preflight_change", {
        intent: "change the orders api",
        targetSymbols: ["registerOrdersApi"],
      }),
    );
    // The documented output schema accepts the new fields (strict objects).
    expect(() => PreflightChangeDataSchema.parse(data)).not.toThrow();
    const checks = checksOf(data);
    expect(checks.length).toBeGreaterThanOrEqual(3);
    for (const check of checks) {
      expect(check.classification).toBe("unknown");
      expect(check.status).toBe("unknown");
    }
    const createOrder = find(checks, "createOrder", "produces");
    expect(createOrder, JSON.stringify(checks.map((c) => `${c.relation}:${c.contractName}`))).toBeDefined();
    expect(createOrder?.resolution).toBe("verified");
    const event = find(checks, "order-created-v1#publish", "produces");
    expect(event).toBeDefined();
    expect(event?.counterparts?.map((counterpart) => counterpart.qualifiedName)).toEqual([
      "consumeOrderCreated",
    ]);
    expect(event?.counterparts?.[0]).toMatchObject({
      relation: "consumes",
      kind: "Function",
      relativePath: "src/services/invoice-consumer.ts",
    });
    const limitations = data.limitations as string[];
    expect(limitations.some((note) => note.startsWith("contractChecks lists"))).toBe(true);
    expect(limitations.join("\n")).not.toContain("no contract index");
    expect(limitations.join("\n")).not.toContain("no contract version pair");
  });

  it("a consumer target lists what it consumes with the producers on the other side", async () => {
    const pair = await harness.connect({ root: contractWorkspace(), toolProfile: "full" });
    const data = dataOf(
      await call(pair, "causoryn_preflight_change", {
        intent: "change the order-created consumer",
        targetSymbols: ["consumeOrderCreated"],
      }),
    );
    const consumed = find(checksOf(data), "order-created-v1#publish", "consumes");
    expect(consumed).toBeDefined();
    expect(consumed?.counterparts?.map((counterpart) => counterpart.qualifiedName)).toEqual([
      "registerOrdersApi",
    ]);
    expect(consumed?.counterparts?.[0]?.relation).toBe("produces");
  });

  it("a spec file as targetFiles defines the contracts in it", async () => {
    const pair = await harness.connect({ root: contractWorkspace(), toolProfile: "full" });
    const envelope = await call(pair, "causoryn_preflight_change", {
      intent: "change the events spec",
      targetFiles: ["asyncapi.yaml"],
    });
    const data = dataOf(envelope);
    const checks = checksOf(data);
    expect(checks.map((check) => check.relation)).toEqual(checks.map(() => "defines"));
    const created = find(checks, "order-created-v1#publish", "defines");
    expect(created).toBeDefined();
    expect(created?.resolution).toBeUndefined();
    expect(created?.counterparts?.map((counterpart) => `${counterpart.relation}:${counterpart.qualifiedName}`)).toEqual(
      ["consumes:consumeOrderCreated", "produces:registerOrdersApi"],
    );
    expect(data.identifiedTargets).toEqual([]);
    expect((data.limitations as string[]).join("\n")).not.toContain("has no matching File node");
  });

  it("is deterministic, includeContracts=false is empty, and testPlanId is untouched", async () => {
    const pair = await harness.connect({ root: contractWorkspace(), toolProfile: "full" });
    const args = { intent: "change the orders api", targetSymbols: ["registerOrdersApi"] };
    const first = dataOf(await call(pair, "causoryn_preflight_change", args));
    const second = dataOf(await call(pair, "causoryn_preflight_change", args));
    expect(second.preflightId).toBe(first.preflightId);
    expect(JSON.stringify(second.contractChecks)).toBe(JSON.stringify(first.contractChecks));

    const off = dataOf(await call(pair, "causoryn_preflight_change", { ...args, includeContracts: false }));
    expect(off.contractChecks).toEqual([]);
    expect((off.limitations as string[]).some((note) => note.includes("includeContracts=false"))).toBe(true);
    // The test plan reference is the same with and without contract links.
    expect(off.testPlanId).toBe(first.testPlanId);
    expect(off.preflightId).not.toBe(first.preflightId);
  });

  it("a target without any contract link keeps contractChecks empty", async () => {
    const pair = await harness.connect({ root: contractWorkspace(), toolProfile: "full" });
    const data = dataOf(
      await call(pair, "causoryn_preflight_change", {
        intent: "touch the invoice handler",
        targetSymbols: ["onInvoiceCreated"],
      }),
    );
    expect(data.contractChecks).toEqual([]);
  });

  it("the manifest is stored and resolves through verify_change preflightId", async () => {
    const pair = await harness.connect({ root: contractWorkspace(), toolProfile: "full" });
    const preflight = dataOf(
      await call(pair, "causoryn_preflight_change", {
        intent: "change the orders api",
        targetSymbols: ["registerOrdersApi"],
      }),
    );
    expect(checksOf(preflight).length).toBeGreaterThan(0);
    const verify = (await call(pair, "causoryn_verify_change", {
      preflightId: preflight.preflightId,
      checks: ["architecture"],
    })) as CallToolResult;
    const verified = dataOf(verify);
    expect(verified.preflightId).toBe(preflight.preflightId);
  });
});

describe("a base snapshot without a contract index", () => {
  it("hasContractIndex reads the derive= segment of the analyzer fingerprint", () => {
    expect(hasContractIndex("fp4|ts-adapter@0.1.0|derive=contracts2+modules1")).toBe(true);
    expect(hasContractIndex("fp4|derive=contracts1+modules1")).toBe(true);
    expect(hasContractIndex("fp4|ts-adapter@0.1.0|derive=modules1")).toBe(false);
    expect(hasContractIndex("fp-faz-d-manual")).toBe(false);
    expect(hasContractIndex("")).toBe(false);
    // A token only counts inside the derive segment.
    expect(hasContractIndex("fp4|contracts2|derive=modules1")).toBe(false);
  });

  it("hasContractIndex accepts only the numbered contracts<N> token of the last derive= segment", () => {
    for (const fingerprint of [
      "fp4|derive=contractsX+modules1",
      "fp4|derive=contractsx1+modules1",
      "fp4|derive=xcontracts1+modules1",
      "fp4|derive=contracts+modules1",
      "fp4|derive=contracts1x+modules1",
      "fp4|derive=",
      "fp4|derive=contracts1|derive=modules1",
    ]) {
      expect(hasContractIndex(fingerprint), fingerprint).toBe(false);
    }
    expect(hasContractIndex("fp4|derive=modules1|derive=contracts12+modules1")).toBe(true);
  });

  it("reports that contractChecks cannot list links, instead of looking like 'no link'", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-preflight-legacy-")));
    const context = createCausorynContext(
      { workspaceId: "default", allowRoots: [root], results: { maxNodes: 250, maxSymbols: 100 }, autoIndex: false },
      { clock: () => "2026-12-06T12:00:00.000Z" },
    );
    const repo = context.repository;
    repo.registerWorkspace({ id: "default", rootPath: root, createdAt: "2026-12-06T12:00:00.000Z" });
    const build = repo.beginBuild({
      workspaceId: "default",
      revision: { id: "rev-legacy", sequence: 1 },
      configHash: "cfg-legacy",
      analyzerFingerprint: "fp-legacy|ts-adapter@0.1.0",
      createdAt: "2026-12-06T12:00:00.000Z",
    });
    repo.addNode(build.buildId, {
      id: nodeId({ workspaceId: "default", kind: "Function", qualifiedName: "legacyFn", relativePath: "src/a.ts" }),
      kind: "Function",
      qualifiedName: "legacyFn",
      location: { relativePath: "src/a.ts", startLine: 1, endLine: 3, sourceHash: "sha256:a" },
      attributes: {},
    });
    repo.publish(build.buildId, "ready", "2026-12-06T12:00:00.000Z");
    const server = createCausorynMcpServer(context, { toolProfile: "full", outputSchemaProfile: "full" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "vitest-preflight-legacy", version: "0.0.0" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = (await client.callTool({
        name: "causoryn_preflight_change",
        arguments: { intent: "change legacy", targetSymbols: ["legacyFn"] },
      })) as CallToolResult;
      const data = dataOf(result);
      expect(data.contractChecks).toEqual([]);
      expect((data.limitations as string[]).some((note) => note.includes("base snapshot has no contract index"))).toBe(
        true,
      );
      const off = dataOf(
        (await client.callTool({
          name: "causoryn_preflight_change",
          arguments: { intent: "change legacy", targetSymbols: ["legacyFn"], includeContracts: false },
        })) as CallToolResult,
      );
      expect((off.limitations as string[]).join("\n")).not.toContain("no contract index");
    } finally {
      await client.close();
      await server.close();
      context.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
