import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import {
  CAUSORYN_TOOL_ERROR_CODES,
  TOOL_ERROR_GUIDANCE,
  toolErrorGuidance,
} from "../packages/mcp-server/src/errors.js";
import {
  CausorynToolError,
  TOOL_NAMES,
  createCausorynContext,
  createCausorynMcpServer,
  errorEnvelope,
} from "@causoryn/mcp-server";
import { CORE_TOOL_NAMES, WIKI_TOOL_NAMES } from "../packages/mcp-server/src/version.js";

describe("Task 1.6d — mcp-server errors.ts guidance honesty and English surface", () => {
  it("WORKSPACE_NOT_AUTHORIZED guidance never suggests nonexistent 'causoryn workspace authorize' and lists real authorization methods", () => {
    const guidance = toolErrorGuidance("WORKSPACE_NOT_AUTHORIZED");
    expect(guidance.retryable).toBe(false);
    expect(guidance.userAction).not.toContain("causoryn workspace authorize");
    expect(guidance.userAction).toContain("--root");
    expect(guidance.userAction).toContain("--allow-cwd");
    expect(guidance.userAction).toContain("roots/list");
    expect(guidance.userAction).toContain("CAUSORYN_CONFIG");
    expect(guidance.userAction).toContain("allowRoots");
  });

  it("provides clear, concise English guidance for every error code while preserving retryable contracts", () => {
    const turkishChars = /[ğüşöçıİĞÜŞÖÇ]/;
    const internalJargon = /TŞ\s*§|K-\d{3}/;

    for (const code of CAUSORYN_TOOL_ERROR_CODES) {
      const entry = TOOL_ERROR_GUIDANCE[code];
      expect(entry, `missing guidance for ${code}`).toBeDefined();
      expect(entry.userAction.trim().length).toBeGreaterThan(10);
      expect(
        turkishChars.test(entry.userAction),
        `${code} guidance contains Turkish characters: ${entry.userAction}`,
      ).toBe(false);
      expect(
        internalJargon.test(entry.userAction),
        `${code} guidance leaks internal spec code: ${entry.userAction}`,
      ).toBe(false);
      expect(toolErrorGuidance(code)).toEqual(entry);
    }

    // Retryable contract preserved
    expect(toolErrorGuidance("INDEX_NOT_READY").retryable).toBe(true);
    expect(toolErrorGuidance("INTERNAL_ERROR").retryable).toBe(true);
    for (const code of CAUSORYN_TOOL_ERROR_CODES) {
      if (code !== "INDEX_NOT_READY" && code !== "INTERNAL_ERROR") {
        expect(toolErrorGuidance(code).retryable, `${code} should not be retryable`).toBe(false);
      }
    }
  });

  it("registers the two wiki fixed codes with guidance that names only wiki-profile tools (WP4 gate 9)", () => {
    expect(CAUSORYN_TOOL_ERROR_CODES).toContain("WIKI_NOTE_CONFLICT");
    expect(CAUSORYN_TOOL_ERROR_CODES).toContain("WIKI_REVISION_NOT_AVAILABLE");
    const conflict = toolErrorGuidance("WIKI_NOTE_CONFLICT");
    expect(conflict.retryable).toBe(false);
    expect(conflict.userAction).toContain("causoryn_wiki_get_page");
    expect(conflict.userAction).toContain("expectedVersion");
    const missing = toolErrorGuidance("WIKI_REVISION_NOT_AVAILABLE");
    expect(missing.retryable).toBe(false);
    expect(missing.userAction).toContain("causoryn_wiki_get_versions");
    expect(missing.userAction).toContain("causoryn_wiki_build");
    // Every causoryn_ tool a guidance string names must belong to the wiki profile (or core).
    const allowed = new Set<string>([...CORE_TOOL_NAMES, ...WIKI_TOOL_NAMES]);
    for (const entry of [conflict, missing]) {
      for (const match of entry.userAction.matchAll(/causoryn_[a-z_]+/g)) {
        expect(allowed.has(match[0]), `guidance names ${match[0]}, which is not in core/wiki`).toBe(true);
      }
    }
  });

  it("CausorynToolError.withGuidance carries its own retry guidance into the envelope; the plain constructor keeps the table", () => {
    const own = CausorynToolError.withGuidance({
      code: "LIMIT_EXCEEDED",
      message: "the server is busy",
      guidance: { retryable: true, userAction: "Retry in a few seconds" },
      details: { running: 8 },
    });
    expect(own.code).toBe("LIMIT_EXCEEDED");
    expect(own.details).toEqual({ running: 8 });
    const env = errorEnvelope("req-g-1", "default", null, own);
    expect(env.error?.retryable).toBe(true);
    expect(env.error?.userAction).toBe("Retry in a few seconds");

    const plain = new CausorynToolError("LIMIT_EXCEEDED", "over the ceiling", { limit: 1 });
    expect(plain.guidance).toBeUndefined();
    expect(plain.details).toEqual({ limit: 1 });
    const plainEnv = errorEnvelope("req-g-2", "default", null, plain);
    expect(plainEnv.error?.retryable).toBe(false);
    expect(plainEnv.error?.userAction).toBe(TOOL_ERROR_GUIDANCE.LIMIT_EXCEEDED.userAction);
  });

  it("errorEnvelope attaches honest English WORKSPACE_NOT_AUTHORIZED guidance", () => {
    const ctx = createCausorynContext({ workspaceId: "default", allowRoots: [], autoIndex: false });
    try {
      const env = errorEnvelope(
        "req-err-1",
        ctx.config.workspaceId,
        null,
        new CausorynToolError("WORKSPACE_NOT_AUTHORIZED", "workspace root not authorized"),
      );
      expect(env.status).toBe("error");
      expect(env.error?.code).toBe("WORKSPACE_NOT_AUTHORIZED");
      expect(env.error?.userAction).not.toContain("causoryn workspace authorize");
      expect(env.error?.userAction).toContain("--root");
      expect(env.error?.userAction).toContain("--allow-cwd");
      expect(env.error?.userAction).toContain("roots/list");
      expect(env.error?.userAction).toContain("CAUSORYN_CONFIG");
    } finally {
      ctx.close();
    }
  });
});

describe("A8 — error guidance only names tools registered in the active profile", () => {
  const WIKI_ONLY_CODES: ReadonlySet<string> = new Set([
    "WIKI_PAGE_NOT_FOUND",
    "WIKI_REVISION_NOT_AVAILABLE",
    "WIKI_NOTE_CONFLICT",
  ]);
  const bareNames = new Set(TOOL_NAMES.map((name) => name.replace(/^causoryn_/, "")));
  const fullNames = new Set<string>(TOOL_NAMES);

  async function registeredTools(profile: string): Promise<ReadonlySet<string>> {
    const context = createCausorynContext({
      workspaceId: "default",
      allowRoots: [],
      autoIndex: false,
    });
    const server = createCausorynMcpServer(context, { toolProfile: profile });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "vitest-client", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      return new Set((await client.listTools()).tools.map((tool) => tool.name));
    } finally {
      await client.close();
      await server.close();
      context.close();
    }
  }

  /** snake_case tokens of the guidance that are tool names (full or bare). */
  function toolTokens(text: string): string[] {
    const tokens = text.match(/[a-z]+(?:_[a-z]+)+/g) ?? [];
    return tokens.filter((token) => fullNames.has(token) || bareNames.has(token));
  }

  it.each(["core", "wiki", "history", "wiki,history", "insights", "wiki,history,insights", "full"])(
    "every tool named in a guidance string is registered in profile %s (always by its full name)",
    async (profile) => {
      const registered = await registeredTools(profile);
      const hasWiki = registered.has("causoryn_wiki_get_tree");
      for (const code of CAUSORYN_TOOL_ERROR_CODES) {
        if (WIKI_ONLY_CODES.has(code) && !hasWiki) continue;
        const { userAction } = toolErrorGuidance(code);
        for (const token of toolTokens(userAction)) {
          expect(
            fullNames.has(token),
            `${code} guidance names "${token}" without the causoryn_ prefix: ${userAction}`,
          ).toBe(true);
          expect(
            registered.has(token),
            `${code} guidance names "${token}" which profile ${profile} does not register: ${userAction}`,
          ).toBe(true);
        }
      }
    },
  );
});
