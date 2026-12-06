import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

import { createCausorynContext, createCausorynMcpServer } from "../src/index.js";

/**
 * A8 — the advertised surface tells the truth: the capabilities tool lists the
 * tools of the active profile, and an explicit language filter that names a
 * language with no analyzer fails with UNSUPPORTED_LANGUAGE.
 */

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
  const server = createCausorynMcpServer(context, {
    toolProfile,
    outputSchemaProfile: "full",
  });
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

async function envelopeOf(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  readonly data: Record<string, unknown> | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  return result.structuredContent as {
    data: Record<string, unknown> | null;
    error: { code: string; message: string } | null;
  };
}

describe("A8 capabilities list the active profile", () => {
  it.each([
    ["core", 11],
    ["wiki", 19],
    ["history", 13],
    ["insights", 13],
    ["full", 34],
  ])("causoryn_status capabilities.tools equals tools/list for profile %s", async (profile, count) => {
    const { client, close } = await connect(profile);
    try {
      const listed = (await client.listTools()).tools.map((tool) => tool.name).sort();
      expect(listed).toHaveLength(count);
      const status = await envelopeOf(client, "causoryn_status", {});
      const capabilities = status.data?.["capabilities"] as { tools: string[] };
      expect([...capabilities.tools].sort()).toEqual(listed);
    } finally {
      await close();
    }
  });

  it("the legacy causoryn_get_capabilities (full) lists all 34 registered tools, not the static 29", async () => {
    const { client, close } = await connect("full");
    try {
      const listed = (await client.listTools()).tools.map((tool) => tool.name).sort();
      const caps = await envelopeOf(client, "causoryn_get_capabilities", {});
      const tools = (caps.data as { tools: string[] }).tools;
      expect(tools).toHaveLength(34);
      expect([...tools].sort()).toEqual(listed);
    } finally {
      await close();
    }
  });
});

describe("A8 UNSUPPORTED_LANGUAGE", () => {
  it("is thrown when the language filter names a language no analyzer covers", async () => {
    const { client, close } = await connect("wiki");
    try {
      const env = await envelopeOf(client, "causoryn_wiki_search", {
        query: "orders",
        language: "cobol",
      });
      expect(env.error?.code).toBe("UNSUPPORTED_LANGUAGE");
      expect(env.error?.message).toContain("cobol");
      for (const language of ["csharp", "go", "javascript", "python", "rust", "typescript"]) {
        expect(env.error?.message).toContain(language);
      }
      // The way out is naming an analyzed language: the wiki search applies that filter.
      expect(env.error?.message).toMatch(/pass one of them or leave the filter out/);
      expect(env.error?.message).not.toMatch(/does not apply a language filter/);
    } finally {
      await close();
    }
  });

  it.each(["TypeScript", "javascript", "JavaScript", "csharp"])(
    "is case-insensitive: the supported language %s passes the check and is left to the wiki search filter",
    async (language) => {
      const { client, close } = await connect("wiki");
      try {
        const env = await envelopeOf(client, "causoryn_wiki_search", { query: "orders", language });
        expect(env.error?.code).not.toBe("UNSUPPORTED_LANGUAGE");
      } finally {
        await close();
      }
    },
  );
});
