import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { WikiSearchHit } from "@causoryn/wiki";
import { afterEach, describe, expect, it } from "vitest";

import {
  EnvelopeSchema,
  createCausorynContext,
  createCausorynMcpServer,
} from "../src/index.js";
import {
  MAX_WIKI_SEARCH_HIT_EVIDENCE_IDS,
  WikiSearchDataSchema,
  capWikiSearchHitEvidence,
  wikiSearch,
} from "../src/tools/wiki/wiki-search-links.js";

const FIXED_NOW = "2026-12-11T10:00:00.000Z";
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-r13-wiki-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function makeHit(pageId: string, evidenceCount: number): WikiSearchHit {
  return {
    pageId,
    kind: "module",
    title: `Module ${pageId}`,
    route: `/modules/${pageId}`,
    freshness: "fresh",
    qualifiedSymbol: null,
    apiRoute: null,
    module: pageId,
    snippet: "worker module snippet",
    matchedFields: ["title"],
    evidenceIds: Array.from(
      { length: evidenceCount },
      (_, i) => `evidence:${String(i).padStart(64, "0")}`,
    ),
  };
}

describe("R-13: wikiSearch caps evidenceIds per hit and records evidenceIdsOmitted", () => {
  it("caps hits with > 8 evidenceIds to 8 + evidenceIdsOmitted and keeps <= 8 hits unchanged", () => {
    expect(MAX_WIKI_SEARCH_HIT_EVIDENCE_IDS).toBe(8);

    const small = capWikiSearchHitEvidence(makeHit("p-small", 5));
    expect(small.evidenceIds).toHaveLength(5);
    expect("evidenceIdsOmitted" in small).toBe(false);

    const exact = capWikiSearchHitEvidence(makeHit("p-exact", 8));
    expect(exact.evidenceIds).toHaveLength(8);
    expect("evidenceIdsOmitted" in exact).toBe(false);

    const boundary = capWikiSearchHitEvidence(makeHit("p-boundary", 9));
    expect(boundary.evidenceIds).toHaveLength(8);
    expect(boundary.evidenceIdsOmitted).toBe(1);

    const large = capWikiSearchHitEvidence(makeHit("p-large", 50));
    expect(large.evidenceIds).toHaveLength(8);
    expect(large.evidenceIds[0]).toBe(`evidence:${"0".repeat(64)}`);
    expect(large.evidenceIds[7]).toBe(`evidence:${"0".repeat(63)}7`);
    expect(large.evidenceIdsOmitted).toBe(42);
  });

  it("caps evidenceIds in wikiSearch output and passes WikiSearchDataSchema + MCP full outputSchema", async () => {
    const tempRoot = makeTempDir("mcp-e2e");
    const wsRoot = path.join(tempRoot, "ws");
    mkdirSync(path.join(wsRoot, "src", "workers"), { recursive: true });
    // Create enough exported functions in one module so the module wiki page collects > 8 evidence IDs.
    const fns = Array.from(
      { length: 20 },
      (_, i) => `export function workerTask${String(i)}(x: number): number { return x + ${String(i)}; }`,
    ).join("\n");
    writeFileSync(path.join(wsRoot, "src", "workers", "pool.ts"), `${fns}\n`, "utf8");

    const context = createCausorynContext(
      {
        workspaceId: "default",
        allowRoots: [wsRoot],
        autoIndex: true,
        wiki: { dataDbPath: path.join(tempRoot, "wiki.sqlite") },
      },
      { clock: () => FIXED_NOW },
    );

    const server = createCausorynMcpServer(context, {
      toolProfile: "wiki",
      outputSchemaProfile: "full",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r13-test-client", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const buildRes = (await client.callTool({
        name: "causoryn_wiki_build",
        arguments: { mode: "full" },
      })) as CallToolResult;
      expect(buildRes.isError).toBeFalsy();

      const searchRes = (await client.callTool({
        name: "causoryn_wiki_search",
        arguments: { query: "workerTask0", limit: 20 },
      })) as CallToolResult;
      expect(searchRes.isError).toBeFalsy();
      const envelope = EnvelopeSchema.parse(searchRes.structuredContent);
      const data = WikiSearchDataSchema.parse(envelope.data);
      expect(data.hits.length).toBeGreaterThan(0);
      for (const hit of data.hits) {
        expect(hit.evidenceIds.length).toBeLessThanOrEqual(MAX_WIKI_SEARCH_HIT_EVIDENCE_IDS);
      }

      // Also verify directly through wikiSearch with a synthetic 500-evidence-ID hit.
      const fakeSearch = {
        search: () => ({
          wikiSnapshotId: data.wikiSnapshotId,
          workspaceId: "default",
          query: "worker",
          matchExpression: '"worker"',
          totalMatches: 2,
          hits: [makeHit("huge-module", 500), makeHit("tiny-symbol", 3)],
          nextCursor: null,
          skippedRankLegs: [] as const,
        }),
      };
      const directEnv = wikiSearch(
        { ...context, wikiSearch: fakeSearch as unknown as typeof context.wikiSearch },
        "req-r13-direct",
        { query: "worker", limit: 20 },
      );
      const directData = WikiSearchDataSchema.parse(directEnv.data);
      expect(directData.hits[0]?.evidenceIds).toHaveLength(8);
      expect(directData.hits[0]?.evidenceIdsOmitted).toBe(492);
      expect(directData.hits[1]?.evidenceIds).toHaveLength(3);
      expect(directData.hits[1]?.evidenceIdsOmitted).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
      context.close();
    }
  }, 60_000);
});
