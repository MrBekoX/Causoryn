import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import {
  CORE_TOOL_NAMES,
  createCausorynContext,
  createCausorynMcpServer,
  TOOL_NAMES,
} from "../src/index.js";
import { buildServerInstructions } from "../src/server-instructions.js";

/**
 * D15 — the server advertises short, deterministic, profile-aware
 * `instructions` during initialize, and every tool carries `idempotentHint`.
 */

const PROFILES = ["core", "wiki", "history", "wiki,history", "insights", "wiki,history,insights", "full"] as const;
const MAX_INSTRUCTIONS_CHARS = 4_096;
const TARGET_INSTRUCTIONS_CHARS = 1_500;

interface Connected {
  readonly client: Client;
  readonly close: () => Promise<void>;
}

async function connect(toolProfile: string): Promise<Connected> {
  const context = createCausorynContext({
    workspaceId: "default",
    allowRoots: [],
    autoIndex: false,
  });
  const server = createCausorynMcpServer(context, { toolProfile });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      context.close();
    },
  };
}

describe("D15 server instructions", () => {
  it.each(PROFILES)("initialize carries bounded, deterministic instructions for profile %s", async (profile) => {
    const first = await connect(profile);
    const second = await connect(profile);
    try {
      const a = first.client.getInstructions();
      const b = second.client.getInstructions();
      expect(typeof a).toBe("string");
      expect(a).toBe(b);
      expect((a ?? "").length).toBeGreaterThan(200);
      expect((a ?? "").length).toBeLessThan(TARGET_INSTRUCTIONS_CHARS);
      expect((a ?? "").length).toBeLessThan(MAX_INSTRUCTIONS_CHARS);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it.each(PROFILES)("only names tools that profile %s registers", async (profile) => {
    const { client, close } = await connect(profile);
    try {
      const registered = new Set((await client.listTools()).tools.map((tool) => tool.name));
      const text = client.getInstructions() ?? "";
      const named = text.match(/causoryn_[a-z_]+/g) ?? [];
      expect(named.length).toBeGreaterThan(0);
      for (const name of named) {
        expect(registered.has(name), `${name} is named but not registered in ${profile}`).toBe(true);
      }
    } finally {
      await close();
    }
  });

  it("core mentions no wiki or history tool; wiki and history profiles mention theirs", () => {
    const core = buildServerInstructions([...CORE_TOOL_NAMES]);
    expect(core).not.toContain("causoryn_wiki_");
    expect(core).not.toContain("causoryn_compare_architecture");
    const wiki = buildServerInstructions([...CORE_TOOL_NAMES, "causoryn_wiki_build"]);
    expect(wiki).toContain("causoryn_wiki_build");
    const history = buildServerInstructions([
      ...CORE_TOOL_NAMES,
      "causoryn_compare_architecture",
      "causoryn_architecture_timeline",
    ]);
    expect(history).toContain("causoryn_compare_architecture");
  });

  it("keeps the insights tools out of the instructions: the budget has no room, the tool descriptions carry the message", () => {
    // `full` was at 1,490 of the 1,500-character target before the insights tools existed;
    // their own descriptions and the `notice` in every result say "candidates, not proof".
    const core = buildServerInstructions([...CORE_TOOL_NAMES]);
    const insights = buildServerInstructions([...CORE_TOOL_NAMES, "causoryn_insights", "causoryn_git_insights"]);
    expect(insights).toBe(core);
    const full = buildServerInstructions([
      ...TOOL_NAMES,
      "causoryn_insights",
      "causoryn_git_insights",
      "causoryn_trace_execution",
    ]);
    expect(full.length).toBeLessThan(TARGET_INSTRUCTIONS_CHARS);
  });

  it("is a pure function of the active tool list (order of unrelated calls does not matter)", () => {
    const names = [...CORE_TOOL_NAMES];
    expect(buildServerInstructions(names)).toBe(buildServerInstructions([...names].reverse()));
    expect(buildServerInstructions([...TOOL_NAMES])).toBe(buildServerInstructions([...TOOL_NAMES]));
  });

  it("states the live-watch behaviour only when it is enabled", () => {
    const off = buildServerInstructions([...CORE_TOOL_NAMES]);
    const on = buildServerInstructions([...CORE_TOOL_NAMES], { liveWatch: true });
    expect(off).not.toMatch(/watch/i);
    expect(on).toMatch(/watch/i);
    expect(on.length).toBeLessThan(TARGET_INSTRUCTIONS_CHARS);
  });

  it("says the live watcher starts after the first index", () => {
    const on = buildServerInstructions([...CORE_TOOL_NAMES], { liveWatch: true });
    expect(on).toMatch(/after the first index/);
  });

  it("states honestly what cancelling a call stops: no blanket promise that nothing is published", () => {
    const text = buildServerInstructions([...CORE_TOOL_NAMES]);
    expect(text).not.toMatch(/publishes nothing/i);
    // Where cancellation takes effect.
    expect(text).toMatch(/waits for a slot or the first index/);
    expect(text).toMatch(/history analyses/);
    // What it does not stop: a synchronous read that is running, writes that already started.
    expect(text).toMatch(/already running finishes first/);
    expect(text).toMatch(/still complete/);
  });
});

describe("D15 idempotentHint", () => {
  it.each(PROFILES)("every tool of profile %s declares idempotentHint", async (profile) => {
    const { client, close } = await connect(profile);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThanOrEqual(11);
      for (const tool of tools) {
        const annotations = tool.annotations;
        expect(typeof annotations?.idempotentHint, `${tool.name} lacks idempotentHint`).toBe("boolean");
        if (annotations?.readOnlyHint === true) {
          expect(annotations.idempotentHint, `${tool.name} is read-only so must be idempotent`).toBe(true);
        }
        // The wiki notes writer rewrites and deletes overlay rows, so it alone is advertised as destructive.
        expect(annotations?.destructiveHint).toBe(tool.name === "causoryn_wiki_annotate");
        expect(annotations?.openWorldHint).toBe(false);
      }
    } finally {
      await close();
    }
  });

  it("side-effect tools are idempotent because repeating them with the same input changes nothing further", async () => {
    const { client, close } = await connect("full");
    try {
      const byName = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
      for (const name of [
        "causoryn_status",
        "causoryn_refresh_index",
        "causoryn_export_documentation",
        "causoryn_compare_architecture",
        "causoryn_architecture_timeline",
        "causoryn_wiki_build",
      ]) {
        const annotations = byName.get(name)?.annotations;
        expect(annotations?.readOnlyHint, `${name} writes Causoryn-owned state`).toBe(false);
        expect(annotations?.idempotentHint, `${name} is idempotent`).toBe(true);
      }
    } finally {
      await close();
    }
  });
});
