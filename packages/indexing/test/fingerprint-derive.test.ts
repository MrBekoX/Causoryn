import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import type { SnapshotBuildInput } from "@causoryn/domain/ports";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ANALYZER_FINGERPRINT_SCHEMA_VERSION,
  IndexService,
  buildAnalyzerFingerprint,
} from "../src/index.js";
import { DERIVED_LAYER_TOKENS, derivedLayersSegment, isFingerprintCurrent } from "../src/fingerprint.js";
import {
  createContractIndexService,
  createContractWorkspace,
} from "./helpers/contract-workspace.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * The derived layers (the contract layer, WP7b, and the Package/Module layer, WP7a) are built at
 * index time, so a snapshot written by a build without one of them must never be reused. They are
 * named in ONE sorted-token `derive=` segment (`derive=contracts2+modules2`, always last). The
 * schema version stays `fp4`: neither layer has been released yet, so no bump is needed.
 */

const TS_ONLY = {
  typescript: { analyzerId: "ts-adapter", version: "0.1.0" },
  csharp: null,
} as const;

function deriveTokens(fingerprint: string): string[] {
  const segment = fingerprint.split("|").find((part) => part.startsWith("derive="));
  expect(segment, `derive segment in ${fingerprint}`).toBeDefined();
  return (segment as string).slice("derive=".length).split("+");
}

describe("analyzer fingerprint derive segment", () => {
  it("keeps the fp4 schema version and ends with a sorted derive segment naming both layers", () => {
    const fingerprint = buildAnalyzerFingerprint(TS_ONLY);
    expect(ANALYZER_FINGERPRINT_SCHEMA_VERSION).toBe("fp4");
    expect(fingerprint.startsWith("fp4|ts-adapter@0.1.0|")).toBe(true);
    const tokens = deriveTokens(fingerprint);
    expect(tokens).toContain("contracts2");
    expect(tokens).toContain("modules2");
    expect(tokens).toEqual(["contracts2", "modules2"]);
    expect([...tokens].sort()).toEqual(tokens);
    expect(fingerprint.split("|").at(-1)).toBe(`derive=${tokens.join("+")}`);
  });

  it("is present even when no language adapter ran (spec-only workspace)", () => {
    const fingerprint = buildAnalyzerFingerprint({ typescript: null, csharp: null });
    expect(fingerprint.split("|")[0]).toBe("fp4");
    expect(deriveTokens(fingerprint)).toContain("contracts2");
    expect(deriveTokens(fingerprint)).toContain("modules2");
  });

  it("is stable: the same input gives the same fingerprint", () => {
    expect(buildAnalyzerFingerprint(TS_ONLY)).toBe(buildAnalyzerFingerprint(TS_ONLY));
  });
});

describe("derived-layers fingerprint segment", () => {
  it("lists the derived layers as one sorted, plus-joined segment", () => {
    expect(DERIVED_LAYER_TOKENS).toContain("modules2");
    expect(DERIVED_LAYER_TOKENS).toContain("contracts2");
    expect([...DERIVED_LAYER_TOKENS]).toEqual([...DERIVED_LAYER_TOKENS].sort());
    expect(derivedLayersSegment()).toBe(`derive=${[...DERIVED_LAYER_TOKENS].sort().join("+")}`);
    expect(derivedLayersSegment()).toBe("derive=contracts2+modules2");
    expect(derivedLayersSegment(["modules2", "contracts2"])).toBe("derive=contracts2+modules2");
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

describe("isFingerprintCurrent compares the derive segment", () => {
  const current = buildAnalyzerFingerprint(TS_ONLY);

  it("accepts the current build", () => {
    expect(isFingerprintCurrent(current, current)).toBe(true);
  });

  it("rejects a snapshot written before the contract layer (no derive segment)", () => {
    const older = current
      .split("|")
      .filter((part) => !part.startsWith("derive="))
      .join("|");
    expect(older.startsWith("fp4|")).toBe(true);
    expect(isFingerprintCurrent(older, current)).toBe(false);
  });

  it("rejects a snapshot written with another set of derived layers", () => {
    const tokens = deriveTokens(current);
    const other = current.replace(/derive=.*$/u, `derive=${[...tokens, "extra9"].sort().join("+")}`);
    expect(isFingerprintCurrent(other, current)).toBe(false);
    expect(isFingerprintCurrent(current, other)).toBe(false);
  });

  it("rejects a snapshot written by the previous contract layer (contracts1, before adapter endpoints)", () => {
    const previous = current.replace("contracts2", "contracts1");
    expect(previous).not.toBe(current);
    expect(isFingerprintCurrent(previous, current)).toBe(false);
    expect(isFingerprintCurrent(current, previous)).toBe(false);
  });

  it("rejects a snapshot written with only one of the two layers (a build that had just one of them)", () => {
    for (const only of ["contracts2", "modules2"]) {
      const partial = current.replace(/derive=.*$/u, `derive=${only}`);
      expect(isFingerprintCurrent(partial, current)).toBe(false);
      expect(isFingerprintCurrent(current, partial)).toBe(false);
    }
  });

  it("still ignores run-state segments next to the derive segment", () => {
    const withRunState = current.replace("ts-adapter@0.1.0", "ts-adapter@0.1.0|pystate=ready");
    const withOtherRunState = current.replace("ts-adapter@0.1.0", "ts-adapter@0.1.0|pystate=worker-unavailable");
    expect(isFingerprintCurrent(withRunState, withOtherRunState)).toBe(true);
  });
});

/** Repository that records builds without the derived-layers segment: an index written before the layers. */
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

describe("a snapshot written before the contract layer is replaced, never reused", () => {
  it("runIncrementalIndexAsync on an unchanged workspace publishes a new snapshot with the derive token", async () => {
    const workspace = createContractWorkspace();
    try {
      const repository = new LegacyFingerprintRepository();
      const service = createContractIndexService(workspace.root, repository);
      const earlier = await service.runIndexAsync(workspace.root);
      expect(earlier.snapshot.meta.analyzerFingerprint).not.toContain("derive=");

      repository.legacy = false;
      const upgraded = await service.runIncrementalIndexAsync(workspace.root);
      expect(upgraded.outcome).toBe("published");
      expect(upgraded.reused).not.toBe(true);
      expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
      expect(deriveTokens(upgraded.snapshot.meta.analyzerFingerprint)).toContain("contracts2");
      expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(derivedLayersSegment());
    } finally {
      workspace.dispose();
    }
  });

  it("runIncrementalIndex (sync) also replaces it", async () => {
    const workspace = createContractWorkspace();
    try {
      const repository = new LegacyFingerprintRepository();
      const service = createContractIndexService(workspace.root, repository);
      const earlier = await service.runIndexAsync(workspace.root);
      repository.legacy = false;
      const upgraded = service.runIncrementalIndex(workspace.root);
      expect(upgraded.published).toBe(true);
      expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
      expect(deriveTokens(upgraded.snapshot.meta.analyzerFingerprint)).toContain("contracts2");
      expect(upgraded.snapshot.meta.analyzerFingerprint).toContain(derivedLayersSegment());
    } finally {
      workspace.dispose();
    }
  });
});

/** Repository that records builds under the previous contract layer token: an index written by `contracts1`. */
class PreviousContractLayerRepository extends InMemoryGraphRepository {
  previous = true;

  override beginBuild(input: SnapshotBuildInput): ReturnType<InMemoryGraphRepository["beginBuild"]> {
    const fingerprint = this.previous
      ? input.analyzerFingerprint.replace("contracts2", "contracts1")
      : input.analyzerFingerprint;
    return super.beginBuild({ ...input, analyzerFingerprint: fingerprint });
  }
}

describe("a snapshot written by the previous contract layer (contracts1) is re-indexed", () => {
  it("runIncrementalIndexAsync on an unchanged workspace publishes a new snapshot under contracts2", async () => {
    const workspace = createContractWorkspace();
    try {
      const repository = new PreviousContractLayerRepository();
      const service = createContractIndexService(workspace.root, repository);
      const earlier = await service.runIndexAsync(workspace.root);
      expect(deriveTokens(earlier.snapshot.meta.analyzerFingerprint)).toContain("contracts1");

      repository.previous = false;
      const upgraded = await service.runIncrementalIndexAsync(workspace.root);
      expect(upgraded.outcome).toBe("published");
      expect(upgraded.reused).not.toBe(true);
      expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
      expect(deriveTokens(upgraded.snapshot.meta.analyzerFingerprint)).toEqual(["contracts2", "modules2"]);
    } finally {
      workspace.dispose();
    }
  });

  it("an incremental run with a changed file also re-analyses everything instead of reusing the old facts", async () => {
    const workspace = createContractWorkspace();
    try {
      const repository = new PreviousContractLayerRepository();
      const service = createContractIndexService(workspace.root, repository);
      const earlier = await service.runIndexAsync(workspace.root);
      repository.previous = false;
      workspace.write("src/extra.ts", "export function extra(): number { return 2; }\n");
      const upgraded = await service.runIncrementalIndexAsync(workspace.root, ["src/extra.ts"]);
      expect(upgraded.outcome).toBe("published");
      expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
      expect(upgraded.cachedFiles ?? 0).toBe(0);
      expect(deriveTokens(upgraded.snapshot.meta.analyzerFingerprint)).toContain("contracts2");
    } finally {
      workspace.dispose();
    }
  });
});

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
