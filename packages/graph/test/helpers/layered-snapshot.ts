import {
  createEdge,
  createSnapshot,
  evidenceId,
  nodeId,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
  type SourceSpan,
} from "@causoryn/domain";

/**
 * A small plain snapshot (what every consumer saw before the derived Package/Module layer) and
 * the same snapshot with a layer added by hand: Package and Module nodes, their CONTAINS edges,
 * one derived DEPENDS_ON edge with its span-less derivation record, and the manifest anchors.
 * Consumers that are not about the layer must give the same output for both.
 */
export const WS = "ws_layer_visibility";

function span(relativePath: string, startLine: number, endLine: number): SourceSpan {
  return { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}:${String(startLine)}` };
}

const FILES = [
  { path: "src/orders/orders.ts", cls: "OrdersService", fn: "placeOrder" },
  { path: "src/billing/billing.ts", cls: "BillingService", fn: "charge" },
  { path: "src/api/api.ts", cls: "ApiController", fn: "handleOrder" },
] as const;

export function plainSnapshot(): SnapshotGraph {
  const nodes = [
    { kind: "Workspace" as const, qualifiedName: "ws", attributes: {} },
    ...FILES.flatMap((file) => [
      {
        kind: "File" as const,
        qualifiedName: file.path,
        relativePath: file.path,
        language: "typescript",
        location: span(file.path, 1, 40),
        attributes: {},
      },
      {
        kind: "Class" as const,
        qualifiedName: `${file.path}#${file.cls}`,
        relativePath: file.path,
        language: "typescript",
        location: span(file.path, 2, 20),
        attributes: {},
      },
      {
        kind: "Function" as const,
        qualifiedName: `${file.path}#${file.fn}`,
        relativePath: file.path,
        language: "typescript",
        location: span(file.path, 22, 30),
        attributes: {},
      },
    ]),
  ];
  const ref = (kind: "Workspace" | "File" | "Class" | "Function", qualifiedName: string, relativePath?: string) => ({
    kind,
    qualifiedName,
    ...(relativePath === undefined ? {} : { relativePath }),
  });
  const edges = [
    ...FILES.flatMap((file) => [
      {
        kind: "CONTAINS" as const,
        from: ref("Workspace", "ws"),
        to: ref("File", file.path, file.path),
        resolution: "verified" as const,
        evidence: [
          {
            kind: "inventory",
            span: span(file.path, 1, 1),
            analyzerId: "indexing",
            analyzerVersion: "1",
            rationale: `file ${file.path}`,
          },
        ],
      },
      {
        kind: "DECLARES" as const,
        from: ref("File", file.path, file.path),
        to: ref("Class", `${file.path}#${file.cls}`, file.path),
        resolution: "verified" as const,
        evidence: [
          { kind: "ast", span: span(file.path, 2, 2), analyzerId: "ts", analyzerVersion: "1", rationale: "declares" },
        ],
      },
    ]),
    {
      kind: "IMPORTS" as const,
      from: ref("File", "src/api/api.ts", "src/api/api.ts"),
      to: ref("File", "src/orders/orders.ts", "src/orders/orders.ts"),
      resolution: "verified" as const,
      evidence: [
        { kind: "ast", span: span("src/api/api.ts", 1, 1), analyzerId: "ts", analyzerVersion: "1", rationale: "import" },
      ],
    },
    {
      kind: "CALLS" as const,
      from: ref("Function", "src/orders/orders.ts#placeOrder", "src/orders/orders.ts"),
      to: ref("Function", "src/billing/billing.ts#charge", "src/billing/billing.ts"),
      resolution: "unresolved" as const,
      evidence: [
        { kind: "ast", span: span("src/orders/orders.ts", 25, 25), analyzerId: "ts", analyzerVersion: "1", rationale: "call" },
      ],
    },
  ];
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: "2026-12-06T00:00:00.000Z",
    nodes,
    edges,
  });
}

/** `plain` plus a hand-made derived layer; the plain content is untouched. */
export function layeredSnapshot(plain: SnapshotGraph = plainSnapshot()): SnapshotGraph {
  const workspace = plain.nodes.find((node) => node.kind === "Workspace") as GraphNode;
  const fileNode = (path: string): GraphNode =>
    plain.nodes.find((node) => node.kind === "File" && node.qualifiedName === path) as GraphNode;
  const layerNode = (kind: "Package" | "Module", directory: string): GraphNode => ({
    id: nodeId({ workspaceId: WS, kind, qualifiedName: directory }),
    kind,
    qualifiedName: directory,
    attributes: { directory },
  });
  const packageNode = layerNode("Package", ".");
  const modules = new Map(
    ["src/api", "src/billing", "src/orders"].map((directory) => [directory, layerNode("Module", directory)] as const),
  );

  const record = (kind: string, rationale: string, withSpan: boolean): Evidence => {
    const recordSpan = withSpan ? span("package.json", 1, 1) : undefined;
    const input = {
      workspaceId: WS,
      kind,
      ...(recordSpan === undefined ? {} : { span: recordSpan }),
      analyzerId: "causoryn-indexing",
      analyzerVersion: "1",
      rationale,
    };
    return { id: evidenceId(input), kind, ...(recordSpan === undefined ? {} : { span: recordSpan }), analyzerId: input.analyzerId, analyzerVersion: input.analyzerVersion, rationale };
  };
  const anchor = record("inventory", "package manifest: marks this directory as a package root", true);
  const containment = record("inventory", "module layer: the directory lies under the package root", true);
  const marker = record("module-layer:IMPORTS", "module layer: derived from IMPORTS edges between files", false);

  const contains = (from: GraphNode, to: GraphNode, evidenceIds: readonly string[]): GraphEdge =>
    createEdge({ workspaceId: WS, kind: "CONTAINS", from: from.id, to: to.id, resolution: "verified", evidenceIds });
  const edges: GraphEdge[] = [contains(workspace, packageNode, [anchor.id])];
  for (const [directory, node] of modules) {
    edges.push(contains(packageNode, node, [containment.id]));
    for (const file of plain.nodes.filter((n) => n.kind === "File" && n.qualifiedName.startsWith(`${directory}/`))) {
      const fileEvidence = plain.edges.find((edge) => edge.kind === "CONTAINS" && edge.to === file.id)?.evidenceIds ?? [];
      edges.push(contains(node, fileNode(file.qualifiedName), fileEvidence));
    }
  }
  const importsEvidence =
    plain.edges.find((edge) => edge.kind === "IMPORTS")?.evidenceIds[0] ?? "missing-imports-evidence";
  edges.push(
    createEdge({
      workspaceId: WS,
      kind: "DEPENDS_ON",
      from: (modules.get("src/api") as GraphNode).id,
      to: (modules.get("src/orders") as GraphNode).id,
      resolution: "verified",
      evidenceIds: [marker.id, importsEvidence],
    }),
    createEdge({
      workspaceId: WS,
      kind: "DEPENDS_ON",
      from: (modules.get("src/orders") as GraphNode).id,
      to: (modules.get("src/billing") as GraphNode).id,
      resolution: "unresolved",
      evidenceIds: [marker.id, plain.edges.find((edge) => edge.kind === "CALLS")?.evidenceIds[0] ?? "missing-calls-evidence"],
    }),
  );
  return {
    meta: plain.meta,
    nodes: [...plain.nodes, packageNode, ...modules.values()],
    edges: [...plain.edges, ...edges],
    evidence: [...plain.evidence, anchor, containment, marker],
  };
}
