import { describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { WIKI_MODULE_PAGE_LIMIT } from "../src/projection-context.js";
import { projectWiki } from "../src/projection.js";
import type { WikiProjection } from "../src/schema.js";

/**
 * Module pages (the derived Package/Module layer) are bounded like component and symbol pages:
 * at most WIKI_MODULE_PAGE_LIMIT pages, the modules with the most files first (then by name), and
 * the cut is reported in the build warnings instead of silently producing thousands of pages.
 */
const WS = "ws_wiki_module_limit";
const CREATED_AT = "2026-12-05T09:00:00.000Z";
const BUILT_AT = "2026-12-05T09:05:00.000Z";

type NodeInput = Parameters<typeof createSnapshot>[0]["nodes"][number];
type EdgeInput = Parameters<typeof createSnapshot>[0]["edges"][number];

function span(relativePath: string) {
  return { relativePath, startLine: 1, endLine: 1, sourceHash: `sha256:${relativePath}` };
}

/** `count` modules named m000..; the first `fewFiles` of them own one file, the rest two. */
function layeredGraph(count: number, fewFiles: number): SnapshotGraph {
  const nodes: NodeInput[] = [{ kind: "Workspace", qualifiedName: "big" }];
  const edges: EdgeInput[] = [];
  for (let index = 0; index < count; index += 1) {
    const directory = `m${String(index).padStart(3, "0")}`;
    nodes.push({ kind: "Module", qualifiedName: directory });
    const files = index < fewFiles ? 1 : 2;
    for (let file = 0; file < files; file += 1) {
      const path = `${directory}/f${String(file)}.ts`;
      nodes.push({ kind: "File", qualifiedName: path, location: span(path), language: "typescript" });
      edges.push({
        kind: "CONTAINS",
        from: { kind: "Module", qualifiedName: directory },
        to: { kind: "File", qualifiedName: path },
        resolution: "verified",
        evidence: [
          {
            kind: "inventory",
            span: span(path),
            analyzerId: "causoryn-indexing",
            analyzerVersion: "test",
            rationale: "fixture containment",
          },
        ],
      });
    }
  }
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "r1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: CREATED_AT,
    nodes,
    edges,
  });
}

const modulePages = (projection: WikiProjection): string[] =>
  projection.pages.filter((page) => page.kind === "module").map((page) => page.title);

describe("wiki module pages are bounded", () => {
  it("exposes a limit of 500 pages", () => {
    expect(WIKI_MODULE_PAGE_LIMIT).toBe(500);
  });

  it("caps module pages, keeps the modules with the most files and reports the cut", () => {
    const total = WIKI_MODULE_PAGE_LIMIT + 20;
    const result = projectWiki(layeredGraph(total, 20), { builtAt: BUILT_AT });
    const titles = modulePages(result);
    expect(titles).toHaveLength(WIKI_MODULE_PAGE_LIMIT);
    // The 20 one-file modules (m000..m019) are the ones that were left out.
    expect(titles).not.toContain("m000");
    expect(titles).not.toContain("m019");
    expect(titles).toContain("m020");
    expect(titles).toContain(`m${String(total - 1)}`);
    const warning = result.warnings.find((entry) => entry.includes("Page kind 'module'"));
    expect(warning).toBeDefined();
    expect(warning).toContain(`${String(total)} matching nodes`);
    expect(warning).toContain(`${String(WIKI_MODULE_PAGE_LIMIT)} pages generated`);
    expect(warning).toContain("most files");
  });

  it("ties on the file count break by name", () => {
    const total = WIKI_MODULE_PAGE_LIMIT + 5;
    // Every module owns two files: the five names that sort last are the ones dropped.
    const titles = modulePages(projectWiki(layeredGraph(total, 0), { builtAt: BUILT_AT }));
    expect(titles).toHaveLength(WIKI_MODULE_PAGE_LIMIT);
    expect(titles).toContain("m000");
    expect(titles).toContain(`m${String(WIKI_MODULE_PAGE_LIMIT - 1)}`);
    expect(titles).not.toContain(`m${String(total - 1)}`);
  });

  it("generates every page and no warning while the modules fit the limit", () => {
    const result = projectWiki(layeredGraph(30, 5), { builtAt: BUILT_AT });
    expect(modulePages(result)).toHaveLength(30);
    expect(result.warnings.some((entry) => entry.includes("Page kind 'module'"))).toBe(false);
  });
});
