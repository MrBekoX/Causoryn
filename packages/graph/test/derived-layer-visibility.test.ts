import { describe, expect, it } from "vitest";

import type { Evidence, GraphEdge, GraphNode, SnapshotGraph } from "@causoryn/domain";

import {
  analyzeImpact,
  buildEvidenceChain,
  generateAgentContext,
  generateOnboarding,
  projectArchitecture,
  serializeArchitectureHtml,
  serializeArchitectureJson,
  serializeArchitectureMarkdown,
  serializeArchitectureMermaid,
  serializeDocumentationHtml,
  serializeDocumentationJson,
  serializeDocumentationMarkdown,
  serializeDocumentationMermaid,
  serializeDocumentationSnapshot,
  serializeInteractiveArchitectureHtml,
  serializeSnapshotContentSet,
  traceBusinessFlow,
} from "../src/index.js";
import { layeredSnapshot, plainSnapshot } from "./helpers/layered-snapshot.js";

/**
 * Visibility rule of the derived Package/Module layer: the layer is visible where it is the point
 * (map_system, guard `scope: modules`, wiki module pages, direct lookups by id, the summary's raw
 * counts) and nowhere else. Every other consumer must give, for a layered snapshot, exactly the
 * output it gives for the same snapshot without the layer.
 */
const plain = plainSnapshot();
const layered = layeredSnapshot(plain);

function node(snapshot: SnapshotGraph, qualifiedName: string): GraphNode {
  return snapshot.nodes.find((candidate) => candidate.qualifiedName === qualifiedName) as GraphNode;
}

describe("the fixture", () => {
  it("really adds a layer to a plain snapshot", () => {
    expect(layered.nodes.filter((n) => n.kind === "Module" || n.kind === "Package")).toHaveLength(4);
    expect(plain.nodes.some((n) => n.kind === "Module" || n.kind === "Package")).toBe(false);
    expect(layered.edges.length).toBeGreaterThan(plain.edges.length);
    expect(layered.evidence.length).toBeGreaterThan(plain.evidence.length);
  });
});

describe("export and portal (architecture projection)", () => {
  it("projects the same modules, edges, languages and counts with and without the layer", () => {
    expect(projectArchitecture(layered)).toEqual(projectArchitecture(plain));
  });

  it("renders the same architecture documents", () => {
    expect(serializeArchitectureJson(layered)).toBe(serializeArchitectureJson(plain));
    expect(serializeArchitectureMarkdown(layered)).toBe(serializeArchitectureMarkdown(plain));
    expect(serializeArchitectureMermaid(layered)).toBe(serializeArchitectureMermaid(plain));
    expect(serializeArchitectureHtml(layered)).toBe(serializeArchitectureHtml(plain));
    expect(serializeInteractiveArchitectureHtml(layered)).toBe(serializeInteractiveArchitectureHtml(plain));
  });

  it("writes the same raw documents and the same compare snapshot", () => {
    expect(serializeDocumentationJson(layered)).toBe(serializeDocumentationJson(plain));
    expect(serializeDocumentationMarkdown(layered)).toBe(serializeDocumentationMarkdown(plain));
    expect(serializeDocumentationMermaid(layered)).toBe(serializeDocumentationMermaid(plain));
    expect(serializeDocumentationHtml(layered)).toBe(serializeDocumentationHtml(plain));
    expect(serializeDocumentationSnapshot(layered)).toBe(serializeDocumentationSnapshot(plain));
  });

  it("serializes the same content set for history and graph diff", () => {
    expect(serializeSnapshotContentSet(layered)).toBe(serializeSnapshotContentSet(plain));
  });
});

describe("get_agent_context", () => {
  it("returns the same items for a task that names a directory", () => {
    for (const task of ["billing", "orders billing", "src/orders", "src"]) {
      const withLayer = generateAgentContext(layered, { task });
      expect(withLayer).toEqual(generateAgentContext(plain, { task }));
      expect(JSON.stringify(withLayer)).not.toMatch(/"(Module|Package)"/);
    }
  });
});

describe("analyze_impact and trace_business_flow", () => {
  it("does not climb into the layer through an opted-in CONTAINS edge", () => {
    const input = {
      targets: [node(plain, "src/orders/orders.ts#OrdersService").id],
      edgeKinds: ["CONTAINS", "DECLARES", "IMPORTS", "CALLS", "DEPENDS_ON"],
      maxDepth: 8,
    };
    expect(analyzeImpact(layered, input)).toEqual(analyzeImpact(plain, input));
  });

  it("does not walk through the layer from the workspace root", () => {
    const input = { flowSeed: "ws", boundaries: ["CONTAINS", "CALLS"], maxHops: 6 };
    const without = traceBusinessFlow(plain, input);
    expect(without.flows.length).toBeGreaterThan(0);
    expect(traceBusinessFlow(layered, input)).toEqual(without);
  });

  it("still walks the layer when the seed or target is one of its nodes (a direct lookup by id)", () => {
    const moduleId = node(layered, "src/api").id;
    const flow = traceBusinessFlow(layered, { flowSeed: moduleId, boundaries: ["CONTAINS"], maxHops: 3 });
    expect(flow.flows.length).toBeGreaterThan(0);
    const impact = analyzeImpact(layered, {
      targets: [node(layered, "src/orders").id],
      edgeKinds: ["DEPENDS_ON"],
    });
    expect(impact.paths.length).toBeGreaterThan(0);
  });
});

describe("onboarding outside topModules", () => {
  it("is unchanged by the layer except for topModules", () => {
    for (const profile of ["beginner", "intermediate", "maintainer"] as const) {
      const withLayer = generateOnboarding(layered, { profile });
      const without = generateOnboarding(plain, { profile });
      expect({ ...withLayer, topModules: [] }).toEqual({ ...without, topModules: [] });
      expect(withLayer.topModules.length).toBeGreaterThan(0);
    }
  });
});

describe("evidence chain", () => {
  function dependsOn(): GraphEdge {
    return layered.edges.find((edge) => edge.kind === "DEPENDS_ON") as GraphEdge;
  }

  it("does not count a derivation record as missing data", () => {
    const chain = buildEvidenceChain({ snapshot: layered, target: { kind: "edge", id: dependsOn().id } });
    expect(chain).toBeDefined();
    const marker = chain?.records.find((record) => record.kind.startsWith("module-layer:"));
    expect(marker).toBeDefined();
    expect(marker?.partial).toBe(false);
    expect(marker?.missingFields).toEqual([]);
    expect(chain?.partialCount).toBe(0);
  });

  it("still counts a genuinely span-less record as missing data", () => {
    const base = plainSnapshot();
    const first = base.evidence[0] as Evidence;
    const spanless: Evidence = {
      id: first.id,
      kind: first.kind,
      analyzerId: first.analyzerId,
      analyzerVersion: first.analyzerVersion,
      rationale: first.rationale,
    };
    const target = base.edges.find((edge) => edge.evidenceIds.includes(spanless.id)) as GraphEdge;
    const snapshot = { ...base, evidence: [spanless, ...base.evidence.slice(1)] };
    const chain = buildEvidenceChain({ snapshot, target: { kind: "edge", id: target.id } });
    expect(chain?.partialCount).toBe(1);
  });

  it("gives a file the same evidence and context with and without the layer", () => {
    const file = node(plain, "src/orders/orders.ts");
    expect(buildEvidenceChain({ snapshot: layered, target: { kind: "node", id: file.id } })).toEqual(
      buildEvidenceChain({ snapshot: plain, target: { kind: "node", id: file.id } }),
    );
  });

  it("gives a file-level evidence record the same citing context with and without the layer", () => {
    const importsEvidence = (plain.edges.find((edge) => edge.kind === "IMPORTS") as GraphEdge).evidenceIds[0] as string;
    expect(buildEvidenceChain({ snapshot: layered, target: { kind: "evidence", id: importsEvidence } })).toEqual(
      buildEvidenceChain({ snapshot: plain, target: { kind: "evidence", id: importsEvidence } }),
    );
  });

  it("still resolves the layer's own nodes and records directly", () => {
    const moduleNode = node(layered, "src/orders");
    const chain = buildEvidenceChain({ snapshot: layered, target: { kind: "node", id: moduleNode.id } });
    expect(chain?.recordCount).toBeGreaterThan(0);
    const marker = layered.evidence.find((record) => record.kind.startsWith("module-layer:")) as { id: string };
    expect(buildEvidenceChain({ snapshot: layered, target: { kind: "evidence", id: marker.id } })?.recordCount).toBe(1);
  });
});
