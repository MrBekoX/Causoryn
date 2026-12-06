import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EnvelopeSchema, createCausorynContext, createCausorynMcpServer } from "../src/index.js";

/**
 * The derived Package/Module layer must not leak into name-based lookup: a directory called
 * `auth/` next to a `class auth` must not make `auth` ambiguous, and a directory-name query must
 * not return Module/Package hits. Layer nodes stay reachable by node id and through the structure
 * tools (`causoryn_map_system`).
 */
interface ClientPair {
  readonly client: Client;
  readonly close: () => Promise<void>;
}

async function connect(root: string, workspaceId: string, maxNodes = 250): Promise<ClientPair> {
  const context = createCausorynContext({
    workspaceId,
    allowRoots: [root],
    results: { maxNodes, maxSymbols: 100 },
    autoIndex: true,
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

async function callRaw(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await callRaw(client, name, args);
  expect(result.isError, JSON.stringify(result.structuredContent ?? result.content)).toBeFalsy();
  const parsed = EnvelopeSchema.safeParse(result.structuredContent);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  const envelope = (parsed as { success: true; data: Record<string, unknown> }).data;
  expect(envelope["status"], JSON.stringify(envelope["error"] ?? envelope["data"])).not.toBe("error");
  return envelope;
}

interface Hit {
  readonly symbolId: string;
  readonly kind: string;
  readonly qualifiedName: string;
}

let root: string;
const write = (relativePath: string, body: string): void => {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body, "utf8");
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "causoryn-module-resolution-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** `auth/` and `service/` are directories (so Modules) and also symbol names. */
function writeCollidingWorkspace(): void {
  write("package.json", '{"name":"demo"}\n');
  write("auth/session.ts", "export const session = 1;\n");
  write("service/helper.ts", "export const helper = 2;\n");
  write("src/core.ts", "export class auth {\n  login(): number {\n    return 1;\n  }\n}\nexport function service(): number {\n  return new auth().login();\n}\n");
}

const hitsOf = (envelope: Record<string, unknown>): Hit[] => (envelope["data"] as { hits: Hit[] }).hits;

describe("name-based lookup ignores the derived Package/Module layer", () => {
  it("causoryn_find_symbols: a symbol sharing a directory name resolves without ambiguity", async () => {
    writeCollidingWorkspace();
    const pair = await connect(root, "resolution");
    try {
      for (const [query, kind] of [
        ["auth", "Class"],
        ["service", "Function"],
      ] as const) {
        const hits = hitsOf(await call(pair.client, "causoryn_find_symbols", { query }));
        const exact = hits.filter((hit) => hit.qualifiedName === query);
        expect(exact.map((hit) => hit.kind)).toEqual([kind]);
        expect(hits.some((hit) => hit.kind === "Module" || hit.kind === "Package")).toBe(false);
      }
    } finally {
      await pair.close();
    }
  });

  it("causoryn_find_symbols: a directory-name query returns no Module or Package hit", async () => {
    writeCollidingWorkspace();
    const pair = await connect(root, "resolution");
    try {
      // `helper` exists only as a file name and a directory-bound symbol; `tools` only as nothing.
      for (const query of ["auth", "service", "demo", "."]) {
        const hits = hitsOf(await call(pair.client, "causoryn_find_symbols", { query }));
        expect(hits.filter((hit) => hit.kind === "Module" || hit.kind === "Package")).toEqual([]);
      }
      // Asking for the kind explicitly is a direct lookup of the layer, so it shows (rule: explicit
      // `kind` lookups keep the layer visible); a name query without a kind never does.
      const explicit = hitsOf(await call(pair.client, "causoryn_find_symbols", { query: "auth", kind: "Module" }));
      expect(explicit.map((hit) => [hit.kind, hit.qualifiedName])).toEqual([["Module", "auth"]]);
      const packages = hitsOf(await call(pair.client, "causoryn_find_symbols", { query: ".", kind: "Package" }));
      expect(packages.map((hit) => [hit.kind, hit.qualifiedName])).toEqual([["Package", "."]]);
      // The explicit kind does not widen the lookup: the class of the same name stays out of it.
      expect(explicit.some((hit) => hit.kind === "Class")).toBe(false);
    } finally {
      await pair.close();
    }
  });

  it("causoryn_get_symbol_context: the name resolves to the symbol, not the directory", async () => {
    writeCollidingWorkspace();
    const pair = await connect(root, "resolution");
    try {
      for (const [name, kind] of [
        ["auth", "Class"],
        ["service", "Function"],
      ] as const) {
        const data = (await call(pair.client, "causoryn_get_symbol_context", { symbolId: name }))["data"] as {
          symbol: { kind: string; qualifiedName: string };
        };
        expect(data.symbol.kind).toBe(kind);
        expect(data.symbol.qualifiedName).toBe(name);
      }
    } finally {
      await pair.close();
    }
  });

  it("causoryn_preflight_change: targetSymbols resolve to the symbol, not the directory", async () => {
    writeCollidingWorkspace();
    const pair = await connect(root, "resolution");
    try {
      const data = (
        await call(pair.client, "causoryn_preflight_change", {
          intent: "rename the session class",
          targetSymbols: ["auth", "service"],
        })
      )["data"] as { identifiedTargets: Array<{ kind: string; qualifiedName: string }> };
      expect(data.identifiedTargets.map((target) => `${target.kind}:${target.qualifiedName}`).sort()).toEqual([
        "Class:auth",
        "Function:service",
      ]);
    } finally {
      await pair.close();
    }
  });

  it("layer nodes stay reachable by node id and through causoryn_map_system", async () => {
    writeCollidingWorkspace();
    const pair = await connect(root, "resolution");
    try {
      const map = (await call(pair.client, "causoryn_map_system", { level: "L1", filters: { kinds: ["Module"] } }))[
        "data"
      ] as { nodes: Array<{ id: string; kind: string; qualifiedName: string }> };
      const authModule = map.nodes.find((node) => node.qualifiedName === "auth");
      expect(authModule?.kind).toBe("Module");
      const context = (
        await call(pair.client, "causoryn_get_symbol_context", { symbolId: authModule?.id ?? "" })
      )["data"] as { symbol: { kind: string; qualifiedName: string } };
      expect(context.symbol).toMatchObject({ kind: "Module", qualifiedName: "auth" });
    } finally {
      await pair.close();
    }
  });
});
