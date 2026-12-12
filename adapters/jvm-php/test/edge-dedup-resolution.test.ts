/**
 * Unit tests for JVM/PHP ResponseBuilder edge deduplication across resolutions (NEW-01b).
 *
 * Domain `edgeId` hashes `(workspaceId, kind, from, to)` without `resolution`.
 * `ResponseBuilder.addEdge` must key by `(kind, from, to)`, upgrade to the highest
 * resolution rank (`unresolved < heuristic < verified`), clear `ambiguity` when
 * upgraded without ambiguity, copy and byte-charge ambiguity deltas, and merge all
 * distinct evidence records.
 */
import { describe, expect, it } from "vitest";
import { canonical, ResponseBuilder, type EdgeFact, type NodeRef } from "../src/worker/facts.js";

const HASH = "a".repeat(64);

const FILE_A: NodeRef = { kind: "File", qualifiedName: "src/A.java", relativePath: "src/A.java" };
const FILE_B: NodeRef = { kind: "File", qualifiedName: "src/B.java", relativePath: "src/B.java" };
const METHOD_A: NodeRef = { kind: "Method", qualifiedName: "pkg.A.run", relativePath: "src/A.java" };
const METHOD_B: NodeRef = { kind: "Method", qualifiedName: "pkg.B.exec", relativePath: "src/B.java" };

function createBuilder(maxResponseBytes?: number): ResponseBuilder {
  const builder = new ResponseBuilder({
    language: "java",
    analyzerId: "java-worker",
    analyzerVersion: "0.1.0",
    routeDetection: "spring-annotation",
    unsupportedConstructs: ["reflection"],
    ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
  });
  builder.addFileNode("src/A.java", HASH);
  builder.addFileNode("src/B.java", HASH);
  builder.addNode({ kind: "Method", qualifiedName: "pkg.A.run", relativePath: "src/A.java" });
  builder.addNode({ kind: "Method", qualifiedName: "pkg.B.exec", relativePath: "src/B.java" });
  return builder;
}

function edgeFact(overrides: Partial<EdgeFact>): EdgeFact {
  return {
    kind: "CALLS",
    from: METHOD_A,
    to: METHOD_B,
    resolution: "verified",
    evidenceKind: "ast-span",
    path: "src/A.java",
    sourceHash: HASH,
    startLine: 10,
    endLine: 10,
    rationale: "call site",
    ...overrides,
  };
}

describe("ResponseBuilder edge deduplication across resolutions (NEW-01b)", () => {
  it("upgrades heuristic (+ambiguity) then verified to one verified edge without ambiguity and merges evidence", () => {
    const builder = createBuilder();
    builder.addEdge(
      edgeFact({
        resolution: "heuristic",
        startLine: 10,
        endLine: 10,
        rationale: "overloaded dispatch (heuristic)",
        ambiguity: { candidates: ["pkg.B.exec", "pkg.C.exec"], reason: "multiple overrides" },
      }),
    );
    builder.addEdge(
      edgeFact({
        resolution: "verified",
        startLine: 20,
        endLine: 20,
        rationale: "direct call (verified)",
      }),
    );

    const response = builder.build("req-1", undefined);
    expect(response.edges).toHaveLength(1);
    const edge = response.edges[0]!;
    expect(edge.resolution).toBe("verified");
    expect(edge.ambiguity).toBeUndefined();
    expect("ambiguity" in edge).toBe(false);
    expect(edge.evidence).toHaveLength(2);
    expect(edge.evidence.map((e) => e.span.startLine)).toEqual([10, 20]);
    expect(response.evidence).toHaveLength(2);
    expect(response.coverageRatio).toBe(1);
  });

  it("keeps verified when heuristic (+ambiguity) arrives later and merges evidence", () => {
    const builder = createBuilder();
    builder.addEdge(
      edgeFact({
        resolution: "verified",
        startLine: 10,
        endLine: 10,
        rationale: "direct call (verified)",
      }),
    );
    builder.addEdge(
      edgeFact({
        resolution: "heuristic",
        startLine: 20,
        endLine: 20,
        rationale: "overloaded dispatch (heuristic)",
        ambiguity: { candidates: ["pkg.B.exec", "pkg.C.exec"], reason: "multiple overrides" },
      }),
    );

    const response = builder.build("req-2", undefined);
    expect(response.edges).toHaveLength(1);
    const edge = response.edges[0]!;
    expect(edge.resolution).toBe("verified");
    expect(edge.ambiguity).toBeUndefined();
    expect("ambiguity" in edge).toBe(false);
    expect(edge.evidence).toHaveLength(2);
    expect(edge.evidence.map((e) => e.span.startLine)).toEqual([10, 20]);
    expect(response.coverageRatio).toBe(1);
  });

  it("upgrades unresolved then heuristic (+ambiguity), copies ambiguity, and merges evidence", () => {
    const builder = createBuilder();
    builder.addEdge(
      edgeFact({
        kind: "IMPORTS",
        from: FILE_A,
        to: FILE_B,
        resolution: "unresolved",
        startLine: 1,
        endLine: 1,
        rationale: "unresolved import",
      }),
    );
    const inputCandidates = ["src/B.java", "src/Alt.java"];
    builder.addEdge(
      edgeFact({
        kind: "IMPORTS",
        from: FILE_A,
        to: FILE_B,
        resolution: "heuristic",
        startLine: 5,
        endLine: 5,
        rationale: "conditional import (heuristic)",
        ambiguity: { candidates: inputCandidates, reason: "conditional guard" },
      }),
    );
    inputCandidates.push("mutated-after-call");

    const response = builder.build("req-3", undefined);
    expect(response.edges).toHaveLength(1);
    const edge = response.edges[0]!;
    expect(edge.resolution).toBe("heuristic");
    expect(edge.ambiguity).toEqual({
      candidates: ["src/B.java", "src/Alt.java"],
      reason: "conditional guard",
    });
    expect(edge.evidence).toHaveLength(2);
    expect(edge.evidence.map((e) => e.span.startLine)).toEqual([1, 5]);
    expect(response.coverageRatio).toBe(0);
  });

  it("upgrades unresolved to verified and keeps heuristic over unresolved", () => {
    const builder = createBuilder();
    builder.addEdge(
      edgeFact({
        kind: "IMPORTS",
        from: FILE_A,
        to: FILE_B,
        resolution: "unresolved",
        startLine: 1,
        endLine: 1,
        rationale: "unresolved import",
      }),
    );
    builder.addEdge(
      edgeFact({
        kind: "IMPORTS",
        from: FILE_A,
        to: FILE_B,
        resolution: "verified",
        startLine: 2,
        endLine: 2,
        rationale: "verified import",
      }),
    );
    builder.addEdge(
      edgeFact({
        kind: "CALLS",
        from: METHOD_A,
        to: METHOD_B,
        resolution: "heuristic",
        startLine: 11,
        endLine: 11,
        rationale: "heuristic call",
        ambiguity: { candidates: ["pkg.B.exec"], reason: "dynamic receiver" },
      }),
    );
    builder.addEdge(
      edgeFact({
        kind: "CALLS",
        from: METHOD_A,
        to: METHOD_B,
        resolution: "unresolved",
        startLine: 12,
        endLine: 12,
        rationale: "unresolved call",
      }),
    );

    const response = builder.build("req-4", undefined);
    expect(response.edges).toHaveLength(2);
    const callEdge = response.edges.find((e) => e.kind === "CALLS")!;
    const importEdge = response.edges.find((e) => e.kind === "IMPORTS")!;

    expect(importEdge.resolution).toBe("verified");
    expect(importEdge.ambiguity).toBeUndefined();
    expect(importEdge.evidence).toHaveLength(2);

    expect(callEdge.resolution).toBe("heuristic");
    expect(callEdge.ambiguity).toEqual({ candidates: ["pkg.B.exec"], reason: "dynamic receiver" });
    expect(callEdge.evidence).toHaveLength(2);
  });

  it("deduplicates identical evidence when upgrading resolution", () => {
    const builder = createBuilder();
    builder.addEdge(
      edgeFact({
        resolution: "heuristic",
        startLine: 10,
        endLine: 10,
        rationale: "same evidence",
        ambiguity: { candidates: ["pkg.B.exec"], reason: "tentative" },
      }),
    );
    builder.addEdge(
      edgeFact({
        resolution: "verified",
        startLine: 10,
        endLine: 10,
        rationale: "same evidence",
      }),
    );

    const response = builder.build("req-5", undefined);
    expect(response.edges).toHaveLength(1);
    expect(response.edges[0]?.resolution).toBe("verified");
    expect(response.edges[0]?.ambiguity).toBeUndefined();
    expect(response.edges[0]?.evidence).toHaveLength(1);
  });

  it("skips ambiguity-expanding upgrade when the response byte budget cannot admit the delta", () => {
    const initialFact = edgeFact({
      resolution: "unresolved",
      startLine: 1,
      endLine: 1,
      rationale: "initial",
    });
    // Size the budget generously enough for the 4 nodes + initial edge, but too small for a 4000-byte ambiguity.
    const builder = createBuilder(2_500);
    builder.addEdge(initialFact);
    expect(builder.isTruncated).toBe(false);

    builder.addEdge(
      edgeFact({
        resolution: "heuristic",
        startLine: 2,
        endLine: 2,
        rationale: "upgrade",
        ambiguity: {
          candidates: ["pkg.B.exec"],
          reason: "x".repeat(4_000),
        },
      }),
    );

    expect(builder.isTruncated).toBe(true);
    const response = builder.build("req-6", undefined);
    expect(response.edges).toHaveLength(1);
    expect(response.edges[0]?.resolution).toBe("unresolved");
    expect(response.edges[0]?.ambiguity).toBeUndefined();
    expect(response.edges[0]?.evidence).toHaveLength(1);
  });

  it("keeps distinct edge kinds between the same endpoints separate", () => {
    const builder = createBuilder();
    builder.addEdge(edgeFact({ kind: "CALLS", resolution: "heuristic", startLine: 10, endLine: 10, rationale: "call" }));
    builder.addEdge(edgeFact({ kind: "TESTS", resolution: "heuristic", startLine: 10, endLine: 10, rationale: "test" }));
    builder.addEdge(edgeFact({ kind: "CALLS", resolution: "verified", startLine: 11, endLine: 11, rationale: "call-v" }));

    const response = builder.build("req-7", undefined);
    expect(response.edges).toHaveLength(2);
    expect(response.edges.find((e) => e.kind === "CALLS")?.resolution).toBe("verified");
    expect(response.edges.find((e) => e.kind === "TESTS")?.resolution).toBe("heuristic");
  });

  /** Exact `maxResponseBytes` at which `setup` completes with zero bytes left and `isTruncated === false`. */
  function findExactBudget(setup: (builder: ResponseBuilder) => void): number {
    let low = 0;
    let high = 32_768;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const probe = createBuilder(mid);
      setup(probe);
      if (probe.isTruncated) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function evidenceChargeBytes(fact: EdgeFact): number {
    const record = {
      kind: fact.evidenceKind,
      span: { relativePath: fact.path, startLine: fact.startLine, endLine: fact.endLine, sourceHash: fact.sourceHash },
      analyzerId: "java-worker",
      analyzerVersion: "0.1.0",
      rationale: fact.rationale,
    };
    return 2 * (Buffer.byteLength(canonical(record), "utf8") + 1);
  }

  it("rejects resolution upgrade without mutation once budget truncation is already sticky", () => {
    const initial = edgeFact({
      resolution: "heuristic",
      startLine: 10,
      endLine: 10,
      rationale: "guarded call",
      ambiguity: { candidates: ["pkg.B.exec"], reason: "conditional" },
    });
    const baseBytes = findExactBudget((b) => b.addEdge(initial));
    const builder = createBuilder(baseBytes);
    builder.addEdge(initial);
    expect(builder.isTruncated).toBe(false);

    builder.addWarning("trigger sticky budget cut");
    expect(builder.isTruncated).toBe(true);

    // Neither a verified edge with new evidence nor one with duplicate evidence may mutate the edge.
    builder.addEdge(edgeFact({ resolution: "verified", startLine: 20, endLine: 20, rationale: "direct call" }));
    builder.addEdge(edgeFact({ resolution: "verified", startLine: 10, endLine: 10, rationale: "guarded call" }));

    const response = builder.build("req-8", undefined);
    expect(response.edges).toHaveLength(1);
    const edge = response.edges[0]!;
    expect(edge.resolution).toBe("heuristic");
    expect(edge.ambiguity).toEqual({ candidates: ["pkg.B.exec"], reason: "conditional" });
    expect(edge.evidence).toHaveLength(1);
    expect(edge.evidence[0]?.span.startLine).toBe(10);
  });

  it("keeps upgrade and evidence append atomic on a tight budget", () => {
    const heuristicInitial = edgeFact({
      resolution: "heuristic",
      startLine: 10,
      endLine: 10,
      rationale: "heuristic call",
      ambiguity: { candidates: ["pkg.B.exec"], reason: "conditional" },
    });
    const verifiedUpgrade = edgeFact({
      resolution: "verified",
      startLine: 20,
      endLine: 20,
      rationale: "verified call",
    });
    const baseHeuristic = findExactBudget((b) => b.addEdge(heuristicInitial));
    const ev2Cost = evidenceChargeBytes(verifiedUpgrade);

    // 1 byte short for incoming verified evidence -> no mutation at all.
    const shortBuilder = createBuilder(baseHeuristic + ev2Cost - 1);
    shortBuilder.addEdge(heuristicInitial);
    expect(shortBuilder.isTruncated).toBe(false);
    shortBuilder.addEdge(verifiedUpgrade);
    expect(shortBuilder.isTruncated).toBe(true);
    const shortEdge = shortBuilder.build("req-9a", undefined).edges[0]!;
    expect(shortEdge.resolution).toBe("heuristic");
    expect(shortEdge.ambiguity).toEqual({ candidates: ["pkg.B.exec"], reason: "conditional" });
    expect(shortEdge.evidence).toHaveLength(1);

    // Exact bytes for incoming verified evidence -> both upgrade and evidence commit together.
    const exactBuilder = createBuilder(baseHeuristic + ev2Cost);
    exactBuilder.addEdge(heuristicInitial);
    exactBuilder.addEdge(verifiedUpgrade);
    expect(exactBuilder.isTruncated).toBe(false);
    const exactEdge = exactBuilder.build("req-9b", undefined).edges[0]!;
    expect(exactEdge.resolution).toBe("verified");
    expect("ambiguity" in exactEdge).toBe(false);
    expect(exactEdge.evidence).toHaveLength(2);

    // unresolved -> heuristic(+ambiguity) with new evidence when ambiguity fits alone but combined total does not.
    const unresolvedInitial = edgeFact({ resolution: "unresolved", startLine: 1, endLine: 1, rationale: "init" });
    const amb = { candidates: ["pkg.B.exec"], reason: "conditional guard" };
    const heuristicUpgrade = edgeFact({
      resolution: "heuristic",
      startLine: 2,
      endLine: 2,
      rationale: "guarded",
      ambiguity: amb,
    });
    const baseUnresolved = findExactBudget((b) => b.addEdge(unresolvedInitial));
    const ambDelta = Buffer.byteLength(',"ambiguity":', "utf8") + Buffer.byteLength(canonical(amb), "utf8");
    const atomicBuilder = createBuilder(baseUnresolved + ambDelta + 10);
    atomicBuilder.addEdge(unresolvedInitial);
    atomicBuilder.addEdge(heuristicUpgrade);
    expect(atomicBuilder.isTruncated).toBe(true);
    const atomicEdge = atomicBuilder.build("req-9c", undefined).edges[0]!;
    expect(atomicEdge.resolution).toBe("unresolved");
    expect("ambiguity" in atomicEdge).toBe(false);
    expect(atomicEdge.evidence).toHaveLength(1);
  });

  it("accounts for the 13-byte ambiguity JSON key wrapper when adding a new ambiguity field", () => {
    const unresolvedNoAmb = edgeFact({ resolution: "unresolved", startLine: 1, endLine: 1, rationale: "same" });
    const oldAmb = { candidates: ["pkg.B.exec"], reason: "r1" };
    const newAmb = { candidates: ["pkg.B.exec"], reason: "longer reason value" };
    const newAmbBytes = Buffer.byteLength(canonical(newAmb), "utf8");
    const replaceDelta = newAmbBytes - Buffer.byteLength(canonical(oldAmb), "utf8");
    const baseNoAmb = findExactBudget((b) => b.addEdge(unresolvedNoAmb));

    // No ambiguity before + duplicate evidence: +12 bytes fails, +13 bytes succeeds.
    const shortWrapper = createBuilder(baseNoAmb + newAmbBytes + 12);
    shortWrapper.addEdge(unresolvedNoAmb);
    shortWrapper.addEdge(
      edgeFact({ resolution: "heuristic", startLine: 1, endLine: 1, rationale: "same", ambiguity: newAmb }),
    );
    expect(shortWrapper.isTruncated).toBe(true);
    const shortEdge = shortWrapper.build("req-10a", undefined).edges[0]!;
    expect(shortEdge.resolution).toBe("unresolved");
    expect("ambiguity" in shortEdge).toBe(false);

    const exactWrapper = createBuilder(baseNoAmb + newAmbBytes + 13);
    exactWrapper.addEdge(unresolvedNoAmb);
    exactWrapper.addEdge(
      edgeFact({ resolution: "heuristic", startLine: 1, endLine: 1, rationale: "same", ambiguity: newAmb }),
    );
    expect(exactWrapper.isTruncated).toBe(false);
    const exactEdge = exactWrapper.build("req-10b", undefined).edges[0]!;
    expect(exactEdge.resolution).toBe("heuristic");
    expect(exactEdge.ambiguity).toEqual(newAmb);
    expect(exactEdge.evidence).toHaveLength(1);

    // Existing ambiguity before + duplicate evidence: charges only size diff (no extra 13 bytes).
    const unresolvedWithAmb = edgeFact({
      resolution: "unresolved",
      startLine: 1,
      endLine: 1,
      rationale: "same",
      ambiguity: oldAmb,
    });
    const baseWithAmb = findExactBudget((b) => b.addEdge(unresolvedWithAmb));
    const replaceBuilder = createBuilder(baseWithAmb + replaceDelta);
    replaceBuilder.addEdge(unresolvedWithAmb);
    replaceBuilder.addEdge(
      edgeFact({ resolution: "heuristic", startLine: 1, endLine: 1, rationale: "same", ambiguity: newAmb }),
    );
    expect(replaceBuilder.isTruncated).toBe(false);
    expect(replaceBuilder.build("req-10c", undefined).edges[0]?.ambiguity).toEqual(newAmb);

    // Duplicate-evidence zero-charge upgrade succeeds at 0 remaining bytes when not truncated.
    const heuristicWithAmb = edgeFact({
      resolution: "heuristic",
      startLine: 1,
      endLine: 1,
      rationale: "same",
      ambiguity: newAmb,
    });
    const baseZero = findExactBudget((b) => b.addEdge(heuristicWithAmb));
    const zeroBuilder = createBuilder(baseZero);
    zeroBuilder.addEdge(heuristicWithAmb);
    zeroBuilder.addEdge(edgeFact({ resolution: "verified", startLine: 1, endLine: 1, rationale: "same" }));
    expect(zeroBuilder.isTruncated).toBe(false);
    const zeroEdge = zeroBuilder.build("req-10d", undefined).edges[0]!;
    expect(zeroEdge.resolution).toBe("verified");
    expect("ambiguity" in zeroEdge).toBe(false);
    expect(zeroEdge.evidence).toHaveLength(1);
  });
});
