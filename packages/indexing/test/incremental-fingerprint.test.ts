import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IndexService } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * The analyzer fingerprint exists so that analysis written by another analyzer build is never
 * trusted. The incremental entry points (`runIncrementalIndex`, `runIncrementalIndexAsync`, the
 * job manager and worker that call them, and the no-change shortcut) used to look only at the
 * config hash, so an upgraded install kept the previous build's `file_facts` and snapshot for
 * every unchanged file. These tests write an index under another analyzer build and then run
 * each incremental entry. The peer-reuse shortcut is covered by `peer-reuse-fingerprint.test.ts`.
 */
const CURRENT = "ts-adapter@0.2.0";
const EARLIER = "ts-adapter@0.0.9-old";

describe("incremental indexing honours the analyzer fingerprint", () => {
  let root: string;
  let repository: InMemoryGraphRepository;
  let policy: WorkspaceAccessPolicy;
  const adapters = createTestIndexingAdapters();
  const earlierAdapters = {
    ...adapters,
    typescript: { ...adapters.typescript, version: "0.0.9-old" },
  } as typeof adapters;

  const service = (port: typeof adapters): IndexService =>
    new IndexService({
      workspaceId: "inc-fp-ws",
      policy,
      repository,
      adapters: port,
      clock: () => "2026-12-05T00:00:00.000Z",
      limits: { maxFiles: 100 },
    });

  const factPaths = (fingerprint: string): string[] =>
    repository
      .listFileFacts("inc-fp-ws", fingerprint)
      .map((fact) => fact.relativePath)
      .sort();

  const writeSource = (name: string, body: string): void => {
    writeFileSync(path.join(root, "src", name), body, "utf8");
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-inc-fp-"));
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeSource("a.ts", "export function a(): number { return 1; }\n");
    writeSource("b.ts", 'import { a } from "./a";\nexport function b(): number { return a() + 1; }\n');
    repository = new InMemoryGraphRepository();
    policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("runIncrementalIndexAsync on an unchanged workspace re-analyses a snapshot of another fingerprint", async () => {
    const earlier = await service(earlierAdapters).runIndexAsync(root);
    expect(earlier.snapshot.meta.analyzerFingerprint).toContain(EARLIER);
    expect(factPaths(earlier.snapshot.meta.analyzerFingerprint)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);

    const upgraded = await service(adapters).runIncrementalIndexAsync(root);

    expect(upgraded.published).toBe(true);
    expect(upgraded.outcome).toBe("published");
    expect(upgraded.reused).not.toBe(true);
    expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
    expect(upgraded.snapshot.meta.analyzerFingerprint.startsWith("fp4|")).toBe(true);
    expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(CURRENT);
    expect(upgraded.snapshot.meta.analyzerFingerprint).not.toContain(EARLIER);
    // Every file was analysed again under the current fingerprint, none was carried over.
    expect(factPaths(upgraded.snapshot.meta.analyzerFingerprint)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(upgraded.cachedFiles ?? 0).toBe(0);
  });

  it("runIncrementalIndexAsync with one changed file still re-analyses every file of another fingerprint", async () => {
    const earlier = await service(earlierAdapters).runIndexAsync(root);
    writeSource("b.ts", 'import { a } from "./a";\nexport function b(): number { return a() + 2; }\n');

    const upgraded = await service(adapters).runIncrementalIndexAsync(root, ["src/b.ts"]);

    expect(upgraded.published).toBe(true);
    expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
    expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(CURRENT);
    expect(upgraded.snapshot.meta.analyzerFingerprint).not.toContain(EARLIER);
    // The unchanged file a.ts must not be carried over from the earlier build's facts.
    expect(factPaths(upgraded.snapshot.meta.analyzerFingerprint)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(upgraded.cachedFiles ?? 0).toBe(0);
  });

  it("runIncrementalIndex (sync) on an unchanged workspace replaces a snapshot of another fingerprint", async () => {
    const earlier = await service(earlierAdapters).runIndexAsync(root);

    const upgraded = service(adapters).runIncrementalIndex(root);

    expect(upgraded.published).toBe(true);
    expect(upgraded.reused).not.toBe(true);
    expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
    expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(CURRENT);
    expect(upgraded.snapshot.meta.analyzerFingerprint).not.toContain(EARLIER);
    expect(factPaths(upgraded.snapshot.meta.analyzerFingerprint)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  it("runIncrementalIndex (sync) with one changed file re-analyses every file of another fingerprint", async () => {
    await service(earlierAdapters).runIndexAsync(root);
    writeSource("b.ts", 'import { a } from "./a";\nexport function b(): number { return a() + 3; }\n');

    const upgraded = service(adapters).runIncrementalIndex(root, ["src/b.ts"]);

    expect(upgraded.published).toBe(true);
    expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(CURRENT);
    expect(upgraded.snapshot.meta.analyzerFingerprint).not.toContain(EARLIER);
    expect(upgraded.cachedFiles ?? 0).toBe(0);
    expect(factPaths(upgraded.snapshot.meta.analyzerFingerprint)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  it("after the upgrade run, the next incremental run is the cheap no-change reuse again", async () => {
    await service(earlierAdapters).runIndexAsync(root);
    const upgraded = await service(adapters).runIncrementalIndexAsync(root);
    const again = await service(adapters).runIncrementalIndexAsync(root);

    expect(again.published).toBe(false);
    expect(again.outcome).toBe("unchanged");
    expect(again.snapshotId).toBe(upgraded.snapshotId);
  });

  describe("guard: the same fingerprint keeps the cheap incremental paths", () => {
    it("runIncrementalIndexAsync on an unchanged workspace reuses the snapshot", async () => {
      const first = await service(adapters).runIndexAsync(root);
      const again = await service(adapters).runIncrementalIndexAsync(root);

      expect(again.published).toBe(false);
      expect(again.outcome).toBe("unchanged");
      expect(again.snapshotId).toBe(first.snapshotId);
    });

    it("runIncrementalIndex (sync) on an unchanged workspace reuses the snapshot", async () => {
      const first = await service(adapters).runIndexAsync(root);
      const again = service(adapters).runIncrementalIndex(root);

      expect(again.published).toBe(false);
      expect(again.outcome).toBe("unchanged");
      expect(again.snapshotId).toBe(first.snapshotId);
    });

    it("runIncrementalIndexAsync with one changed file re-analyses only that file", async () => {
      const first = await service(adapters).runIndexAsync(root);
      writeSource("a.ts", "export function a(): number { return 10; }\n");

      const again = await service(adapters).runIncrementalIndexAsync(root, ["src/a.ts"]);

      expect(again.published).toBe(true);
      expect(again.snapshotId).not.toBe(first.snapshotId);
      expect(again.snapshot.meta.analyzerFingerprint).toBe(first.snapshot.meta.analyzerFingerprint);
      expect(again.reanalyzedFiles).toBeGreaterThan(0);
      expect(again.cachedFiles ?? 0).toBeGreaterThan(0);
    });

    it("runIncrementalIndex (sync) with one changed file re-analyses only that file", async () => {
      const first = await service(adapters).runIndexAsync(root);
      writeSource("a.ts", "export function a(): number { return 11; }\n");

      const again = service(adapters).runIncrementalIndex(root, ["src/a.ts"]);

      expect(again.published).toBe(true);
      expect(again.snapshot.meta.analyzerFingerprint).toBe(first.snapshot.meta.analyzerFingerprint);
      expect(again.reanalyzedFiles).toBeGreaterThan(0);
      expect(again.cachedFiles ?? 0).toBeGreaterThan(0);
    });
  });
});
