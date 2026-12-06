import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { describe, expect, it } from "vitest";

import {
  ANALYZER_FINGERPRINT_SCHEMA_VERSION,
  IndexService,
  buildAnalyzerFingerprint,
} from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * Analyzer fingerprint schema fp4: the Go, Python, C# and Rust sidecars now emit
 * `Test` nodes, `TESTS`, `IMPORTS`, `INHERITS` and `IMPLEMENTS` facts, so an index written
 * under fp3 holds graph facts that the current analyzers would not produce again. The schema
 * version is the first segment of every fingerprint, so a new version keeps persisted
 * `file_facts` (keyed by fingerprint) from being reused.
 */
describe("analyzer fingerprint schema version", () => {
  it("is fp4 and leads every fingerprint", () => {
    expect(ANALYZER_FINGERPRINT_SCHEMA_VERSION).toBe("fp4");
    const fingerprint = buildAnalyzerFingerprint({
      typescript: { analyzerId: "ts-adapter", version: "0.1.0" },
      csharp: null,
    });
    expect(fingerprint.split("|")[0]).toBe("fp4");
    expect(fingerprint).not.toContain("fp3");
  });

  it("a snapshot written under another fingerprint is replaced by a full run, never reused", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "causoryn-fp4-"));
    try {
      mkdirSync(path.join(root, "src"), { recursive: true });
      writeFileSync(
        path.join(root, "src", "a.ts"),
        "export function f(): number { return 1; }\n",
        "utf8",
      );
      const repository = new InMemoryGraphRepository();
      const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
      const adapters = createTestIndexingAdapters();
      // An earlier build: same files, different analyzer segment (the shape an fp3 index has).
      const earlier = {
        ...adapters,
        typescript: { ...adapters.typescript, version: "0.0.9" },
      } as typeof adapters;
      const service = (port: typeof adapters): IndexService =>
        new IndexService({
          workspaceId: "fp-ws",
          policy,
          repository,
          adapters: port,
          clock: () => "2026-12-05T00:00:00.000Z",
          limits: { maxFiles: 100 },
        });

      const first = await service(earlier).runIndexAsync(root);
      const second = await service(adapters).runIndexAsync(root);

      expect(first.snapshot.meta.analyzerFingerprint).toContain("ts-adapter@0.0.9");
      expect(second.published).toBe(true);
      expect(second.snapshotId).not.toBe(first.snapshotId);
      expect(second.snapshot.meta.analyzerFingerprint.startsWith("fp4|")).toBe(true);
      expect(second.snapshot.meta.analyzerFingerprint).toContain("ts-adapter@0.2.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
