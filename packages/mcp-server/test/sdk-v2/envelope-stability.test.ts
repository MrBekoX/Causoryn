import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createCausorynContext, type CausorynContext } from "../../src/index.js";
import {
  createCausorynServerFactory,
  createServerRuntime,
  type CausorynServerRuntime,
} from "../../src/runtime/server-runtime.js";
import { PROTOCOL_REVISION_REPORTED } from "../../src/tools/status/capabilities.js";
import {
  CORE_TOOL_NAMES,
  HISTORY_TOOL_NAMES,
  INSIGHTS_TOOL_NAMES,
  SCHEMA_VERSION,
  TOOL_NAMES,
  WIKI_TOOL_NAMES,
  type ToolProfile,
} from "../../src/version.js";
import { connectLegacy, connectModern, type HarnessConnection } from "../support/era-harness.js";

// The SDK's own protocol constant is replaced for this whole file: whatever the
// SDK reports, the revision Causoryn reports in its envelope must not move.
vi.mock("@modelcontextprotocol/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modelcontextprotocol/server")>()),
  LATEST_PROTOCOL_VERSION: "0000-00-00",
}));

/**
 * What must not change when the server speaks the 2026-07-28 revision next to
 * the 2025 one: the reported protocol revision, the envelope carried in both
 * `content` and `structuredContent`, the `tools/list` size budgets, the server
 * instructions and the tool surface of every profile.
 */

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..", "..", "..");
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");

/** Revision the server has always reported (the 2025 protocol revision of the v1 SDK it replaced). */
const GOLDEN_REVISION = "2025-11-25";
const CORE_BUDGET_CHARS = 15_000;
const EXPORT_ENTRY_BUDGET_CHARS = 1_800;
const INSTRUCTIONS_BUDGET_CHARS = 4_096;

interface Baseline {
  readonly coreToolCount: number;
  readonly coreToolsListChars: number;
  readonly exportToolEntryChars: number;
  readonly instructionsChars: number;
}

const BASELINE = JSON.parse(readFileSync(path.join(TEST_DIR, "baseline.json"), "utf8")) as Baseline;

type Era = "legacy" | "modern";
const ERAS: readonly Era[] = ["legacy", "modern"];

function connectEra(era: Era, runtime: CausorynServerRuntime): Promise<HarnessConnection> {
  const factory = createCausorynServerFactory(runtime);
  return era === "legacy" ? connectLegacy(factory({ era: "legacy" })) : connectModern(factory);
}

async function withEra<T>(
  era: Era,
  runtime: CausorynServerRuntime,
  body: (connection: HarnessConnection) => Promise<T>,
): Promise<T> {
  const connection = await connectEra(era, runtime);
  try {
    return await body(connection);
  } finally {
    await connection.close();
  }
}

/** A call every core tool answers with an envelope (a result or an error envelope), never a tool error. */
const CORE_CALLS: Readonly<Record<(typeof CORE_TOOL_NAMES)[number], Record<string, unknown>>> = {
  causoryn_status: {},
  causoryn_map_system: {},
  causoryn_find_symbols: { query: "orders" },
  causoryn_get_symbol_context: { symbolId: "symbol:does-not-exist" },
  causoryn_trace: {},
  causoryn_get_agent_context: { task: "add an order", tokenBudget: 2_000 },
  causoryn_preflight_change: { intent: "rename a symbol", targetFiles: ["src/orders.ts"] },
  causoryn_verify_change: {},
  causoryn_contracts: {},
  causoryn_get_evidence: { id: "evidence:does-not-exist" },
  // An outputDir the workspace policy refuses: the export is never written.
  causoryn_export_documentation: { format: "markdown", outputDir: "never-written-output" },
};

describe("envelope, revision and budget stability across protocol eras", () => {
  let context: CausorynContext;
  let coreRuntime: CausorynServerRuntime;
  const contexts: CausorynContext[] = [];

  function runtimeForProfile(profile: ToolProfile | string): CausorynServerRuntime {
    return createServerRuntime(context, { toolProfile: profile as ToolProfile });
  }

  beforeAll(() => {
    context = createCausorynContext(
      {
        workspaceId: "default",
        allowRoots: [FIXTURE_ROOT],
        results: { maxNodes: 250, maxSymbols: 100 },
        autoIndex: true,
      },
      { logger: () => {} },
    );
    contexts.push(context);
    coreRuntime = createServerRuntime(context, {});
  });

  afterAll(() => {
    for (const each of contexts) each.close();
  });

  describe("protocol.revision", () => {
    it("is a local constant, not read from the SDK", () => {
      const source = readFileSync(
        path.join(REPO_ROOT, "packages", "mcp-server", "src", "tools", "status", "capabilities.ts"),
        "utf8",
      );
      expect(PROTOCOL_REVISION_REPORTED).toBe(GOLDEN_REVISION);
      expect(source).not.toMatch(/from\s+["']@modelcontextprotocol\//);
      expect(source).not.toContain("LATEST_PROTOCOL_VERSION");
    });

    it("keeps the golden revision, byte for byte and in both eras, while the SDK constant says otherwise", async () => {
      const runtime = runtimeForProfile("full");
      const reported: string[] = [];
      for (const era of ERAS) {
        const data = await withEra(era, runtime, async ({ client }) => {
          const result = await client.callTool({ name: "causoryn_get_capabilities", arguments: {} });
          expect(result.isError).toBeFalsy();
          return (result.structuredContent as { data: { protocol: unknown } }).data;
        });
        reported.push(JSON.stringify(data));
        expect(JSON.stringify(data.protocol)).toBe(JSON.stringify({ revision: GOLDEN_REVISION }));
      }
      // The whole capabilities payload is the same text in both eras.
      expect(reported[1]).toBe(reported[0]);
    });
  });

  describe.each(ERAS)("%s era", (era) => {
    it("returns the same envelope in content[0].text and structuredContent for every core tool", async () => {
      await withEra(era, coreRuntime, async ({ client }) => {
        for (const name of CORE_TOOL_NAMES) {
          const result = await client.callTool({ name, arguments: CORE_CALLS[name] });
          expect(result.isError, `${name} must answer with an envelope, not a tool error`).toBeFalsy();
          expect(result.structuredContent, `${name} structuredContent`).toBeDefined();
          const first = (result.content as Array<{ type: string; text?: string }>)[0];
          expect(first?.type, `${name} content[0].type`).toBe("text");
          expect(JSON.parse(first?.text ?? "null"), `${name} content[0].text`).toEqual(result.structuredContent);
          expect((result.structuredContent as { schemaVersion?: string }).schemaVersion, name).toBe(SCHEMA_VERSION);
          expect(SCHEMA_VERSION).toBe("2.0");
        }
      });
    });

    it("lists the documented tools for every profile", async () => {
      const expected: ReadonlyArray<readonly [string, readonly string[]]> = [
        ["core", [...CORE_TOOL_NAMES]],
        ["wiki", [...CORE_TOOL_NAMES, ...WIKI_TOOL_NAMES]],
        ["history", [...CORE_TOOL_NAMES, ...HISTORY_TOOL_NAMES]],
        ["wiki,history", [...CORE_TOOL_NAMES, ...WIKI_TOOL_NAMES, ...HISTORY_TOOL_NAMES]],
        ["insights", [...CORE_TOOL_NAMES, ...INSIGHTS_TOOL_NAMES]],
      ];
      for (const [profile, names] of expected) {
        const listed = await withEra(era, runtimeForProfile(profile), async ({ client }) => {
          const { tools } = await client.listTools();
          return tools.map((tool) => tool.name);
        });
        expect(listed, `profile ${profile}`).toEqual(names);
      }
      expect(CORE_TOOL_NAMES).toHaveLength(11);

      const fullNames = await withEra(era, runtimeForProfile("full"), async ({ client }) => {
        const { tools } = await client.listTools();
        return tools.map((tool) => tool.name);
      });
      expect(fullNames).toHaveLength(34);
      expect(new Set(fullNames).size).toBe(34);
      for (const name of [...TOOL_NAMES, ...CORE_TOOL_NAMES, ...INSIGHTS_TOOL_NAMES]) {
        expect(fullNames, `full profile lists ${name}`).toContain(name);
      }
    });
  });

  describe("tools/list size budgets", () => {
    async function measure(era: Era): Promise<{ core: number; exportEntry: number }> {
      return withEra(era, coreRuntime, async ({ client }) => {
        const { tools } = await client.listTools();
        expect(tools).toHaveLength(BASELINE.coreToolCount);
        const exportTool = tools.find((tool) => tool.name === "causoryn_export_documentation");
        expect(exportTool).toBeDefined();
        return { core: JSON.stringify(tools).length, exportEntry: JSON.stringify(exportTool).length };
      });
    }

    it("keeps the modern core tools array within 15,000 characters, the export entry within 1,800, and neither above the v1 baseline", async () => {
      const modern = await measure("modern");
      const legacy = await measure("legacy");
      const numbers =
        `modern core=${modern.core} export=${modern.exportEntry}; legacy core=${legacy.core} export=${legacy.exportEntry}; ` +
        `v1 baseline core=${BASELINE.coreToolsListChars} export=${BASELINE.exportToolEntryChars}`;
      const growthReason =
        "The tools array grew. The 2026-07-28 tool input schemas carry a 2020-12 $schema URL where the " +
        "2025 ones carry a draft-07 one, and drop the per-tool execution field; a change in a tool " +
        "description or in an input schema property is the other possible cause.";

      expect(modern.core, `${numbers}`).toBeLessThanOrEqual(CORE_BUDGET_CHARS);
      expect(modern.exportEntry, `${numbers}`).toBeLessThanOrEqual(EXPORT_ENTRY_BUDGET_CHARS);
      expect(modern.core, `${growthReason} ${numbers}`).toBeLessThanOrEqual(BASELINE.coreToolsListChars);
      expect(modern.exportEntry, `${growthReason} ${numbers}`).toBeLessThanOrEqual(BASELINE.exportToolEntryChars);
      expect(legacy.core, `${growthReason} ${numbers}`).toBeLessThanOrEqual(BASELINE.coreToolsListChars);
      expect(legacy.exportEntry, `${growthReason} ${numbers}`).toBeLessThanOrEqual(BASELINE.exportToolEntryChars);
    });
  });

  describe("server instructions", () => {
    it("stay within 4,096 characters and are the same text in both eras", async () => {
      const seen: Array<string | undefined> = [];
      for (const era of ERAS) {
        seen.push(await withEra(era, coreRuntime, async ({ client }) => client.getInstructions()));
      }
      const [legacy, modern] = seen;
      expect(legacy).toBeDefined();
      expect(modern).toBe(legacy);
      expect(legacy).toBe(coreRuntime.setup.instructions);
      expect((legacy ?? "").length, `v1 baseline was ${BASELINE.instructionsChars}`).toBeLessThanOrEqual(
        INSTRUCTIONS_BUDGET_CHARS,
      );
    });
  });
});
