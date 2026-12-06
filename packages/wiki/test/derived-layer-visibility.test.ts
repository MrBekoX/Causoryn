import { describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { projectWiki } from "../src/projection.js";

/**
 * The derived Package/Module layer shows on the wiki's module pages and in the layer counts, and
 * nowhere else: the coverage page's unresolved report and every page of a symbol or component
 * read the same with and without the layer.
 */
type NodeInput = Parameters<typeof createSnapshot>[0]["nodes"][number];
type EdgeInput = Parameters<typeof createSnapshot>[0]["edges"][number];

function span(relativePath: string) {
  return { relativePath, startLine: 1, endLine: 1, sourceHash: `sha256:${relativePath}` };
}

const DIRECTORIES = ["src/orders", "src/billing"] as const;

function snapshot(withLayer: boolean): SnapshotGraph {
  const nodes: NodeInput[] = [{ kind: "Workspace", qualifiedName: "ws" }];
  const edges: EdgeInput[] = [];
  for (const directory of DIRECTORIES) {
    const file = `${directory}/index.ts`;
    nodes.push(
      { kind: "File", qualifiedName: file, relativePath: file, location: span(file), language: "typescript" },
      { kind: "Function", qualifiedName: `${file}#run`, relativePath: file, location: span(file), language: "typescript" },
    );
    edges.push({
      kind: "DECLARES",
      from: { kind: "File", qualifiedName: file, relativePath: file },
      to: { kind: "Function", qualifiedName: `${file}#run`, relativePath: file },
      resolution: "verified",
      evidence: [{ kind: "ast", span: span(file), analyzerId: "ts", analyzerVersion: "1", rationale: "declares" }],
    });
  }
  edges.push({
    kind: "CALLS",
    from: { kind: "Function", qualifiedName: "src/orders/index.ts#run", relativePath: "src/orders/index.ts" },
    to: { kind: "Function", qualifiedName: "src/billing/index.ts#run", relativePath: "src/billing/index.ts" },
    resolution: "unresolved",
    evidence: [{ kind: "ast", span: span("src/orders/index.ts"), analyzerId: "ts", analyzerVersion: "1", rationale: "call" }],
  });
  if (withLayer) {
    for (const directory of DIRECTORIES) {
      nodes.push({ kind: "Module", qualifiedName: directory });
      edges.push({
        kind: "CONTAINS",
        from: { kind: "Module", qualifiedName: directory },
        to: { kind: "File", qualifiedName: `${directory}/index.ts`, relativePath: `${directory}/index.ts` },
        resolution: "verified",
        evidence: [{ kind: "inventory", span: span(`${directory}/index.ts`), analyzerId: "indexing", analyzerVersion: "1", rationale: "file" }],
      });
    }
    edges.push({
      kind: "DEPENDS_ON",
      from: { kind: "Module", qualifiedName: "src/orders" },
      to: { kind: "Module", qualifiedName: "src/billing" },
      resolution: "unresolved",
      evidence: [{ kind: "module-layer:CALLS", analyzerId: "indexing", analyzerVersion: "1", rationale: "derived" }],
    });
  }
  return createSnapshot({
    workspaceId: "ws_wiki_layer_visibility",
    revision: { id: "r1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes,
    edges,
  });
}

const BUILT_AT = "2026-12-06T09:05:00.000Z";

describe("wiki over a snapshot with the derived module layer", () => {
  const layered = projectWiki(snapshot(true), { builtAt: BUILT_AT });
  const plain = projectWiki(snapshot(false), { builtAt: BUILT_AT });

  it("does not count a derived edge in the unresolved report", () => {
    const unresolved = (projection: typeof layered): unknown =>
      projection.sections.filter((section) => section.sectionKey === "unresolved");
    expect(JSON.stringify(unresolved(plain))).toContain("Unresolved edges: 1");
    expect(unresolved(layered)).toEqual(unresolved(plain));
  });

  it("counts the overview graph line without the layer: the same nodes, edges and evidence as before it", () => {
    const summaryOf = (projection: typeof layered): string =>
      JSON.stringify(projection.sections.filter((section) => section.sectionKey === "summary"));
    const graphLine = /Graph: [0-9]+ node, [0-9]+ edge, [0-9]+ evidence/;
    const plainLine = graphLine.exec(summaryOf(plain))?.[0];
    expect(plainLine).toBeDefined();
    expect(graphLine.exec(summaryOf(layered))?.[0]).toBe(plainLine);
  });

  it("shows the layer in the architecture layers section, which is a deliberate layer surface", () => {
    const layersOf = (projection: typeof layered): string =>
      JSON.stringify(projection.sections.filter((section) => section.sectionKey === "layers"));
    expect(layersOf(layered)).toContain("2 module");
    expect(layersOf(plain)).not.toContain("module");
  });

  it("keeps every symbol page the same and adds module pages only", () => {
    const withoutModules = layered.pages.filter((page) => page.kind !== "module").map((page) => page.title);
    expect(withoutModules).toEqual(plain.pages.map((page) => page.title));
    expect(layered.pages.filter((page) => page.kind === "module").map((page) => page.title)).toEqual([
      "src/billing",
      "src/orders",
    ]);
  });
});
