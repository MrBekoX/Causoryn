import { describe, expect, it } from "vitest";

import type { SnapshotGraph } from "@causoryn/domain";

import { loadContractInputs } from "../src/tools/verify/contract-inputs.js";
import {
  SERVICE_PATH,
  SERVICE_TS,
  git,
  openApiFor,
  registerFixtureCleanup,
  setup,
} from "./support/verify-contracts-fixture.js";

/**
 * The edges of a snapshot are indexed ONCE per snapshot, however many spec files
 * changed. Each spec of the run takes its own slice (`compareSpec` still runs one drift call per spec file, so
 * two specs that share a route are never paired).
 */

registerFixtureCleanup();

/** A snapshot that counts how many times its `edges` array is read. */
function counting(snapshot: SnapshotGraph): { readonly view: SnapshotGraph; readonly reads: () => number } {
  let reads = 0;
  const view = new Proxy(snapshot, {
    get(target, property, receiver) {
      if (property === "edges") reads += 1;
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  return { view, reads: () => reads };
}

/** The same snapshot with every contract node's spec hash changed: every spec file counts as changed. */
function withEveryContractRehashed(snapshot: SnapshotGraph): SnapshotGraph {
  return {
    ...snapshot,
    nodes: snapshot.nodes.map((node) =>
      node.location === undefined || !/Contract$/u.test(node.kind)
        ? node
        : { ...node, location: { ...node.location, sourceHash: `${node.location.sourceHash}-changed` } },
    ),
  };
}

describe("the edge index is built once per snapshot", () => {
  it("six changed specs read the edges of each snapshot once, not once per spec", async () => {
    const files: Record<string, string> = { [SERVICE_PATH]: SERVICE_TS };
    for (const family of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) {
      files[`specs/${family}.yaml`] = openApiFor(family);
    }
    const fixture = setup("edge-once", files);
    const base = fixture.context.repository.getSnapshot(fixture.baseSnapshotId)?.snapshot;
    expect(base).toBeDefined();
    if (base === undefined) return;
    const baseView = counting(base);
    const targetView = counting(withEveryContractRehashed(base));

    const inputs = await loadContractInputs({
      deps: fixture.context,
      canonicalRoot: fixture.root,
      baseSnapshot: baseView.view,
      targetSnapshot: targetView.view,
      projection: { diagnostics: [], fileHashes: new Map() },
      trustedBaseRef: "HEAD",
      explicitBaseRef: false,
      trustedCommit: git(fixture.root, ["rev-parse", "HEAD"]),
    });

    expect(inputs.contractSpecs).toHaveLength(6);
    expect(inputs.contractSpecs?.every((entry) => entry.classification === "classified")).toBe(true);
    expect(baseView.reads()).toBe(1);
    expect(targetView.reads()).toBe(1);
  }, 120_000);

  it("no changed spec reads the edges at all", async () => {
    const fixture = setup("edge-none", { [SERVICE_PATH]: SERVICE_TS, "specs/alpha.yaml": openApiFor("alpha") });
    const base = fixture.context.repository.getSnapshot(fixture.baseSnapshotId)?.snapshot;
    if (base === undefined) throw new Error("the base snapshot is missing");
    const baseView = counting(base);
    const targetView = counting(base);

    const inputs = await loadContractInputs({
      deps: fixture.context,
      canonicalRoot: fixture.root,
      baseSnapshot: baseView.view,
      targetSnapshot: targetView.view,
      projection: { diagnostics: [], fileHashes: new Map() },
      trustedBaseRef: "HEAD",
      explicitBaseRef: false,
      trustedCommit: git(fixture.root, ["rev-parse", "HEAD"]),
    });

    expect(inputs.contractSpecs).toEqual([]);
    expect(baseView.reads()).toBe(0);
    expect(targetView.reads()).toBe(0);
  }, 120_000);
});
