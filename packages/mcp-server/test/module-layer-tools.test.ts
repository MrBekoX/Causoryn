import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EnvelopeSchema, createCausorynContext, createCausorynMcpServer } from "../src/index.js";

/**
 * MCP surface of the Package/Module layer (gap G2): `causoryn_map_system` L0/L1 show packages and
 * modules, `causoryn_check_architecture` evaluates `scope: modules` rules on the module
 * dependency graph and says so when a scope is empty, and `causoryn_generate_onboarding`
 * ranks modules. The workspace is real: the tool reads the snapshot the indexer published.
 */
interface ClientPair {
  readonly client: Client;
  readonly close: () => Promise<void>;
}

async function connect(root: string, workspaceId: string): Promise<ClientPair> {
  const context = createCausorynContext({
    workspaceId,
    allowRoots: [root],
    results: { maxNodes: 250, maxSymbols: 100 },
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

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  expect(result.isError).toBeFalsy();
  const parsed = EnvelopeSchema.safeParse(result.structuredContent);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  return (parsed as { success: true; data: Record<string, unknown> }).data;
}

interface MapNode {
  readonly id: string;
  readonly kind: string;
  readonly qualifiedName: string;
  readonly language?: string;
  readonly relativePath?: string;
}
interface MapEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly resolution: string;
}
const mapOf = (envelope: Record<string, unknown>): { nodes: MapNode[]; edges: MapEdge[] } => {
  const data = envelope["data"] as { nodes: MapNode[]; edges: MapEdge[] };
  return { nodes: data.nodes, edges: data.edges };
};

let root: string;
const write = (relativePath: string, body: string): void => {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body, "utf8");
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "causoryn-module-tools-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeLayeredWorkspace(): void {
  write("package.json", '{"name":"demo-root"}\n');
  write("top.ts", "export const top = 1;\n");
  write("src/a/x.ts", 'import { y } from "../b/y";\nexport function x(): number {\n  return y() + 1;\n}\n');
  write("src/b/y.ts", "export function y(): number {\n  return 1;\n}\n");
  write("tools/pkg/package.json", '{"name":"tool"}\n');
  write("tools/pkg/lib/t.ts", "export const t = 1;\n");
}

describe("causoryn_map_system shows packages and modules", () => {
  it("L0 lists the workspace and its packages, joined by CONTAINS", async () => {
    writeLayeredWorkspace();
    const pair = await connect(root, "modules");
    try {
      const { nodes, edges } = mapOf(await call(pair.client, "causoryn_map_system", { level: "L0" }));
      expect(nodes.map((n) => `${n.kind}:${n.qualifiedName}`).sort()).toEqual([
        "Package:.",
        "Package:tools/pkg",
        "Workspace:modules",
      ]);
      const packages = nodes.filter((n) => n.kind === "Package");
      for (const pkg of packages) {
        expect(pkg.language).toBeUndefined();
        expect(pkg.relativePath).toBe(pkg.qualifiedName);
      }
      expect(edges.map((e) => e.kind)).toEqual(["CONTAINS", "CONTAINS"]);
      const workspace = nodes.find((n) => n.kind === "Workspace");
      expect(edges.every((e) => e.from === workspace?.id && e.resolution === "verified")).toBe(true);
    } finally {
      await pair.close();
    }
  });

  it("L1 with kinds [Module] lists the modules and their derived DEPENDS_ON edge", async () => {
    writeLayeredWorkspace();
    const pair = await connect(root, "modules");
    try {
      const { nodes, edges } = mapOf(
        await call(pair.client, "causoryn_map_system", { level: "L1", filters: { kinds: ["Module"] } }),
      );
      expect(nodes.map((n) => n.qualifiedName)).toEqual([".", "src/a", "src/b", "tools/pkg/lib"]);
      expect(nodes.every((n) => n.language === undefined && n.relativePath === n.qualifiedName)).toBe(true);
      const byId = new Map(nodes.map((n) => [n.id, n.qualifiedName]));
      expect(edges.map((e) => `${e.kind} ${byId.get(e.from)} -> ${byId.get(e.to)} ${e.resolution}`)).toEqual([
        "DEPENDS_ON src/a -> src/b verified",
      ]);
    } finally {
      await pair.close();
    }
  });

  it("L1 without a kind filter carries the whole hierarchy: Package -> Module -> File", async () => {
    writeLayeredWorkspace();
    const pair = await connect(root, "modules");
    try {
      const { nodes, edges } = mapOf(await call(pair.client, "causoryn_map_system", { level: "L1" }));
      const kinds = new Set(nodes.map((n) => n.kind));
      expect(kinds).toEqual(new Set(["Package", "Module", "File"]));
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const containment = edges
        .filter((e) => e.kind === "CONTAINS")
        .map((e) => `${byId.get(e.from)?.kind}->${byId.get(e.to)?.kind}`);
      expect(new Set(containment)).toEqual(new Set(["Package->Module", "Module->File"]));
    } finally {
      await pair.close();
    }
  });

  it("lists packages first, then modules, then the rest, each in name order", async () => {
    writeLayeredWorkspace();
    const pair = await connect(root, "modules");
    try {
      const { nodes } = mapOf(await call(pair.client, "causoryn_map_system", { level: "L1" }));
      const kinds = nodes.map((n) => n.kind);
      expect(kinds.slice(0, 2)).toEqual(["Package", "Package"]);
      expect(kinds.slice(2, 6)).toEqual(["Module", "Module", "Module", "Module"]);
      expect(kinds.slice(6).every((kind) => kind === "File")).toBe(true);
      expect(nodes.slice(0, 2).map((n) => n.qualifiedName)).toEqual([".", "tools/pkg"]);
      expect(nodes.slice(2, 6).map((n) => n.qualifiedName)).toEqual([".", "src/a", "src/b", "tools/pkg/lib"]);
      const files = nodes.slice(6).map((n) => n.qualifiedName);
      expect(files).toEqual([...files].sort());
      // The system level keeps the same rank: packages ahead of the workspace node.
      const l0 = mapOf(await call(pair.client, "causoryn_map_system", { level: "L0" })).nodes;
      expect(l0.map((n) => n.kind)).toEqual(["Package", "Package", "Workspace"]);
    } finally {
      await pair.close();
    }
  });

  it("pages through packages and modules first when maxNodes is smaller than the module count", async () => {
    writeLayeredWorkspace();
    const pair = await connect(root, "modules");
    try {
      const everything = mapOf(await call(pair.client, "causoryn_map_system", { level: "L1" })).nodes;
      const pages: MapNode[][] = [];
      let cursor: string | undefined;
      do {
        const envelope = await call(pair.client, "causoryn_map_system", {
          level: "L1",
          maxNodes: 3,
          ...(cursor === undefined ? {} : { cursor }),
        });
        const data = envelope["data"] as { nodes: MapNode[]; truncated: boolean };
        pages.push(data.nodes);
        cursor = (envelope["nextCursor"] as string | null) ?? undefined;
        expect(data.truncated).toBe(cursor !== undefined);
      } while (cursor !== undefined);
      // maxNodes (3) is below the module count (4): the first page is all packages plus the first
      // module, the second the remaining modules, and no file shows up before every module did.
      expect(pages[0]?.map((n) => n.kind)).toEqual(["Package", "Package", "Module"]);
      expect(pages[1]?.map((n) => n.kind)).toEqual(["Module", "Module", "Module"]);
      expect(pages.slice(2).flat().every((n) => n.kind === "File")).toBe(true);
      // Paging neither loses nor repeats a node, and keeps the unpaged order.
      expect(pages.flat().map((n) => n.id)).toEqual(everything.map((n) => n.id));
    } finally {
      await pair.close();
    }
  });

  it("pathPrefix selects modules by directory", async () => {
    writeLayeredWorkspace();
    const pair = await connect(root, "modules");
    try {
      const { nodes } = mapOf(
        await call(pair.client, "causoryn_map_system", {
          level: "L1",
          filters: { kinds: ["Module"], pathPrefix: "src/" },
        }),
      );
      expect(nodes.map((n) => n.qualifiedName)).toEqual(["src/a", "src/b"]);
    } finally {
      await pair.close();
    }
  });
});

const MODULE_CYCLE_POLICY = [
  "version: 1",
  "rules:",
  "  - id: no-module-cycles",
  "    type: no-cycles",
  "    scope: modules",
  "    edgeKinds: [IMPORTS]",
  "    severity: error",
  "",
].join("\n");

describe("causoryn_check_architecture on the module layer", () => {
  it("finds a real cycle between two modules through scope: modules", async () => {
    write(".causoryn/architecture.rules.yaml", MODULE_CYCLE_POLICY);
    write("src/a/x.ts", 'import { y } from "../b/y";\nexport const x = (): number => y();\n');
    write("src/b/y.ts", 'import { x } from "../a/x";\nexport const y = (): number => 1 + (x === undefined ? 0 : 1);\n');
    const pair = await connect(root, "cyclic");
    try {
      const envelope = await call(pair.client, "causoryn_check_architecture", {});
      const data = envelope["data"] as { findings: Array<Record<string, unknown>>; summary: Record<string, unknown> };
      expect(data.findings).toHaveLength(1);
      expect(data.findings[0]).toMatchObject({
        ruleId: "no-module-cycles",
        ruleType: "no-cycles",
        severity: "error",
        cycle: ["src/a", "src/b"],
        suppressed: false,
      });
      expect((data.findings[0]?.["evidenceIds"] as string[]).length).toBeGreaterThan(0);
      const warnings = envelope["warnings"] as string[];
      expect(warnings.some((w) => w.toLowerCase().includes("not evaluated"))).toBe(false);
    } finally {
      await pair.close();
    }
  });

  it("reports a clean module graph as clean when the scope holds modules", async () => {
    write(".causoryn/architecture.rules.yaml", MODULE_CYCLE_POLICY);
    write("src/a/x.ts", 'import { y } from "../b/y";\nexport const x = (): number => y();\n');
    write("src/b/y.ts", "export const y = (): number => 1;\n");
    const pair = await connect(root, "acyclic");
    try {
      const envelope = await call(pair.client, "causoryn_check_architecture", {});
      const data = envelope["data"] as { findings: unknown[] };
      expect(data.findings).toEqual([]);
      const warnings = envelope["warnings"] as string[];
      expect(warnings.some((w) => w.includes("no rule violations found"))).toBe(true);
      expect(warnings.some((w) => w.toLowerCase().includes("not evaluated"))).toBe(false);
    } finally {
      await pair.close();
    }
  });

  it("warns that a modules rule was not evaluated when the scope is empty, instead of a clean pass", async () => {
    write(".causoryn/architecture.rules.yaml", MODULE_CYCLE_POLICY);
    const pair = await connect(root, "no-modules");
    try {
      const envelope = await call(pair.client, "causoryn_check_architecture", {});
      const data = envelope["data"] as { findings: unknown[]; evaluatedRules: number };
      expect(data.findings).toEqual([]);
      expect(data.evaluatedRules).toBe(1);
      const warnings = envelope["warnings"] as string[];
      const empty = warnings.filter((w) => w.toLowerCase().includes("not evaluated"));
      expect(empty).toHaveLength(1);
      expect(empty[0]).toContain("no-module-cycles");
      expect(empty[0]).toContain("modules");
      expect(warnings.some((w) => w.includes("no rule violations found"))).toBe(false);
    } finally {
      await pair.close();
    }
  });
});

describe("causoryn_generate_onboarding ranks modules", () => {
  it("returns a non-empty topModules list made of Module nodes", async () => {
    writeLayeredWorkspace();
    const pair = await connect(root, "modules");
    try {
      const envelope = await call(pair.client, "causoryn_generate_onboarding", { audience: "beginner" });
      const data = envelope["data"] as {
        topModules: Array<{ qualifiedName: string; degree: number; inDegree: number; outDegree: number }>;
      };
      expect(data.topModules.length).toBeGreaterThan(0);
      expect(data.topModules.map((m) => m.qualifiedName).slice(0, 2)).toEqual(["src/a", "src/b"]);
      expect(data.topModules[0]).toMatchObject({ degree: 1, inDegree: 0, outDegree: 1 });
      expect(data.topModules[1]).toMatchObject({ degree: 1, inDegree: 1, outDegree: 0 });
      for (const entry of data.topModules) {
        expect([".", "src/a", "src/b", "tools/pkg/lib"]).toContain(entry.qualifiedName);
      }
    } finally {
      await pair.close();
    }
  });
});
