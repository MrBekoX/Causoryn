import {
  createSnapshot,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
} from "@causoryn/domain";
import { describe, expect, it } from "vitest";

import { changedSpecPaths, contractEdgeIndex } from "../src/tools/verify/contract-snapshot-view.js";

/**
 * The pure reads behind the contracts check of verify_change: which spec files changed between two
 * snapshots, and which edges become drift-engine candidates. (The "has a contract index" check is
 * read by `hasContractLayer` in @causoryn/indexing and tested there, in contract-layer-marker.test.ts.)
 */

function snapshot(
  fingerprint: string,
  nodes: readonly SnapshotNodeInput[],
  edges: readonly SnapshotEdgeInput[] = [],
): SnapshotGraph {
  return createSnapshot({
    workspaceId: "ws_view",
    revision: { id: "rev", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: fingerprint,
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes,
    edges,
  });
}

function contract(
  name: string,
  specPath: string,
  hash: string,
  sourceKind: string,
  kind: "ApiContract" | "EventContract" | "SchemaContract" = "ApiContract",
): SnapshotNodeInput {
  return {
    kind,
    qualifiedName: name,
    relativePath: specPath,
    location: { relativePath: specPath, startLine: 1, endLine: 4, sourceHash: hash },
    attributes: { sourceKind },
  };
}

const HANDLER = { kind: "Function", qualifiedName: "register", relativePath: "src/api.ts" } as const;
const handlerNode: SnapshotNodeInput = {
  ...HANDLER,
  language: "typescript",
  location: { relativePath: "src/api.ts", startLine: 1, endLine: 3, sourceHash: "h" },
};

function edge(
  kind: "PRODUCES_CONTRACT" | "CONSUMES_CONTRACT",
  to: { name: string; path: string; kind?: "ApiContract" | "EventContract" | "SchemaContract" },
  resolution: "verified" | "heuristic",
  withSpan: boolean,
): SnapshotEdgeInput {
  return {
    kind,
    from: HANDLER,
    to: { kind: to.kind ?? "ApiContract", qualifiedName: to.name, relativePath: to.path },
    resolution,
    evidence: [
      {
        kind: "contract-match",
        analyzerId: "fixture",
        analyzerVersion: "0.0.0",
        rationale: "fixture",
        ...(withSpan
          ? { span: { relativePath: "src/api.ts", startLine: 2, endLine: 2, sourceHash: "h" } }
          : {}),
      },
    ],
  };
}

describe("changedSpecPaths", () => {
  it("lists specs whose content hash differs or that exist on one side only, in code point order", () => {
    const base = snapshot("fp4|derive=contracts1", [
      contract("a", "specs/same.yaml", "h1", "openapi"),
      contract("b", "specs/edited.yaml", "h1", "openapi"),
      contract("c", "specs/gone.yaml", "h1", "openapi"),
    ]);
    const target = snapshot("fp4|derive=contracts1", [
      contract("a", "specs/same.yaml", "h1", "openapi"),
      contract("b", "specs/edited.yaml", "h2", "openapi"),
      contract("d", "specs/new.yaml", "h9", "openapi"),
    ]);
    expect(changedSpecPaths(base, target)).toEqual([
      { relativePath: "specs/edited.yaml", inBase: true, inTarget: true, baseHash: "h1" },
      { relativePath: "specs/gone.yaml", inBase: true, inTarget: false, baseHash: "h1" },
      { relativePath: "specs/new.yaml", inBase: false, inTarget: true },
    ]);
  });

  it("is independent of the order of the nodes", () => {
    const nodesBase = [contract("a", "b.yaml", "1", "openapi"), contract("c", "a.yaml", "1", "openapi")];
    const nodesTarget = [contract("a", "b.yaml", "2", "openapi"), contract("c", "a.yaml", "2", "openapi")];
    const forward = changedSpecPaths(snapshot("fp4|derive=contracts1", nodesBase), snapshot("fp4|derive=contracts1", nodesTarget));
    const backward = changedSpecPaths(
      snapshot("fp4|derive=contracts1", [...nodesBase].reverse()),
      snapshot("fp4|derive=contracts1", [...nodesTarget].reverse()),
    );
    expect(backward).toEqual(forward);
    expect(forward.map((entry) => entry.relativePath)).toEqual(["a.yaml", "b.yaml"]);
  });

  it("a spec that is new in the target carries no base hash; the key is absent, not undefined", () => {
    const base = snapshot("fp4|derive=contracts1", [contract("a", "specs/a.yaml", "h1", "openapi")]);
    const target = snapshot("fp4|derive=contracts1", [
      contract("a", "specs/a.yaml", "h1", "openapi"),
      contract("n", "specs/new.yaml", "h9", "openapi"),
    ]);
    const [entry] = changedSpecPaths(base, target);
    expect(entry).toEqual({ relativePath: "specs/new.yaml", inBase: false, inTarget: true });
    expect(Object.keys(entry ?? {})).not.toContain("baseHash");
  });

  it("several contracts of one spec file count as one path", () => {
    const base = snapshot("fp4|derive=contracts1", [
      contract("a", "specs/x.yaml", "1", "openapi"),
      contract("b", "specs/x.yaml", "1", "openapi"),
    ]);
    const target = snapshot("fp4|derive=contracts1", [
      contract("a", "specs/x.yaml", "2", "openapi"),
      contract("b", "specs/x.yaml", "2", "openapi"),
    ]);
    expect(changedSpecPaths(base, target)).toHaveLength(1);
  });
});

describe("contractEdgeIndex", () => {
  const nodes: SnapshotNodeInput[] = [
    handlerNode,
    contract("createOrder", "specs/api.yaml", "h", "openapi"),
    contract("order-created", "specs/events.yaml", "h", "asyncapi", "EventContract"),
    contract("orders", "db/orders.sql", "h", "sql", "SchemaContract"),
    contract("other", "specs/other.yaml", "h", "openapi"),
  ];
  const edges = [
    edge("PRODUCES_CONTRACT", { name: "createOrder", path: "specs/api.yaml" }, "verified", true),
    edge("CONSUMES_CONTRACT", { name: "createOrder", path: "specs/api.yaml" }, "heuristic", true),
    edge("PRODUCES_CONTRACT", { name: "order-created", path: "specs/events.yaml", kind: "EventContract" }, "verified", true),
    edge("CONSUMES_CONTRACT", { name: "orders", path: "db/orders.sql", kind: "SchemaContract" }, "verified", false),
    edge("PRODUCES_CONTRACT", { name: "other", path: "specs/other.yaml" }, "verified", true),
  ];
  const view = snapshot("fp4|derive=contracts1", nodes, edges);
  const idOf = (name: string): string => {
    const found = view.nodes.find((node) => node.qualifiedName === name);
    if (found === undefined) throw new Error(`no node named ${name}`);
    return found.id;
  };
  const EVIDENCE = [{ relativePath: "src/api.ts", startLine: 2, endLine: 2 }];
  const FROM = "Function|register|src/api.ts";

  it("holds, per spec path, exactly these candidates (a literal expectation for the fixture)", () => {
    const index = contractEdgeIndex(view);
    // The order inside one spec is the snapshot's edge order, which the engine does not depend on: sort by kind.
    const byKind = Object.fromEntries(
      [...index.entries()].map(([specPath, entries]) => [specPath, [...entries].sort((a, b) => (a.edgeKind < b.edgeKind ? -1 : 1))]),
    );
    expect(byKind).toEqual({
      "specs/api.yaml": [
        { edgeKind: "CONSUMES_CONTRACT", fromSymbol: FROM, toContractId: idOf("createOrder"), resolution: "heuristic", matchBasis: "name-similarity", evidence: EVIDENCE },
        { edgeKind: "PRODUCES_CONTRACT", fromSymbol: FROM, toContractId: idOf("createOrder"), resolution: "verified", matchBasis: "route", evidence: EVIDENCE },
      ],
      "specs/events.yaml": [
        { edgeKind: "PRODUCES_CONTRACT", fromSymbol: FROM, toContractId: idOf("order-created"), resolution: "verified", matchBasis: "topic-id", evidence: EVIDENCE },
      ],
      "specs/other.yaml": [
        { edgeKind: "PRODUCES_CONTRACT", fromSymbol: FROM, toContractId: idOf("other"), resolution: "verified", matchBasis: "route", evidence: EVIDENCE },
      ],
    });
  });

  it("agrees, for every spec path, with an independent filter of the snapshot edges by contract location", () => {
    const index = contractEdgeIndex(view);
    // The reference never groups: it asks, per spec path, which usable edges point at a contract of that path.
    const reference = (specPath: string) =>
      view.edges
        .filter((candidate) => candidate.kind === "PRODUCES_CONTRACT" || candidate.kind === "CONSUMES_CONTRACT")
        .filter((candidate) => view.nodes.find((node) => node.id === candidate.to)?.location?.relativePath === specPath)
        .filter((candidate) => candidate.evidenceIds.some((id) => view.evidence.find((record) => record.id === id)?.span !== undefined))
        .map((candidate) => ({ edgeKind: candidate.kind, toContractId: candidate.to, resolution: candidate.resolution }));
    for (const specPath of ["specs/api.yaml", "specs/events.yaml", "db/orders.sql", "specs/other.yaml", "specs/missing.yaml"]) {
      const fromIndex = (index.get(specPath) ?? []).map((entry) => ({
        edgeKind: entry.edgeKind,
        toContractId: entry.toContractId,
        resolution: entry.resolution,
      }));
      const order = (a: { edgeKind: string }, b: { edgeKind: string }): number => (a.edgeKind < b.edgeKind ? -1 : 1);
      expect([...fromIndex].sort(order), specPath).toEqual([...reference(specPath)].sort(order));
    }
  });

  it("labels the match basis from the spec kind and keeps heuristic edges as name-similarity", () => {
    const index = contractEdgeIndex(view);
    const all = ["specs/api.yaml", "specs/events.yaml", "db/orders.sql"].flatMap((specPath) => index.get(specPath) ?? []);
    expect(all.map((entry) => [entry.edgeKind, entry.resolution, entry.matchBasis]).sort()).toEqual(
      [
        ["CONSUMES_CONTRACT", "heuristic", "name-similarity"],
        ["PRODUCES_CONTRACT", "verified", "route"],
        ["PRODUCES_CONTRACT", "verified", "topic-id"],
      ].sort(),
    );
    for (const entry of all) {
      expect(entry.fromSymbol).toBe(FROM);
      expect(entry.evidence).toEqual(EVIDENCE);
    }
  });

  it("a sql contract edge keeps the name-exact basis when it has an evidence span", () => {
    const withSpan = snapshot("fp4|derive=contracts1", nodes, [
      edge("CONSUMES_CONTRACT", { name: "orders", path: "db/orders.sql", kind: "SchemaContract" }, "verified", true),
    ]);
    expect(contractEdgeIndex(withSpan).get("db/orders.sql")?.map((entry) => entry.matchBasis)).toEqual(["name-exact"]);
  });

  it("only groups an edge under the spec path of the contract it points at", () => {
    const only = snapshot("fp4|derive=contracts1", nodes, [
      edge("PRODUCES_CONTRACT", { name: "other", path: "specs/other.yaml" }, "verified", true),
    ]);
    const index = contractEdgeIndex(only);
    expect(index.get("specs/api.yaml")).toBeUndefined();
    expect(index.get("specs/other.yaml")?.map((entry) => entry.toContractId)).toEqual([idOf("other")]);
  });

  it("drops an edge that carries no evidence span instead of inventing one", () => {
    const noSpan = snapshot("fp4|derive=contracts1", nodes, [
      edge("PRODUCES_CONTRACT", { name: "createOrder", path: "specs/api.yaml" }, "verified", false),
    ]);
    expect(contractEdgeIndex(noSpan).get("specs/api.yaml")).toBeUndefined();
    expect(contractEdgeIndex(noSpan).size).toBe(0);
  });
});
