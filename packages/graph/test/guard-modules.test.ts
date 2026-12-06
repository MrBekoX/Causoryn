import { describe, expect, it } from "vitest";

import type {
  EdgeKind,
  Evidence,
  GraphEdge,
  GraphNode,
  NodeKind,
  SnapshotGraph,
} from "@causoryn/domain";

import {
  derivedDependencyEvidenceKind,
  findGuardWarnings,
  findViolations,
  parseArchitectureBaseline,
  parseArchitecturePolicy,
} from "../src/index.js";

/**
 * `scope: modules` rules on the derived Module layer (gap G2). Each derived Module -> Module
 * `DEPENDS_ON` edge records the file-level kinds it was folded from (a derivation evidence
 * record), and a modules-scope no-cycles rule uses the edge only when those kinds meet the
 * rule's `edgeKinds` (or the rule lists DEPENDS_ON itself). Edges between a directory and its
 * own ancestor or descendant are containment, not cycle evidence. A rule whose scope holds no
 * node at all is reported, never a silent pass.
 */
const BASELINE = parseArchitectureBaseline("version: 1\nsuppressions: []\n");

function node(id: string, kind: NodeKind, qualifiedName: string): GraphNode {
  return { id, kind, qualifiedName, attributes: {} };
}

function edge(
  id: string,
  from: string,
  to: string,
  kind: EdgeKind,
  evidenceIds: readonly string[] = [`ev-${id}`],
): GraphEdge {
  return { id, from, to, kind, resolution: "verified", evidenceIds };
}

type DerivableKind = "CALLS" | "IMPORTS";

/** The derivation record the indexer writes once per distinct set of folded file-level kinds. */
function derivation(kinds: readonly DerivableKind[]): Evidence {
  return {
    id: `ev-derived-${kinds.join("-")}`,
    kind: derivedDependencyEvidenceKind(kinds),
    analyzerId: "causoryn-indexing",
    analyzerVersion: "test",
    rationale: `module layer: folded from ${kinds.join(" and ")} file edges`,
  };
}

const DERIVATIONS = [
  derivation(["IMPORTS"]),
  derivation(["CALLS"]),
  derivation(["CALLS", "IMPORTS"]),
];

/** A derived Module -> Module DEPENDS_ON edge: the derivation record first, then the underlying ids. */
function derivedEdge(
  id: string,
  from: string,
  to: string,
  kinds: readonly DerivableKind[],
  evidenceIds: readonly string[] = [`ev-${id}`],
): GraphEdge {
  return edge(id, from, to, "DEPENDS_ON", [derivation(kinds).id, ...evidenceIds]);
}

function snapshot(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  evidence: readonly Evidence[] = DERIVATIONS,
): SnapshotGraph {
  return {
    meta: {
      id: "snapshot:guard-modules",
      workspaceId: "ws_guard",
      revision: { id: "rev-1", sequence: 1 },
      configHash: "cfg",
      analyzerFingerprint: "fp",
      state: "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
    },
    nodes: [...nodes],
    edges: [...edges],
    evidence: [...evidence],
  };
}

function policy(scope: string, edgeKinds?: string): ReturnType<typeof parseArchitecturePolicy> {
  return parseArchitecturePolicy(
    [
      "version: 1",
      "rules:",
      "  - id: no-module-cycles",
      "    type: no-cycles",
      `    scope: ${scope}`,
      ...(edgeKinds === undefined ? [] : [`    edgeKinds: [${edgeKinds}]`]),
      "    severity: error",
      "",
    ].join("\n"),
  );
}

const MODULES = [
  node("m-a", "Module", "src/a"),
  node("m-b", "Module", "src/b"),
  node("m-c", "Module", "src/c"),
];

describe("guard: scope modules evaluates the derived Module DEPENDS_ON graph", () => {
  it("detects a real module cycle through a rule that lists IMPORTS (the repository's own rule shape)", () => {
    const graph = snapshot(MODULES, [
      derivedEdge("e1", "m-a", "m-b", ["IMPORTS"], ["ev-1", "ev-2"]),
      derivedEdge("e2", "m-b", "m-c", ["CALLS", "IMPORTS"], ["ev-3"]),
      derivedEdge("e3", "m-c", "m-a", ["IMPORTS"], ["ev-4"]),
    ]);
    for (const kinds of ["IMPORTS", undefined, "CALLS, IMPORTS", "DEPENDS_ON"]) {
      const findings = findViolations(graph, policy("modules", kinds), BASELINE);
      expect(findings, String(kinds)).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "no-module-cycles",
        ruleType: "no-cycles",
        severity: "error",
        from: "src/a",
        to: "src/a",
        cycle: ["src/a", "src/b", "src/c"],
        // The underlying evidence only: the derivation record is not source evidence.
        evidenceIds: ["ev-1", "ev-2", "ev-3", "ev-4"],
        suppressed: false,
      });
    }
  });

  it("never widens the rule: a cycle made only of CALLS-derived edges is invisible to an IMPORTS rule", () => {
    const graph = snapshot(MODULES, [
      derivedEdge("e1", "m-a", "m-b", ["CALLS"]),
      derivedEdge("e2", "m-b", "m-c", ["CALLS"]),
      derivedEdge("e3", "m-c", "m-a", ["CALLS"]),
    ]);
    expect(findViolations(graph, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
    expect(findViolations(graph, policy("modules", "CALLS"), BASELINE)).toHaveLength(1);
  });

  it("uses a derived edge when any of the kinds it folds meets the rule, and mixes kinds per edge", () => {
    const graph = snapshot(MODULES, [
      derivedEdge("e1", "m-a", "m-b", ["IMPORTS"]),
      derivedEdge("e2", "m-b", "m-a", ["CALLS"]),
    ]);
    // b -> a is CALLS-derived only: an IMPORTS rule sees no cycle, a CALLS+IMPORTS rule does.
    expect(findViolations(graph, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
    expect(findViolations(graph, policy("modules", "CALLS, IMPORTS"), BASELINE)).toHaveLength(1);
    const both = snapshot(MODULES, [
      derivedEdge("e1", "m-a", "m-b", ["CALLS", "IMPORTS"]),
      derivedEdge("e2", "m-b", "m-a", ["CALLS", "IMPORTS"]),
    ]);
    expect(findViolations(both, policy("modules", "IMPORTS"), BASELINE)).toHaveLength(1);
    expect(findViolations(both, policy("modules", "CALLS"), BASELINE)).toHaveLength(1);
  });

  it("a rule that lists DEPENDS_ON counts every DEPENDS_ON edge, derived or not", () => {
    const unmarked = snapshot(MODULES, [
      edge("e1", "m-a", "m-b", "DEPENDS_ON"),
      edge("e2", "m-b", "m-a", "DEPENDS_ON"),
    ]);
    expect(findViolations(unmarked, policy("modules", "DEPENDS_ON"), BASELINE)).toHaveLength(1);
    // Without DEPENDS_ON in the list an edge that carries no derivation record is not read.
    expect(findViolations(unmarked, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
    expect(findViolations(unmarked, policy("modules"), BASELINE)).toEqual([]);
  });

  it("reports nothing for an acyclic module graph, and ignores DEPENDS_ON outside the scope", () => {
    const acyclic = snapshot(MODULES, [
      derivedEdge("e1", "m-a", "m-b", ["IMPORTS"]),
      derivedEdge("e2", "m-b", "m-c", ["IMPORTS"]),
    ]);
    expect(findViolations(acyclic, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);

    // Modules form a cycle only through a File node: the file edge is out of the modules scope.
    const throughFile = snapshot(
      [...MODULES, node("f-1", "File", "src/c/z.ts")],
      [
        derivedEdge("e1", "m-a", "m-b", ["IMPORTS"]),
        derivedEdge("e2", "m-b", "f-1", ["IMPORTS"]),
        derivedEdge("e3", "f-1", "m-a", ["IMPORTS"]),
      ],
    );
    expect(findViolations(throughFile, policy("modules"), BASELINE)).toEqual([]);
  });

  it("a rule scoped to files does not read the module layer", () => {
    const graph = snapshot(MODULES, [
      derivedEdge("e1", "m-a", "m-b", ["IMPORTS"]),
      derivedEdge("e2", "m-b", "m-a", ["IMPORTS"]),
    ]);
    expect(findViolations(graph, policy("files", "IMPORTS"), BASELINE)).toEqual([]);
  });

  it("still honours the listed kinds between module-scope nodes", () => {
    const graph = snapshot(MODULES, [
      edge("e1", "m-a", "m-b", "CALLS"),
      edge("e2", "m-b", "m-a", "CALLS"),
    ]);
    expect(findViolations(graph, policy("modules", "CALLS"), BASELINE)).toHaveLength(1);
  });

  it("is deterministic whatever the node and edge order", () => {
    const nodes = MODULES;
    const edges = [
      derivedEdge("e1", "m-a", "m-b", ["IMPORTS"]),
      derivedEdge("e2", "m-b", "m-a", ["IMPORTS"]),
    ];
    const forward = findViolations(snapshot(nodes, edges), policy("modules"), BASELINE);
    const reversed = findViolations(snapshot([...nodes].reverse(), [...edges].reverse()), policy("modules"), BASELINE);
    expect(forward).toHaveLength(1);
    expect(reversed).toEqual(forward);
  });
});

describe("guard: a directory and its own subdirectory are containment, not a module cycle", () => {
  const pair = (parent: string, child: string): GraphNode[] => [
    node("m-parent", "Module", parent),
    node("m-child", "Module", child),
  ];

  it("a barrel (parent re-exports a subdirectory that imports the parent) is no cycle", () => {
    const graph = snapshot(pair("src", "src/ports"), [
      derivedEdge("e1", "m-parent", "m-child", ["IMPORTS"]),
      derivedEdge("e2", "m-child", "m-parent", ["IMPORTS"]),
    ]);
    expect(findViolations(graph, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
  });

  it("the root '.' is the ancestor of every directory", () => {
    const graph = snapshot(pair(".", "src"), [
      derivedEdge("e1", "m-parent", "m-child", ["IMPORTS"]),
      derivedEdge("e2", "m-child", "m-parent", ["IMPORTS"]),
    ]);
    expect(findViolations(graph, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
  });

  it("a deeper descendant counts as containment as well", () => {
    const graph = snapshot(pair("src", "src/a/b/c"), [
      derivedEdge("e1", "m-parent", "m-child", ["IMPORTS"]),
      derivedEdge("e2", "m-child", "m-parent", ["IMPORTS"]),
    ]);
    expect(findViolations(graph, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
  });

  it("the prefix test is '/'-aligned: src and src2 are siblings, so their cycle counts", () => {
    const graph = snapshot(pair("src", "src2"), [
      derivedEdge("e1", "m-parent", "m-child", ["IMPORTS"]),
      derivedEdge("e2", "m-child", "m-parent", ["IMPORTS"]),
    ]);
    const findings = findViolations(graph, policy("modules", "IMPORTS"), BASELINE);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cycle).toEqual(["src", "src2"]);
  });

  it("sibling and cousin cycles still count, and a containment edge cannot close one", () => {
    const siblings = snapshot(
      [node("m-a", "Module", "src/a"), node("m-b", "Module", "src/b")],
      [derivedEdge("e1", "m-a", "m-b", ["IMPORTS"]), derivedEdge("e2", "m-b", "m-a", ["IMPORTS"])],
    );
    expect(findViolations(siblings, policy("modules", "IMPORTS"), BASELINE)).toHaveLength(1);
    const cousins = snapshot(
      [node("m-a", "Module", "a/x/deep"), node("m-b", "Module", "b/y")],
      [derivedEdge("e1", "m-a", "m-b", ["IMPORTS"]), derivedEdge("e2", "m-b", "m-a", ["IMPORTS"])],
    );
    expect(findViolations(cousins, policy("modules", "IMPORTS"), BASELINE)).toHaveLength(1);
    // x -> x/sub is containment: dropping it leaves x/sub -> y -> x without a way back to x/sub.
    const viaContainment = snapshot(
      [node("m-x", "Module", "x"), node("m-sub", "Module", "x/sub"), node("m-y", "Module", "y")],
      [
        derivedEdge("e1", "m-x", "m-sub", ["IMPORTS"]),
        derivedEdge("e2", "m-sub", "m-y", ["IMPORTS"]),
        derivedEdge("e3", "m-y", "m-x", ["IMPORTS"]),
      ],
    );
    expect(findViolations(viaContainment, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
  });

  it("packages follow the same rule: a nested package pair is not a cycle", () => {
    const graph = snapshot(
      [node("p-root", "Package", "."), node("p-nested", "Package", "packages/a")],
      [
        derivedEdge("e1", "p-root", "p-nested", ["IMPORTS"]),
        derivedEdge("e2", "p-nested", "p-root", ["IMPORTS"]),
      ],
    );
    expect(findViolations(graph, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
  });
});

describe("guard: modules scope stays fast at the layer's own caps (O(V+E))", () => {
  it("10,000 modules and 50,000 derived edges evaluate in a few seconds", () => {
    const count = 10_000;
    const nodes: GraphNode[] = [];
    for (let index = 0; index < count; index += 1) {
      nodes.push(node(`m-${String(index)}`, "Module", `d${String(index).padStart(5, "0")}`));
    }
    // Acyclic by construction: every edge points to a higher index (so every SCC is a singleton).
    const edges: GraphEdge[] = [];
    for (let index = 0; index < count; index += 1) {
      for (const step of [1, 7, 31, 127, 509]) {
        const target = index + step;
        if (target >= count) continue;
        edges.push(
          derivedEdge(`e-${String(index)}-${String(step)}`, `m-${String(index)}`, `m-${String(target)}`, ["IMPORTS"]),
        );
      }
    }
    expect(edges.length).toBeGreaterThan(45_000);
    const graph = snapshot(nodes, edges);
    const started = Date.now();
    const findings = findViolations(graph, policy("modules", "IMPORTS"), BASELINE);
    const elapsed = Date.now() - started;
    expect(findings).toEqual([]);
    // About 0.3 s here; the budget is far above that so a loaded machine does not fail it, and
    // far below the 25 s a quadratic cycle search took.
    expect(elapsed).toBeLessThan(10_000);
  }, 120_000);

  it("self-loops are still found: a module that depends on itself is a one-member cycle", () => {
    const graph = snapshot(MODULES, [derivedEdge("e1", "m-a", "m-a", ["IMPORTS"])]);
    const findings = findViolations(graph, policy("modules", "IMPORTS"), BASELINE);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cycle).toEqual(["src/a"]);
  });
});

describe("guard: an empty scope is reported, never a clean pass", () => {
  it("warns for a modules-scope rule when the snapshot has no Module, Package or Namespace node", () => {
    const graph = snapshot([node("ws", "Workspace", "ws_guard"), node("f", "File", "a.ts")], []);
    const warnings = findGuardWarnings(graph, policy("modules", "IMPORTS"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ ruleId: "no-module-cycles", code: "guard/empty-scope", scope: "modules" });
    expect(warnings[0]?.message).toContain("no-module-cycles");
    expect(warnings[0]?.message).toContain("modules");
    expect(warnings[0]?.message.toLowerCase()).toContain("not evaluated");
    // The findings list is still empty: the warning is what tells it apart from a clean pass.
    expect(findViolations(graph, policy("modules", "IMPORTS"), BASELINE)).toEqual([]);
  });

  it("does not warn when the scope holds nodes, or for a files scope that holds files", () => {
    const withModules = snapshot(MODULES, []);
    expect(findGuardWarnings(withModules, policy("modules"))).toEqual([]);
    const withFiles = snapshot([node("f", "File", "a.ts")], []);
    expect(findGuardWarnings(withFiles, policy("files"))).toEqual([]);
    expect(findGuardWarnings(snapshot([node("m", "Module", "src")], []), policy("all"))).toEqual([]);
  });

  it("warns for a files scope without File nodes and ignores forbidden-dependency rules", () => {
    const graph = snapshot([node("ws", "Workspace", "ws_guard")], []);
    expect(findGuardWarnings(graph, policy("files"))).toHaveLength(1);
    const forbidden = parseArchitecturePolicy(
      [
        "version: 1",
        "rules:",
        "  - id: no-ui-to-db",
        "    type: forbidden-dependency",
        '    from: "**/ui/**"',
        '    to: "**/db/**"',
        "    edgeKinds: [IMPORTS]",
        "    severity: error",
        "",
      ].join("\n"),
    );
    expect(findGuardWarnings(graph, forbidden)).toEqual([]);
  });

  it("sorts the warnings by rule id and is deterministic", () => {
    const two = parseArchitecturePolicy(
      [
        "version: 1",
        "rules:",
        "  - id: b-files",
        "    type: no-cycles",
        "    scope: files",
        "    severity: warning",
        "  - id: a-modules",
        "    type: no-cycles",
        "    scope: modules",
        "    severity: error",
        "",
      ].join("\n"),
    );
    const graph = snapshot([node("ws", "Workspace", "ws_guard")], []);
    const first = findGuardWarnings(graph, two);
    expect(first.map((w) => w.ruleId)).toEqual(["a-modules", "b-files"]);
    expect(findGuardWarnings(graph, two)).toEqual(first);
  });
});
