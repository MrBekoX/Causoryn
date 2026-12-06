import { describe, expect, it } from "vitest";

import { InMemoryGraphRepository } from "@causoryn/graph";
import type { SnapshotBuildInfo, SnapshotBuildInput } from "@causoryn/domain/ports";

import {
  ANALYZER_FINGERPRINT_SCHEMA_VERSION,
  buildAnalyzerFingerprint,
} from "../src/index.js";
import { isFingerprintCurrent } from "../src/fingerprint.js";
import {
  createContractIndexService,
  createContractWorkspace,
} from "./helpers/contract-workspace.js";

/**
 * WP7b: the contract layer is derived at index time, so a snapshot written by a build without
 * it must never be reused. The layer is named in a sorted-token `derive=` segment (`contracts1`;
 * the module layer adds its own token to the same segment). The schema version stays `fp4`:
 * it has not been released yet, so no bump is needed.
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
  it("keeps the fp4 schema version and ends with a sorted derive segment naming contracts1", () => {
    const fingerprint = buildAnalyzerFingerprint(TS_ONLY);
    expect(ANALYZER_FINGERPRINT_SCHEMA_VERSION).toBe("fp4");
    expect(fingerprint.startsWith("fp4|ts-adapter@0.1.0|")).toBe(true);
    const tokens = deriveTokens(fingerprint);
    expect(tokens).toContain("contracts1");
    expect([...tokens].sort()).toEqual(tokens);
    expect(fingerprint.split("|").at(-1)).toBe(`derive=${tokens.join("+")}`);
  });

  it("is present even when no language adapter ran (spec-only workspace)", () => {
    const fingerprint = buildAnalyzerFingerprint({ typescript: null, csharp: null });
    expect(fingerprint.split("|")[0]).toBe("fp4");
    expect(deriveTokens(fingerprint)).toContain("contracts1");
  });

  it("is stable: the same input gives the same fingerprint", () => {
    expect(buildAnalyzerFingerprint(TS_ONLY)).toBe(buildAnalyzerFingerprint(TS_ONLY));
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

  it("still ignores run-state segments next to the derive segment", () => {
    const withRunState = current.replace("ts-adapter@0.1.0", "ts-adapter@0.1.0|pystate=ready");
    const withOtherRunState = current.replace("ts-adapter@0.1.0", "ts-adapter@0.1.0|pystate=worker-unavailable");
    expect(isFingerprintCurrent(withRunState, withOtherRunState)).toBe(true);
  });
});

/** Repository that records builds without the derive segment: the shape of a pre-contracts index. */
class PreContractsRepository extends InMemoryGraphRepository {
  stripDerive = true;
  override beginBuild(input: SnapshotBuildInput): SnapshotBuildInfo {
    const analyzerFingerprint = this.stripDerive
      ? input.analyzerFingerprint
          .split("|")
          .filter((part) => !part.startsWith("derive="))
          .join("|")
      : input.analyzerFingerprint;
    return super.beginBuild({ ...input, analyzerFingerprint });
  }
}

describe("a snapshot written before the contract layer is replaced, never reused", () => {
  it("runIncrementalIndexAsync on an unchanged workspace publishes a new snapshot with the derive token", async () => {
    const workspace = createContractWorkspace();
    try {
      const repository = new PreContractsRepository();
      const service = createContractIndexService(workspace.root, repository);
      const earlier = await service.runIndexAsync(workspace.root);
      expect(earlier.snapshot.meta.analyzerFingerprint).not.toContain("derive=");

      repository.stripDerive = false;
      const upgraded = await service.runIncrementalIndexAsync(workspace.root);
      expect(upgraded.outcome).toBe("published");
      expect(upgraded.reused).not.toBe(true);
      expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
      expect(deriveTokens(upgraded.snapshot.meta.analyzerFingerprint)).toContain("contracts1");
    } finally {
      workspace.dispose();
    }
  });

  it("runIncrementalIndex (sync) also replaces it", async () => {
    const workspace = createContractWorkspace();
    try {
      const repository = new PreContractsRepository();
      const service = createContractIndexService(workspace.root, repository);
      const earlier = await service.runIndexAsync(workspace.root);
      repository.stripDerive = false;
      const upgraded = service.runIncrementalIndex(workspace.root);
      expect(upgraded.published).toBe(true);
      expect(upgraded.snapshotId).not.toBe(earlier.snapshotId);
      expect(deriveTokens(upgraded.snapshot.meta.analyzerFingerprint)).toContain("contracts1");
    } finally {
      workspace.dispose();
    }
  });
});
