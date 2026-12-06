import { describe, expect, it } from "vitest";

import {
  createSnapshot,
  type GraphNode,
  type NodeKind,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
} from "@causoryn/domain";
import type { ContractDriftItem, ContractDriftResult } from "@causoryn/contracts";

import {
  VERIFY_CONTRACT_DRIFT_LIST_MAX,
  VERIFY_CONTRACT_SPEC_CHANGES,
  VERIFY_CONTRACT_SPEC_REASONS,
  VERIFY_VERDICT_RULES,
  serializeVerificationReport,
  verifyChange,
  type VerifyChangeInput,
  type VerifyContractSpecEntry,
} from "../src/index.js";

/**
 * The contracts check of causoryn_verify_change is real. These are the pure-core tests: how a
 * host-supplied drift result, the changed spec entries and the contract links of the two snapshots map to
 * the check status, the records and the verdict (every row of the verdict table).
 */

const WS = "ws_verify_contracts";
const CHECKS = ["architecture", "contracts", "graph-diff", "test-plan"] as const;
const SPEC_PATH = "api/openapi.yaml";
const HANDLER_PATH = "src/orders.ts";

type Ref = { kind: NodeKind; qualifiedName: string; relativePath: string };

function codeNode(qualifiedName: string, relativePath: string, hash: string): SnapshotNodeInput {
  return {
    kind: "Function",
    qualifiedName,
    relativePath,
    language: "typescript",
    location: { relativePath, startLine: 1, endLine: 5, sourceHash: hash },
  };
}

function contractNode(qualifiedName: string, relativePath = SPEC_PATH, hash = "sha256:spec"): SnapshotNodeInput {
  return {
    kind: "ApiContract",
    qualifiedName,
    relativePath,
    location: { relativePath, startLine: 3, endLine: 9, sourceHash: hash },
    attributes: { sourceKind: "openapi", certainty: "full", propertyCount: 0 },
  };
}

function ref(kind: NodeKind, qualifiedName: string, relativePath: string): Ref {
  return { kind, qualifiedName, relativePath };
}

function contractEdge(
  kind: "PRODUCES_CONTRACT" | "CONSUMES_CONTRACT",
  from: Ref,
  to: Ref,
  resolution: "verified" | "heuristic" = "verified",
): SnapshotEdgeInput {
  return {
    kind,
    from,
    to,
    resolution,
    evidence: [
      {
        kind: "contract-match",
        analyzerId: "fixture",
        analyzerVersion: "0.0.0",
        rationale: `${kind} ${from.qualifiedName} -> ${to.qualifiedName}`,
      },
    ],
  };
}

function snapshot(nodes: readonly SnapshotNodeInput[], edges: readonly SnapshotEdgeInput[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-contracts", sequence: 1 },
    configHash: "cfg-contracts",
    analyzerFingerprint: "fp-contracts",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes,
    edges,
  });
}

function reversed<T>(items: readonly T[]): T[] {
  return [...items].reverse();
}

function emptyDrift(): ContractDriftResult {
  return {
    contractChanges: [],
    breakingCandidates: [],
    risks: [],
    unknowns: [],
    impactedEdges: [],
    unconsumedChanges: [],
    unattachedFindings: [],
    evaluations: [],
    rationale: ["fixture: empty drift"],
  };
}

function driftItem(
  name: string,
  compatibility: "breaking_candidate" | "risk" | "unknown",
): ContractDriftItem {
  return {
    matchKey: `POST /${name}`,
    contractId: `c_${name}`,
    name,
    changeKind: "modified",
    summary: `${name} changed (fixture)`,
    findings: [{ ruleId: "fixture-rule", classification: compatibility, summary: "fixture", evidence: [] }],
  };
}

function driftWith(compatibility: "breaking_candidate" | "risk" | "unknown"): ContractDriftResult {
  const item = driftItem("orders", compatibility);
  return {
    ...emptyDrift(),
    contractChanges: [{ contractId: item.contractId, changeKind: "modified", summary: item.summary }],
    ...(compatibility === "breaking_candidate"
      ? { breakingCandidates: [item] }
      : compatibility === "risk"
        ? { risks: [item] }
        : { unknowns: [item] }),
  };
}

const CLASSIFIED: VerifyContractSpecEntry = {
  relativePath: SPEC_PATH,
  change: "modified",
  classification: "classified",
};

/** A quiet pair of snapshots: one handler producing one contract, nothing changed. */
function quietPair(): { base: SnapshotGraph; target: SnapshotGraph } {
  const nodes = [
    codeNode("createOrder", HANDLER_PATH, "sha256:handler-v1"),
    contractNode("POST /orders"),
  ];
  const edges = [
    contractEdge(
      "PRODUCES_CONTRACT",
      ref("Function", "createOrder", HANDLER_PATH),
      ref("ApiContract", "POST /orders", SPEC_PATH),
    ),
  ];
  return { base: snapshot(nodes, edges), target: snapshot(nodes, edges) };
}

function run(extra: Partial<VerifyChangeInput>, pair = quietPair()) {
  return verifyChange({
    baseSnapshot: pair.base,
    targetSnapshot: pair.target,
    checks: [...CHECKS].filter((name) => name !== "architecture"),
    contractDrift: emptyDrift(),
    ...extra,
  });
}

describe("contracts check status and verdict", () => {
  it("no changed spec and no link: evaluated, empty, says nothing was compared, verdict clean", () => {
    const report = run({ contractSpecs: [] });
    expect(report.checks.contracts.status).toBe("evaluated");
    expect(report.checks.contracts.drift).toEqual([]);
    expect(report.checks.contracts.specs).toBeUndefined();
    expect(report.checks.contracts.links).toBeUndefined();
    expect(report.checks.contracts.limitations.join("\n")).toMatch(/no changed contract spec/i);
    expect(report.incompleteChecks).toEqual([]);
    expect(report.verdict).toBe("no_findings");
  });

  it("backward-safe change (engine found nothing to report): evaluated, no drift record", () => {
    const report = run({ contractSpecs: [CLASSIFIED] });
    expect(report.checks.contracts.status).toBe("evaluated");
    expect(report.checks.contracts.drift).toEqual([]);
    expect(report.checks.contracts.specs).toEqual([CLASSIFIED]);
    expect(report.verdict).toBe("no_findings");
  });

  it("breaking_candidate drift: blocking_findings through the blocking-finding rule", () => {
    const report = run({ contractSpecs: [CLASSIFIED], contractDrift: driftWith("breaking_candidate") });
    expect(report.checks.contracts.status).toBe("evaluated");
    expect(report.verdict).toBe("blocking_findings");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.blockingFinding);
  });

  it.each(["risk", "unknown"] as const)("%s drift: review_required through contract-risk", (compatibility) => {
    const report = run({ contractSpecs: [CLASSIFIED], contractDrift: driftWith(compatibility) });
    expect(report.verdict).toBe("review_required");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.contractRisk);
    expect(report.checks.contracts.drift.map((entry) => entry.compatibility)).toEqual([compatibility]);
  });

  it("an unclassified spec makes the check partial and the verdict review_required via the existing contract-risk rule", () => {
    const report = run({
      contractSpecs: [
        CLASSIFIED,
        { relativePath: "api/broken.yaml", change: "modified", classification: "unclassified", reason: "parse-failed" },
        { relativePath: "api/gone.yaml", change: "removed", classification: "unclassified", reason: "before-unavailable" },
      ],
    });
    expect(report.checks.contracts.status).toBe("partial");
    expect(report.incompleteChecks).toEqual(["contracts"]);
    expect(report.verdict).toBe("review_required");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.contractRisk);
    const detail = report.verdictRationale[0]?.detail ?? "";
    expect(detail).toContain("2 changed contract spec file(s) could not be classified");
    expect(detail).toContain("before-unavailable: 1");
    expect(detail).toContain("parse-failed: 1");
    // No new rule id was introduced.
    expect(Object.values(VERIFY_VERDICT_RULES)).not.toContain("contract-incomplete");
  });

  it("partial and drift together fold into ONE contract-risk entry that names both", () => {
    const report = run({
      contractSpecs: [
        { relativePath: "api/broken.yaml", change: "modified", classification: "unclassified", reason: "over-cap" },
      ],
      contractDrift: driftWith("risk"),
    });
    const entries = report.verdictRationale.filter((rule) => rule.rule === VERIFY_VERDICT_RULES.contractRisk);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.detail).toContain("1 contract drift record(s) classified as risk/unknown");
    expect(entries[0]?.detail).toContain("could not be classified");
  });

  it("a coverage gap alone (for example a cut contract index) makes the check partial and is listed", () => {
    const gap = "the contract index of the working tree hit its caps; changed specs beyond the caps were not compared";
    const report = run({ contractSpecs: [], contractCoverageGaps: [gap] });
    expect(report.checks.contracts.status).toBe("partial");
    expect(report.checks.contracts.limitations).toContain(gap);
    expect(report.verdict).toBe("review_required");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.contractRisk);
  });

  it("no drift result at all stays not_evaluated and inconclusive, and keeps the host notes", () => {
    const report = verifyChange({
      baseSnapshot: quietPair().base,
      targetSnapshot: quietPair().target,
      checks: ["contracts"],
      contractNotes: ["base snapshot has no contract index; re-index the workspace"],
    });
    expect(report.checks.contracts.status).toBe("not_evaluated");
    expect(report.verdict).toBe("inconclusive");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.missingInput);
    expect(report.incompleteChecks).toEqual(["contracts"]);
    expect(report.checks.contracts.limitations).toContain("base snapshot has no contract index; re-index the workspace");
    expect(report.checks.contracts.links).toBeUndefined();
  });

  it("unconsumed contract changes are unknowns only; they never change the verdict", () => {
    const drift: ContractDriftResult = {
      ...emptyDrift(),
      unconsumedChanges: [{ contractId: "c_orders", changeKind: "modified", summary: "orders modified" }],
    };
    const report = run({ contractSpecs: [CLASSIFIED], contractDrift: drift });
    expect(report.verdict).toBe("no_findings");
    expect(report.unknowns.join("\n")).toContain("no consumer edge found");
  });

  it("host notes become limitations of the evaluated check", () => {
    const note = "contract specs were compared at git ref HEAD (commit abcdef123456) against the working tree";
    const report = run({ contractSpecs: [CLASSIFIED], contractNotes: [note] });
    expect(report.checks.contracts.limitations).toContain(note);
    expect(report.limitations).toContain(note);
  });

  it("rejects malformed spec entries: duplicate path, unclassified without reason, classified with reason", () => {
    expect(() => run({ contractSpecs: [CLASSIFIED, CLASSIFIED] })).toThrow(/duplicate/i);
    expect(() =>
      run({ contractSpecs: [{ relativePath: SPEC_PATH, change: "added", classification: "unclassified" }] }),
    ).toThrow(/reason/i);
    expect(() =>
      run({ contractSpecs: [{ ...CLASSIFIED, reason: "parse-failed" }] }),
    ).toThrow(/reason/i);
  });
});

describe("contracts check specs list", () => {
  it("lists changed specs in path order and only when at least one changed", () => {
    const report = run({
      contractSpecs: [
        { relativePath: "z/spec.yaml", change: "added", classification: "classified" },
        { relativePath: "a/spec.yaml", change: "removed", classification: "classified" },
      ],
    });
    expect(report.checks.contracts.specs?.map((entry) => entry.relativePath)).toEqual(["a/spec.yaml", "z/spec.yaml"]);
  });

  it("cuts to 25 entries, keeps every unclassified file, says so, and still counts the cut ones for the status", () => {
    const entries: VerifyContractSpecEntry[] = [];
    for (let index = 0; index < 30; index += 1) {
      const path = `api/s${String(index).padStart(2, "0")}.yaml`;
      entries.push(
        index >= 27
          ? { relativePath: path, change: "modified", classification: "unclassified", reason: "over-cap" }
          : { relativePath: path, change: "modified", classification: "classified" },
      );
    }
    const report = run({ contractSpecs: entries });
    const listed = report.checks.contracts.specs ?? [];
    expect(listed).toHaveLength(25);
    expect(listed.filter((entry) => entry.classification === "unclassified")).toHaveLength(3);
    expect(listed.map((entry) => entry.relativePath)).toEqual(
      [...listed.map((entry) => entry.relativePath)].sort(),
    );
    expect(report.checks.contracts.limitations.join("\n")).toMatch(/truncated to 25 of 30/);
    expect(report.checks.contracts.status).toBe("partial");
  });
});

describe("contracts check links of the changed code", () => {
  const ORDERS = ref("ApiContract", "POST /orders", SPEC_PATH);
  const CREATE = ref("Function", "createOrder", HANDLER_PATH);

  function pairWith(changeHandler: boolean): { base: SnapshotGraph; target: SnapshotGraph } {
    const contract = contractNode("POST /orders");
    const consumer = codeNode("callOrders", "src/client.ts", "sha256:client-v1");
    const base = snapshot(
      [codeNode("createOrder", HANDLER_PATH, "sha256:handler-v1"), contract, consumer],
      [
        contractEdge("PRODUCES_CONTRACT", CREATE, ORDERS),
        contractEdge("CONSUMES_CONTRACT", ref("Function", "callOrders", "src/client.ts"), ORDERS),
      ],
    );
    const target = snapshot(
      [
        codeNode("createOrder", HANDLER_PATH, changeHandler ? "sha256:handler-v2" : "sha256:handler-v1"),
        contract,
        consumer,
      ],
      [
        contractEdge("PRODUCES_CONTRACT", CREATE, ORDERS),
        contractEdge("CONSUMES_CONTRACT", ref("Function", "callOrders", "src/client.ts"), ORDERS),
      ],
    );
    return { base, target };
  }

  it("links start only in code the change touched: a retained producer is listed, an untouched consumer is not", () => {
    const report = run({ contractSpecs: [] }, pairWith(true));
    const links = report.checks.contracts.links ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      contractName: "POST /orders",
      specPath: SPEC_PATH,
      edgeKind: "PRODUCES_CONTRACT",
      state: "retained",
      resolution: "verified",
      from: { kind: "Function", qualifiedName: "createOrder", relativePath: HANDLER_PATH },
    });
    expect(links[0]?.evidenceIds.length).toBeGreaterThan(0);
    expect(report.checks.contracts.evidenceIds).toEqual([...(links[0]?.evidenceIds ?? [])].sort());
    for (const id of links[0]?.evidenceIds ?? []) expect(report.evidenceIds).toContain(id);
    expect(report.verdict).toBe("no_findings");
  });

  it("no code change, no links", () => {
    const report = run({ contractSpecs: [] }, pairWith(false));
    expect(report.checks.contracts.links).toBeUndefined();
  });

  it("an added producer is listed as added", () => {
    const contract = contractNode("POST /orders");
    const base = snapshot([contract], []);
    const target = snapshot(
      [codeNode("createOrder", HANDLER_PATH, "sha256:handler-v1"), contract],
      [contractEdge("PRODUCES_CONTRACT", CREATE, ORDERS)],
    );
    const report = run({ contractSpecs: [] }, { base, target });
    expect(report.checks.contracts.links?.map((link) => link.state)).toEqual(["added"]);
    expect(report.verdict).toBe("no_findings");
  });

  it("losing every producer of a contract that stays is a risk record and review_required", () => {
    const contract = contractNode("POST /orders");
    const base = snapshot(
      [codeNode("createOrder", HANDLER_PATH, "sha256:handler-v1"), contract],
      [contractEdge("PRODUCES_CONTRACT", CREATE, ORDERS)],
    );
    const target = snapshot([codeNode("createOrder", HANDLER_PATH, "sha256:handler-v2"), contract], []);
    const report = run({ contractSpecs: [] }, { base, target });
    expect(report.checks.contracts.links?.map((link) => link.state)).toEqual(["lost"]);
    const entry = report.checks.contracts.drift[0];
    expect(entry).toMatchObject({
      matchKey: expect.stringMatching(/^link:/),
      name: "POST /orders",
      changeKind: "modified",
      compatibility: "risk",
    });
    expect(entry?.summary).toMatch(/no PRODUCES_CONTRACT link remains/);
    expect(report.contractDrift).toEqual(report.checks.contracts.drift);
    expect(report.verdict).toBe("review_required");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.contractRisk);
  });

  it("a producer that moves to another file is no risk: one lost link, one added link, no drift record", () => {
    const contract = contractNode("POST /orders");
    const moved = ref("Function", "createOrder", "src/orders-v2.ts");
    const base = snapshot(
      [codeNode("createOrder", HANDLER_PATH, "sha256:handler-v1"), contract],
      [contractEdge("PRODUCES_CONTRACT", CREATE, ORDERS)],
    );
    const target = snapshot(
      [codeNode("createOrder", "src/orders-v2.ts", "sha256:handler-moved"), contract],
      [contractEdge("PRODUCES_CONTRACT", moved, ORDERS)],
    );
    const report = run({ contractSpecs: [] }, { base, target });
    expect(report.checks.contracts.links?.map((link) => link.state).sort()).toEqual(["added", "lost"]);
    expect(report.checks.contracts.drift).toEqual([]);
    expect(report.verdict).toBe("no_findings");
  });

  it("losing a consumer is information only", () => {
    const contract = contractNode("POST /orders");
    const consumerRef = ref("Function", "callOrders", "src/client.ts");
    const base = snapshot(
      [codeNode("callOrders", "src/client.ts", "sha256:client-v1"), contract],
      [contractEdge("CONSUMES_CONTRACT", consumerRef, ORDERS)],
    );
    const target = snapshot([codeNode("callOrders", "src/client.ts", "sha256:client-v2"), contract], []);
    const report = run({ contractSpecs: [] }, { base, target });
    expect(report.checks.contracts.links?.map((link) => [link.edgeKind, link.state])).toEqual([
      ["CONSUMES_CONTRACT", "lost"],
    ]);
    expect(report.checks.contracts.drift).toEqual([]);
    expect(report.verdict).toBe("no_findings");
  });

  it("when the contract itself is gone from the working tree the lost producer is not a link risk", () => {
    const base = snapshot(
      [codeNode("createOrder", HANDLER_PATH, "sha256:handler-v1"), contractNode("POST /orders")],
      [contractEdge("PRODUCES_CONTRACT", CREATE, ORDERS)],
    );
    const target = snapshot([codeNode("createOrder", HANDLER_PATH, "sha256:handler-v2")], []);
    const report = run({ contractSpecs: [] }, { base, target });
    expect(report.checks.contracts.drift).toEqual([]);
  });

  it("links are only derived when the host supplied a drift result", () => {
    const pair = pairWith(true);
    const report = verifyChange({
      baseSnapshot: pair.base,
      targetSnapshot: pair.target,
      checks: ["contracts"],
    });
    expect(report.checks.contracts.status).toBe("not_evaluated");
    expect(report.checks.contracts.links).toBeUndefined();
  });

  it("cuts the link list to 25, lost first, and says how many were left out", () => {
    const contract = contractNode("POST /orders");
    const baseNodes: SnapshotNodeInput[] = [contract];
    const targetNodes: SnapshotNodeInput[] = [contract];
    const baseEdges: SnapshotEdgeInput[] = [];
    const targetEdges: SnapshotEdgeInput[] = [];
    for (let index = 0; index < 30; index += 1) {
      const name = `handler${String(index).padStart(2, "0")}`;
      const path = `src/${name}.ts`;
      const from = ref("Function", name, path);
      baseNodes.push(codeNode(name, path, "sha256:v1"));
      targetNodes.push(codeNode(name, path, "sha256:v2"));
      baseEdges.push(contractEdge("PRODUCES_CONTRACT", from, ORDERS));
      // The last five handlers lost their link.
      if (index < 25) targetEdges.push(contractEdge("PRODUCES_CONTRACT", from, ORDERS));
    }
    const report = run(
      { contractSpecs: [] },
      { base: snapshot(baseNodes, baseEdges), target: snapshot(targetNodes, targetEdges) },
    );
    const links = report.checks.contracts.links ?? [];
    expect(links).toHaveLength(25);
    expect(links.slice(0, 5).every((link) => link.state === "lost")).toBe(true);
    expect(report.checks.contracts.limitations.join("\n")).toMatch(/truncated to 25 of 30/);
  });
});

describe("determinism", () => {
  function richInput(): VerifyChangeInput {
    const contract = contractNode("POST /orders");
    const second = contractNode("GET /orders/{id}");
    const base = snapshot(
      [codeNode("createOrder", HANDLER_PATH, "sha256:v1"), codeNode("getOrder", "src/get.ts", "sha256:v1"), contract, second],
      [
        contractEdge("PRODUCES_CONTRACT", ref("Function", "createOrder", HANDLER_PATH), ref("ApiContract", "POST /orders", SPEC_PATH)),
        contractEdge("PRODUCES_CONTRACT", ref("Function", "getOrder", "src/get.ts"), ref("ApiContract", "GET /orders/{id}", SPEC_PATH)),
      ],
    );
    const target = snapshot(
      [codeNode("createOrder", HANDLER_PATH, "sha256:v2"), codeNode("getOrder", "src/get.ts", "sha256:v2"), contract, second],
      [contractEdge("PRODUCES_CONTRACT", ref("Function", "createOrder", HANDLER_PATH), ref("ApiContract", "POST /orders", SPEC_PATH))],
    );
    return {
      baseSnapshot: base,
      targetSnapshot: target,
      checks: ["contracts", "graph-diff"],
      contractDrift: driftWith("risk"),
      contractSpecs: [
        { relativePath: "b.yaml", change: "added", classification: "classified" },
        { relativePath: "a.yaml", change: "modified", classification: "unclassified", reason: "parse-failed" },
      ],
      contractNotes: ["note one", "note two"],
      contractCoverageGaps: ["gap one"],
    };
  }

  it("the same input gives a byte-identical report, whatever the order of snapshot nodes, edges, specs and notes", () => {
    const input = richInput();
    const first = serializeVerificationReport(verifyChange(input));
    expect(serializeVerificationReport(verifyChange(input))).toBe(first);

    const shuffled: VerifyChangeInput = {
      ...input,
      baseSnapshot: { ...input.baseSnapshot, nodes: reversed(input.baseSnapshot.nodes), edges: reversed(input.baseSnapshot.edges) },
      targetSnapshot: { ...input.targetSnapshot, nodes: reversed(input.targetSnapshot.nodes), edges: reversed(input.targetSnapshot.edges) },
      contractSpecs: reversed(input.contractSpecs ?? []),
      contractNotes: reversed(input.contractNotes ?? []),
    };
    expect(serializeVerificationReport(verifyChange(shuffled))).toBe(first);
  });

  it("node ids of the contract and the producers appear in the links (not in the order they arrived)", () => {
    const report = verifyChange(richInput());
    const links = report.checks.contracts.links ?? [];
    const nodes: readonly GraphNode[] = richInput().baseSnapshot.nodes;
    for (const link of links) {
      expect(nodes.some((node) => node.id === link.contractId && node.kind === "ApiContract")).toBe(true);
      expect(nodes.some((node) => node.id === link.from.nodeId)).toBe(true);
    }
  });
});

describe("spec reasons", () => {
  it("the reason list is one const array; every entry of it is accepted and counted", () => {
    expect([...VERIFY_CONTRACT_SPEC_REASONS]).toEqual([
      "before-unavailable",
      "after-unavailable",
      "parse-failed",
      "over-cap",
      "unchanged-at-ref",
    ]);
    expect([...VERIFY_CONTRACT_SPEC_CHANGES]).toEqual(["added", "modified", "removed"]);
    for (const reason of VERIFY_CONTRACT_SPEC_REASONS) {
      const report = run({
        contractSpecs: [{ relativePath: "api/x.yaml", change: "modified", classification: "unclassified", reason }],
      });
      expect(report.checks.contracts.status).toBe("partial");
      expect(report.verdictRationale[0]?.detail).toContain(`${reason}: 1`);
    }
  });

  it("an after-unavailable entry (the working-tree file was refused) makes the check partial and review_required", () => {
    const report = run({
      contractSpecs: [
        { relativePath: "api/refused.yaml", change: "modified", classification: "unclassified", reason: "after-unavailable" },
      ],
    });
    expect(report.checks.contracts.status).toBe("partial");
    expect(report.incompleteChecks).toEqual(["contracts"]);
    expect(report.verdict).toBe("review_required");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.contractRisk);
    expect(report.verdictRationale[0]?.detail).toContain("after-unavailable: 1");
    expect(report.checks.contracts.specs).toEqual([
      { relativePath: "api/refused.yaml", change: "modified", classification: "unclassified", reason: "after-unavailable" },
    ]);
    // A refused file is never turned into drift (a refused file must not look like "removed").
    expect(report.checks.contracts.drift).toEqual([]);
  });

  it("an unchanged-at-ref entry makes the check partial and names the reason", () => {
    const report = run({
      contractSpecs: [
        { relativePath: "api/x.yaml", change: "modified", classification: "unclassified", reason: "unchanged-at-ref" },
      ],
    });
    expect(report.checks.contracts.status).toBe("partial");
    expect(report.verdict).toBe("review_required");
    expect(report.verdictRationale[0]?.detail).toContain("unchanged-at-ref: 1");
  });
});

describe("bounded drift output (the verdict counts the full list)", () => {
  function manyDrift(count: number, compatibility: "breaking_candidate" | "risk" | "unknown"): ContractDriftResult {
    const items = Array.from({ length: count }, (_, index) => driftItem(`op${String(index).padStart(4, "0")}`, compatibility));
    return {
      ...emptyDrift(),
      ...(compatibility === "breaking_candidate"
        ? { breakingCandidates: items }
        : compatibility === "risk"
          ? { risks: items }
          : { unknowns: items }),
    };
  }

  it("lists at most 100 drift records in both places, says so, and the verdict still counts all of them", () => {
    const report = run({ contractSpecs: [CLASSIFIED], contractDrift: manyDrift(130, "breaking_candidate") });
    expect(VERIFY_CONTRACT_DRIFT_LIST_MAX).toBe(100);
    expect(report.checks.contracts.drift).toHaveLength(100);
    expect(report.contractDrift).toHaveLength(100);
    expect(report.checks.contracts.limitations.join("\n")).toMatch(/drift list truncated to 100 of 130/);
    expect(report.verdict).toBe("blocking_findings");
    expect(report.verdictRationale[0]?.detail).toContain("130 breaking_candidate drift record(s)");
  });

  it("the cut keeps the most severe records first (breaking before risk before unknown)", () => {
    const drift: ContractDriftResult = {
      ...emptyDrift(),
      unknowns: manyDrift(60, "unknown").unknowns,
      risks: manyDrift(60, "risk").risks.map((item) => ({ ...item, name: `r_${item.name}`, matchKey: `GET /r_${item.name}`, contractId: `c_r_${item.name}` })),
      breakingCandidates: manyDrift(10, "breaking_candidate").breakingCandidates.map((item) => ({ ...item, name: `b_${item.name}`, matchKey: `PUT /b_${item.name}`, contractId: `c_b_${item.name}` })),
    };
    const report = run({ contractSpecs: [CLASSIFIED], contractDrift: drift });
    const listed = report.checks.contracts.drift;
    expect(listed).toHaveLength(100);
    expect(listed.filter((entry) => entry.compatibility === "breaking_candidate")).toHaveLength(10);
    expect(listed.filter((entry) => entry.compatibility === "risk")).toHaveLength(60);
    expect(listed.filter((entry) => entry.compatibility === "unknown")).toHaveLength(30);
  });

  it("an unknown-heavy cut does not flood the unknowns list either", () => {
    const report = run({ contractSpecs: [CLASSIFIED], contractDrift: manyDrift(130, "unknown") });
    expect(report.unknowns.filter((line) => line.includes("classification unknown"))).toHaveLength(100);
    expect(report.unknowns.join("\n")).toMatch(/30 more contract drift record\(s\)/);
    expect(report.verdict).toBe("review_required");
  });

  it("an output under the cap is unchanged: no limitation, same order as before", () => {
    const report = run({ contractSpecs: [CLASSIFIED], contractDrift: manyDrift(100, "risk") });
    expect(report.checks.contracts.drift).toHaveLength(100);
    expect(report.checks.contracts.limitations.join("\n")).not.toMatch(/truncated/);
  });

  it("names, keys and summaries are printable and bounded (no control characters, at most 512 / 1000 characters)", () => {
    const hostile = driftItem("x", "risk");
    const longName = "n".repeat(900);
    const drift: ContractDriftResult = {
      ...emptyDrift(),
      risks: [
        {
          ...hostile,
          name: `bad\u2028name\u0085${longName}`,
          matchKey: `GET /bad\u2029${longName}`,
          summary: `summary\u001b[31m${"s".repeat(3000)}`,
        },
      ],
    };
    const entry = run({ contractSpecs: [CLASSIFIED], contractDrift: drift }).checks.contracts.drift[0];
    expect(entry).toBeDefined();
    for (const value of [entry?.name ?? "", entry?.matchKey ?? "", entry?.summary ?? ""]) {
      expect(/[\p{Cc}\u2028\u2029]/u.test(value)).toBe(false);
    }
    expect(entry?.name.length).toBeLessThanOrEqual(512);
    expect(entry?.matchKey.length).toBeLessThanOrEqual(512);
    expect(entry?.summary.length).toBeLessThanOrEqual(1000);
    expect(entry?.name.startsWith("bad\uFFFDname\uFFFD")).toBe(true);
  });
});

describe("every string of the contracts check output is printable, wherever it came from", () => {
  const LS = String.fromCharCode(0x2028);
  const NEL = String.fromCharCode(0x85);
  const BEL = String.fromCharCode(7);
  const hostile = (label: string): string => `${label}${BEL}${LS}${NEL}end`;

  /** Every string of a value, object keys included. */
  function allStrings(value: unknown, found: string[] = []): string[] {
    if (typeof value === "string") found.push(value);
    else if (Array.isArray(value)) for (const item of value) allStrings(item, found);
    else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        found.push(key);
        allStrings(item, found);
      }
    }
    return found;
  }

  it("drift, unconsumed changes, unknowns, links, spec paths and host text carry no control character", () => {
    const contractName = hostile("POST /orders");
    const producerName = hostile("createOrder");
    const specPath = `api/${hostile("spec")}.yaml`;
    const contract = contractNode(contractName, specPath);
    const consumer = codeNode("callOrders", "src/client.ts", "sha256:client-v1");
    const ORDERS = ref("ApiContract", contractName, specPath);
    const base = snapshot(
      [codeNode(producerName, HANDLER_PATH, "sha256:handler-v1"), contract, consumer],
      [
        contractEdge("PRODUCES_CONTRACT", ref("Function", producerName, HANDLER_PATH), ORDERS),
        contractEdge("CONSUMES_CONTRACT", ref("Function", "callOrders", "src/client.ts"), ORDERS),
      ],
    );
    const target = snapshot(
      [codeNode(producerName, HANDLER_PATH, "sha256:handler-v2"), contract, consumer],
      [contractEdge("CONSUMES_CONTRACT", ref("Function", "callOrders", "src/client.ts"), ORDERS)],
    );
    // Contract ids are hashes the host computes, never spec text, so they stay plain here.
    const unknownItem = { ...driftItem(hostile("unknown"), "unknown"), contractId: "c_unknown", matchKey: hostile("key") };
    const drift: ContractDriftResult = {
      ...emptyDrift(),
      unknowns: [unknownItem],
      risks: [{ ...driftItem(hostile("risk"), "risk"), contractId: "c_risk", summary: hostile("summary") }],
      unconsumedChanges: [
        { contractId: "c_unconsumed", changeKind: "modified", summary: hostile("unconsumed") },
      ],
    };
    const report = run(
      {
        contractDrift: drift,
        contractSpecs: [{ relativePath: specPath, change: "modified", classification: "classified" }],
        contractNotes: [hostile("note")],
        contractCoverageGaps: [hostile("gap")],
      },
      { base, target },
    );

    // The check lists what it should (the test would be vacuous on an empty report).
    expect(report.checks.contracts.drift.length).toBeGreaterThan(0);
    expect(report.checks.contracts.unconsumedChanges.length).toBe(1);
    expect(report.checks.contracts.links?.length ?? 0).toBeGreaterThan(0);
    expect(report.checks.contracts.specs?.length).toBe(1);
    expect(report.unknowns.length).toBeGreaterThan(0);
    const dirty = allStrings(report).filter((text) => /[\p{Cc}\u2028\u2029]/u.test(text));
    expect(dirty).toEqual([]);
  });
});

describe("producer-loss records are bounded", () => {
  function lostProducers(count: number): { base: SnapshotGraph; target: SnapshotGraph } {
    const names = Array.from({ length: count }, (_, index) => `op${String(index).padStart(2, "0")}`);
    const contracts = names.map((name) => contractNode(name));
    const handlersV1 = names.map((name) => codeNode(`h_${name}`, HANDLER_PATH, "sha256:v1"));
    const handlersV2 = names.map((name) => codeNode(`h_${name}`, HANDLER_PATH, "sha256:v2"));
    const edges = names.map((name) =>
      contractEdge("PRODUCES_CONTRACT", ref("Function", `h_${name}`, HANDLER_PATH), ref("ApiContract", name, SPEC_PATH)),
    );
    return { base: snapshot([...handlersV1, ...contracts], edges), target: snapshot([...handlersV2, ...contracts], []) };
  }

  it("lists at most 25 producer-loss risks, says how many more there are, and the verdict counts all of them", () => {
    const report = run({ contractSpecs: [] }, lostProducers(30));
    const lost = report.checks.contracts.drift.filter((entry) => entry.matchKey.startsWith("link:"));
    expect(lost).toHaveLength(25);
    expect(report.checks.contracts.limitations).toContain("5 more contracts lost their last producer");
    expect(report.verdict).toBe("review_required");
    expect(report.verdictRationale[0]?.rule).toBe(VERIFY_VERDICT_RULES.contractRisk);
    expect(report.verdictRationale[0]?.detail).toContain("30 contract drift record(s) classified as risk/unknown");
  });

  it("at the cap exactly there is no extra limitation", () => {
    const report = run({ contractSpecs: [] }, lostProducers(25));
    expect(report.checks.contracts.drift.filter((entry) => entry.matchKey.startsWith("link:"))).toHaveLength(25);
    expect(report.checks.contracts.limitations.join("\n")).not.toMatch(/more contracts lost/);
  });
});
