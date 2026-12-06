import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EnvelopeSchema, createCausorynContext, type CausorynContext } from "../../src/index.js";
import {
  createCausorynServerFactory,
  createServerRuntime,
  type CausorynServerRuntime,
} from "../../src/runtime/server-runtime.js";
import { CORE_TOOL_NAMES } from "../../src/version.js";
import { connectLegacy, connectModern } from "../support/era-harness.js";

/**
 * One server factory, two protocol eras. The same process-level runtime is
 * served to a 2025-era client (in-memory transport pair) and to a 2026-07-28
 * client (in-process request handler, a fresh server instance per request).
 * Both must see the same tool surface and the same envelope contract.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");

const ENVELOPE_FIELDS = [
  "coverage",
  "data",
  "error",
  "nextCursor",
  "requestId",
  "schemaVersion",
  "snapshotId",
  "status",
  "warnings",
  "workspaceId",
];

interface EraConnection {
  readonly client: Awaited<ReturnType<typeof connectLegacy>>["client"];
  readonly close: () => Promise<void>;
}

interface EraCase {
  readonly era: "legacy" | "modern";
  readonly connect: (runtime: CausorynServerRuntime) => Promise<EraConnection>;
}

const ERA_CASES: readonly EraCase[] = [
  {
    era: "legacy",
    connect: (runtime) => connectLegacy(createCausorynServerFactory(runtime)({ era: "legacy" })),
  },
  {
    era: "modern",
    connect: (runtime) => connectModern(createCausorynServerFactory(runtime)),
  },
];

async function withConnection<T>(
  era: EraCase,
  runtime: CausorynServerRuntime,
  body: (connection: EraConnection) => Promise<T>,
): Promise<T> {
  const connection = await era.connect(runtime);
  try {
    return await body(connection);
  } finally {
    await connection.close();
  }
}

describe("era parity: one factory, a 2025 client and a 2026-07-28 client", () => {
  let context: CausorynContext;
  let runtime: CausorynServerRuntime;

  beforeAll(() => {
    context = createCausorynContext(
      {
        workspaceId: "default",
        allowRoots: [FIXTURE_ROOT],
        results: { maxNodes: 250, maxSymbols: 100 },
        autoIndex: false,
      },
      { logger: () => {} },
    );
    runtime = createServerRuntime(context, {});
  });

  afterAll(() => {
    context.close();
  });

  describe.each(ERA_CASES)("$era era", (eraCase) => {
    it("lists the 11 core tools in the documented order", async () => {
      const names = await withConnection(eraCase, runtime, async ({ client }) => {
        const { tools } = await client.listTools();
        return tools.map((tool) => tool.name);
      });
      expect(names).toHaveLength(11);
      expect(names).toEqual([...CORE_TOOL_NAMES]);
    });

    it("answers causoryn_status with a schemaVersion 2.0 envelope of exactly ten fields", async () => {
      const structured = await withConnection(eraCase, runtime, async ({ client }) => {
        const result = await client.callTool({ name: "causoryn_status", arguments: {} });
        expect(result.isError).toBeFalsy();
        return result.structuredContent;
      });
      expect(structured).toBeDefined();
      const parsed = EnvelopeSchema.safeParse(structured);
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
      expect(Object.keys(structured as Record<string, unknown>).sort()).toEqual(ENVELOPE_FIELDS);
      expect((structured as Record<string, unknown>)["schemaVersion"]).toBe("2.0");
    });

    it("rejects an invalid causoryn_find_symbols argument as a tool error without an envelope", async () => {
      const result = await withConnection(eraCase, runtime, ({ client }) =>
        client.callTool({ name: "causoryn_find_symbols", arguments: { query: "" } }),
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
    });
  });

  it("serves the same tool names and the same envelope field set in both eras", async () => {
    const seen = [];
    for (const eraCase of ERA_CASES) {
      seen.push(
        await withConnection(eraCase, runtime, async ({ client }) => {
          const { tools } = await client.listTools();
          const status = await client.callTool({ name: "causoryn_status", arguments: {} });
          return {
            names: tools.map((tool) => tool.name),
            fields: Object.keys((status.structuredContent ?? {}) as Record<string, unknown>).sort(),
          };
        }),
      );
    }
    expect(seen).toHaveLength(2);
    expect(seen[1]?.names).toEqual(seen[0]?.names);
    expect(seen[1]?.fields).toEqual(seen[0]?.fields);
    expect(seen[0]?.fields).toEqual(ENVELOPE_FIELDS);
  });
});
