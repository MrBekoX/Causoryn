import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { SqliteGraphRepository } from "@causoryn/storage-sqlite";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IndexService, type IndexProgressEvent } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * A run that waited for a live peer reuses the peer's snapshot only when the peer wrote it with
 * the analyzer build and settings this run would use. A peer of another build (the previous
 * version of the server still running next to an upgraded one) published facts this run must
 * not report as current: it analyses the workspace itself and publishes its own snapshot.
 */
const WS = "ws_peer_fingerprint";
const NOW = "2026-12-05T12:00:00.000Z";

let tempRoot: string;
let workspaceDir: string;
let dbPath: string;
let policy: WorkspaceAccessPolicy;

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "causoryn-peer-fp-"));
  workspaceDir = path.join(tempRoot, "workspace");
  mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
  mkdirSync(path.join(tempRoot, "data"), { recursive: true });
  writeFileSync(
    path.join(workspaceDir, "src", "orders.ts"),
    "export function createOrder(id: string): string { return id; }\n",
    "utf8",
  );
  writeFileSync(
    path.join(workspaceDir, "src", "billing.cs"),
    "namespace Demo { public class Billing {} }\n",
    "utf8",
  );
  dbPath = path.join(tempRoot, "data", "graph.sqlite");
  policy = WorkspaceAccessPolicy.create({ allowRoots: [workspaceDir] });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

/** C# analyzer stub: counts calls and can be held open to keep a build "in analysis". */
function makeCSharpStub() {
  let calls = 0;
  let release: () => void = () => {};
  let gate: Promise<void> = Promise.resolve();
  return {
    get calls(): number {
      return calls;
    },
    hold(): void {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release(): void {
      release();
    },
    analyze: async () => {
      calls += 1;
      await gate;
      return {
        analyzerId: "roslyn-worker" as const,
        analyzerVersion: "0.1.0",
        workerAvailable: false,
        state: "partial" as const,
        coverageRatio: 0,
        capabilities: {
          astParse: false,
          symbolResolution: false,
          containsEdges: false,
          callEdges: false,
          importEdges: false,
          routeDetection: "worker-unavailable",
          frameworkLinkers: false,
        },
        unsupportedConstructs: [],
        nodes: [
          {
            kind: "File" as const,
            qualifiedName: "src/billing.cs",
            language: "csharp",
            relativePath: "src/billing.cs",
          },
        ],
        edges: [],
        evidence: [],
        diagnostics: [],
        warnings: ["roslyn worker test stub"],
      };
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The peer (service A) builds while this run (service B) waits; returns both results. */
async function raceTwoBuilds(peerTypescriptVersion: string | undefined) {
  const current = createTestIndexingAdapters();
  const peerAdapters =
    peerTypescriptVersion === undefined
      ? current
      : ({
          ...current,
          typescript: { ...current.typescript, version: peerTypescriptVersion },
        } as typeof current);
  const repoA = new SqliteGraphRepository(dbPath);
  const repoB = new SqliteGraphRepository(dbPath);
  const stubA = makeCSharpStub();
  const stubB = makeCSharpStub();
  const service = (
    adapters: typeof current,
    repository: SqliteGraphRepository,
    stub: ReturnType<typeof makeCSharpStub>,
  ): IndexService =>
    new IndexService({
      adapters,
      workspaceId: WS,
      policy,
      repository,
      clock: () => NOW,
      limits: { maxFiles: 100 },
      csharp: { analyzeCSharp: stub.analyze },
      tolerateConcurrentPublishRace: true,
      peerPollIntervalMs: 20,
    });
  try {
    const serviceA = service(peerAdapters, repoA, stubA);
    const serviceB = service(current, repoB, stubB);
    stubA.hold();
    const runA = serviceA.runIndexAsync(workspaceDir);
    await waitUntil(() => stubA.calls === 1);
    const events: IndexProgressEvent[] = [];
    const runB = serviceB.runIndexAsync(workspaceDir, { onProgress: (event) => events.push(event) });
    await waitUntil(() => events.some((event) => event.phase === "waiting_for_peer"));
    stubA.release();
    const [resultA, resultB] = await Promise.all([runA, runB]);
    return { resultA, resultB, analysedByB: stubB.calls };
  } finally {
    stubA.release();
    repoA.close();
    repoB.close();
  }
}

describe("a run that waited for a peer checks the peer's analyzer fingerprint", { timeout: 60_000 }, () => {
  it("a peer snapshot of another analyzer build is not reused: the waiting run publishes its own", async () => {
    const { resultA, resultB, analysedByB } = await raceTwoBuilds("0.0.9-old");

    expect(resultA.outcome).toBe("published");
    expect(resultA.snapshot.meta.analyzerFingerprint).toContain("ts-adapter@0.0.9-old");
    expect(resultB.outcome).toBe("published");
    expect(resultB.published).toBe(true);
    expect(resultB.snapshotId).not.toBe(resultA.snapshotId);
    expect(resultB.snapshot.meta.analyzerFingerprint).toContain("ts-adapter@0.1.0");
    expect(resultB.snapshot.meta.analyzerFingerprint).not.toContain("0.0.9-old");
    expect(analysedByB).toBe(1);
  });

  it("control: a peer snapshot of the same build is reused without analysing", async () => {
    const { resultA, resultB, analysedByB } = await raceTwoBuilds(undefined);

    expect(resultA.outcome).toBe("published");
    expect(resultB.outcome).toBe("reused_peer");
    expect(resultB.published).toBe(false);
    expect(resultB.snapshotId).toBe(resultA.snapshotId);
    expect(analysedByB).toBe(0);
  });
});
