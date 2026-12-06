import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import type { SnapshotBuildInput } from "@causoryn/domain/ports";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DERIVED_LAYER_TOKENS,
  buildAnalyzerFingerprint,
  derivedLayersSegment,
  isFingerprintCurrent,
} from "../src/fingerprint.js";
import { IndexService } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

const TS_ONLY = {
  typescript: { analyzerId: "ts-adapter", version: "0.1.0" },
  csharp: null,
} as const;

describe("derived-layers fingerprint segment", () => {
  it("lists the derived layers as one sorted, plus-joined segment", () => {
    expect(DERIVED_LAYER_TOKENS).toContain("modules1");
    expect([...DERIVED_LAYER_TOKENS]).toEqual([...DERIVED_LAYER_TOKENS].sort());
    expect(derivedLayersSegment()).toBe(`derive=${[...DERIVED_LAYER_TOKENS].sort().join("+")}`);
    expect(derivedLayersSegment(["modules1", "contracts1"])).toBe("derive=contracts1+modules1");
  });

  it("is written by every fingerprint and does not bump the schema version", () => {
    const fingerprint = buildAnalyzerFingerprint(TS_ONLY);
    expect(fingerprint.split("|")[0]).toBe("fp4");
    expect(fingerprint).toBe(`fp4|ts-adapter@0.1.0|${derivedLayersSegment()}`);
    // A workspace without any language adapter still carries the segment.
    expect(buildAnalyzerFingerprint({ typescript: null, csharp: null })).toBe(`fp4|${derivedLayersSegment()}`);
  });

  it("is compared by isFingerprintCurrent, unlike the run-state segments", () => {
    const current = buildAnalyzerFingerprint(TS_ONLY);
    expect(isFingerprintCurrent(current, current)).toBe(true);
    // Written before the derived layers existed: no segment at all.
    expect(isFingerprintCurrent("fp4|ts-adapter@0.1.0", current)).toBe(false);
    // Another set of layers.
    expect(isFingerprintCurrent("fp4|ts-adapter@0.1.0|derive=modules0", current)).toBe(false);
    expect(
      isFingerprintCurrent(
        `fp4|ts-adapter@0.1.0|${derivedLayersSegment([...DERIVED_LAYER_TOKENS, "futurelayer1"])}`,
        current,
      ),
    ).toBe(false);
    // Worker run state is still ignored next to it.
    expect(
      isFingerprintCurrent(
        `fp4|ts-adapter@0.1.0|python-worker@1.0.0|pystate=ready|pyopts=aaaaaaaaaaaaaaaa|${derivedLayersSegment()}`,
        `fp4|ts-adapter@0.1.0|python-worker@1.0.0|pystate=worker-unavailable|pyopts=aaaaaaaaaaaaaaaa|${derivedLayersSegment()}`,
      ),
    ).toBe(true);
  });
});

/** Repository that records builds without the derived-layers segment: an index written before the layer. */
class LegacyFingerprintRepository extends InMemoryGraphRepository {
  legacy = true;

  override beginBuild(input: SnapshotBuildInput): ReturnType<InMemoryGraphRepository["beginBuild"]> {
    const fingerprint = this.legacy
      ? input.analyzerFingerprint
          .split("|")
          .filter((segment) => !segment.startsWith("derive="))
          .join("|")
      : input.analyzerFingerprint;
    return super.beginBuild({ ...input, analyzerFingerprint: fingerprint });
  }
}

describe("a snapshot written before the module layer is never reused", () => {
  let root: string;
  const adapters = createTestIndexingAdapters();

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-derive-fp-"));
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "a.ts"), "export function a(): number { return 1; }\n", "utf8");
    writeFileSync(
      path.join(root, "src", "b.ts"),
      'import { a } from "./a";\nexport function b(): number { return a() + 1; }\n',
      "utf8",
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const service = (repository: InMemoryGraphRepository): IndexService =>
    new IndexService({
      workspaceId: "derive-fp-ws",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters,
      clock: () => "2026-12-05T00:00:00.000Z",
      limits: { maxFiles: 100 },
    });

  const hasModules = (nodes: readonly { readonly kind: string }[]): boolean =>
    nodes.some((node) => node.kind === "Module");

  it("runIncrementalIndexAsync on an unchanged workspace falls back to a full run", async () => {
    const repository = new LegacyFingerprintRepository();
    const earlier = await service(repository).runIndexAsync(root);
    expect(earlier.snapshot.meta.analyzerFingerprint).not.toContain("derive=");
    repository.legacy = false;

    const upgraded = await service(repository).runIncrementalIndexAsync(root);

    expect(upgraded.published).toBe(true);
    expect(upgraded.outcome).toBe("published");
    expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
    expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(derivedLayersSegment());
    expect(upgraded.cachedFiles ?? 0).toBe(0);
    expect(hasModules(upgraded.snapshot.nodes)).toBe(true);
  });

  it("runIncrementalIndex (sync) on an unchanged workspace falls back to a full run", async () => {
    const repository = new LegacyFingerprintRepository();
    const earlier = await service(repository).runIndexAsync(root);
    repository.legacy = false;

    const upgraded = service(repository).runIncrementalIndex(root);

    expect(upgraded.published).toBe(true);
    expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
    expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(derivedLayersSegment());
    expect(hasModules(upgraded.snapshot.nodes)).toBe(true);
  });

  it("the full pipeline publishes the current segment, and the next unchanged run is a no-op again", async () => {
    const repository = new LegacyFingerprintRepository();
    await service(repository).runIndexAsync(root);
    repository.legacy = false;

    const upgraded = await service(repository).runIndexAsync(root);
    expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(derivedLayersSegment());

    const again = await service(repository).runIncrementalIndexAsync(root);
    expect(again.outcome).toBe("unchanged");
    expect(again.snapshotId).toBe(upgraded.snapshotId);
  });
});
