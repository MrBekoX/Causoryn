import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EnvelopeSchema, createCausorynContext, createCausorynMcpServer } from "../src/index.js";

/**
 * The derived Package/Module layer is visible where it is the point (map_system, guard rules,
 * wiki module pages, direct lookups by id) and nowhere else. The tools below are not about the
 * layer, so what they return for a real indexed workspace must hold no Package or Module.
 */
async function connect(
  root: string,
  outDir?: string,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const context = createCausorynContext({
    workspaceId: "visibility",
    allowRoots: [root],
    results: { maxNodes: 250, maxSymbols: 100 },
    autoIndex: true,
    ...(outDir === undefined ? {} : { output: { allowedOutputDirs: [outDir] } }),
  });
  const server = createCausorynMcpServer(context, { toolProfile: "full", outputSchemaProfile: "full" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const parsed = EnvelopeSchema.safeParse(result.structuredContent);
  expect(parsed.success, JSON.stringify(result.content).slice(0, 400)).toBe(true);
  return (parsed as { success: true; data: Record<string, unknown> }).data;
}

let root: string;
let outDir: string;
const write = (relativePath: string, body: string): void => {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body, "utf8");
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "causoryn-visibility-"));
  outDir = mkdtempSync(path.join(os.tmpdir(), "causoryn-visibility-out-"));
  write("package.json", '{"name":"demo-root"}\n');
  write("src/orders/x.ts", 'import { y } from "../billing/y";\nexport function x(): number {\n  return y() + 1;\n}\n');
  write("src/billing/y.ts", "export function y(): number {\n  return 1;\n}\n");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
});

const LAYER_KIND = /"kind":"(Module|Package)"/;

describe("tools that are not about the layer", () => {
  it("get_symbol_context of a file shows no Module or Package neighbour", async () => {
    const pair = await connect(root);
    try {
      const envelope = await call(pair.client, "causoryn_get_symbol_context", {
        symbolId: "src/orders/x.ts",
        depth: 3,
      });
      const data = envelope["data"] as { nodes: { kind: string }[]; edges: { kind: string }[] };
      expect(data.nodes.some((n) => n.kind === "Module" || n.kind === "Package")).toBe(false);
      expect(JSON.stringify(envelope)).not.toMatch(LAYER_KIND);
      expect(data.nodes.length).toBeGreaterThan(0);
    } finally {
      await pair.close();
    }
  });

  it("get_symbol_context of a module (a direct lookup by id) still shows the layer", async () => {
    const pair = await connect(root);
    try {
      const map = (await call(pair.client, "causoryn_map_system", { level: "L1", filters: { kinds: ["Module"] } }))["data"] as {
        nodes: { id: string; kind: string; qualifiedName: string }[];
      };
      const moduleNode = map.nodes.find((n) => n.qualifiedName === "src/orders");
      expect(moduleNode).toBeDefined();
      const envelope = await call(pair.client, "causoryn_get_symbol_context", {
        symbolId: moduleNode?.id,
        depth: 1,
      });
      const data = envelope["data"] as { edges: { kind: string }[] };
      expect(data.edges.some((e) => e.kind === "CONTAINS")).toBe(true);
    } finally {
      await pair.close();
    }
  });

  it("get_agent_context for a task that names a directory returns no Module or Package", async () => {
    const pair = await connect(root);
    try {
      const envelope = await call(pair.client, "causoryn_get_agent_context", {
        task: "change src/orders and src/billing",
        tokenBudget: 4000,
      });
      expect(JSON.stringify(envelope)).not.toMatch(LAYER_KIND);
    } finally {
      await pair.close();
    }
  });

  it("export_documentation (architecture, json) lists no layer node and no unknown language", async () => {
    const pair = await connect(root, outDir);
    try {
      const envelope = await call(pair.client, "causoryn_export_documentation", { format: "json", outputDir: outDir });
      const written = readFileSync((envelope["data"] as { path: string }).path, "utf8");
      expect(written).not.toMatch(LAYER_KIND);
      expect(written).not.toContain('"unknown"');
      expect(written).toContain("src/orders");
    } finally {
      await pair.close();
    }
  });

  it("get_evidence of a derived DEPENDS_ON edge does not count its derivation record as missing", async () => {
    const pair = await connect(root);
    try {
      const map = (await call(pair.client, "causoryn_map_system", { level: "L1", filters: { kinds: ["Module"] } }))["data"] as {
        edges: { id: string; kind: string }[];
      };
      const edge = map.edges.find((e) => e.kind === "DEPENDS_ON");
      expect(edge).toBeDefined();
      const evidence = (await call(pair.client, "causoryn_get_evidence", { id: edge?.id }))["data"] as {
        chain: { partialCount: number; recordCount: number };
      };
      expect(evidence.chain.recordCount).toBeGreaterThan(1);
      expect(evidence.chain.partialCount).toBe(0);
    } finally {
      await pair.close();
    }
  });
});
