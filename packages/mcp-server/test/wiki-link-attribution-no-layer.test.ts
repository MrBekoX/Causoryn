import { createSnapshot, type SnapshotEdgeInput, type SnapshotGraph, type SnapshotNodeInput } from "@causoryn/domain";
import { projectWiki } from "@causoryn/wiki";
import { describe, expect, it } from "vitest";

import { buildLinkDrafts } from "../src/tools/wiki/link-drafts.js";

/**
 * WP4 fix round 1 — C5, on a snapshot WITHOUT the Module/Package layer (a snapshot loaded from a
 * committed `architecture-snapshot.json` written before the layer existed, or one whose layer
 * was left out by a cap): a file-level IMPORTS edge is only turned into a wiki link when the
 * granularity is true. A file that declares exactly one page gets the link; a file that declares
 * several pages (or none) does not get an arbitrary fan-out, the imports are counted and
 * reported instead.
 *
 * With the layer, files roll up to their Module page instead (wiki-link-attribution.test.ts).
 *
 * Evidence: TŞ v2.1 §16A.1 (links carry evidence, no invented relations), ADR-010.
 */

const NOW = "2026-12-05T10:00:00.000Z";

function file(relativePath: string): SnapshotNodeInput {
  return {
    kind: "File",
    qualifiedName: relativePath,
    relativePath,
    language: "typescript",
    location: { relativePath, startLine: 1, endLine: 1, sourceHash: `sha256:${relativePath}` },
  };
}

function fn(name: string, relativePath: string): SnapshotNodeInput {
  return {
    kind: "Function",
    qualifiedName: name,
    relativePath,
    language: "typescript",
    location: { relativePath, startLine: 1, endLine: 3, sourceHash: `sha256:${name}` },
  };
}

function contains(relativePath: string, name: string): SnapshotEdgeInput {
  return {
    kind: "CONTAINS",
    from: { kind: "File", qualifiedName: relativePath, relativePath },
    to: { kind: "Function", qualifiedName: name, relativePath },
    resolution: "verified",
    evidence: [span(relativePath, `contains ${name}`)],
  };
}

function span(relativePath: string, rationale: string) {
  return {
    kind: "ast",
    span: { relativePath, startLine: 1, endLine: 1, sourceHash: `sha256:${relativePath}` },
    analyzerId: "test",
    analyzerVersion: "0",
    rationale,
  };
}

function imports(from: string, to: string): SnapshotEdgeInput {
  return {
    kind: "IMPORTS",
    from: { kind: "File", qualifiedName: from, relativePath: from },
    to: { kind: "File", qualifiedName: to, relativePath: to },
    resolution: "heuristic",
    evidence: [span(from, `import ${to}`)],
  };
}

/** soloA -> soloB (both single-declaration files); soloA -> multi.ts and multi-user.ts -> soloB are not attributable. */
function fanoutSnapshot(): SnapshotGraph {
  const files = ["src/solo-b.ts", "src/solo-a.ts", "src/multi.ts", "src/multi-user.ts"];
  const declarations: ReadonlyArray<readonly [string, string]> = [
    ["src/solo-b.ts", "soloB"],
    ["src/solo-a.ts", "soloA"],
    ["src/multi.ts", "multiOne"],
    ["src/multi.ts", "multiTwo"],
    ["src/multi-user.ts", "userOne"],
    ["src/multi-user.ts", "userTwo"],
  ];
  return createSnapshot({
    workspaceId: "ws-link-no-layer",
    revision: { id: "rev", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: NOW,
    nodes: [
      { kind: "Workspace", qualifiedName: "ws-link-no-layer" },
      ...files.map(file),
      ...declarations.map(([path, name]) => fn(name, path)),
    ],
    edges: [
      ...declarations.map(([path, name]) => contains(path, name)),
      imports("src/solo-a.ts", "src/solo-b.ts"),
      imports("src/solo-a.ts", "src/multi.ts"),
      imports("src/multi-user.ts", "src/solo-b.ts"),
    ],
  });
}

describe("file-level imports and wiki links (C5) — snapshot without the Module layer", () => {
  it("links only single-declaration files, never fans out to several pages, and reports the unattributed imports", () => {
    const graph = fanoutSnapshot();
    expect(graph.nodes.some((node) => node.kind === "Module")).toBe(false);
    const projection = projectWiki(graph, { builtAt: NOW });
    const warnings: string[] = [];
    const drafts = buildLinkDrafts(graph, projection, warnings);

    const pageOf = (title: string): string => {
      const page = projection.pages.find((entry) => entry.title === title);
      expect(page, `page ${title}`).toBeDefined();
      return (page as { id: string }).id;
    };
    const depends = drafts.filter((link) => link.kind === "DEPENDS_ON");
    const soloA = pageOf("soloA");
    const soloB = pageOf("soloB");
    expect(depends.filter((link) => link.fromPageId === soloA && link.toRef === soloB)).toHaveLength(1);

    const multiPages = ["multiOne", "multiTwo", "userOne", "userTwo"].map(pageOf);
    for (const link of depends) {
      expect(multiPages, `no guessed link from ${link.fromPageId}`).not.toContain(link.fromPageId);
      expect(multiPages).not.toContain(link.toRef);
      // an inference from a file import is never presented as verified
      expect(link.resolution).not.toBe("verified");
    }
    expect(depends).toHaveLength(1);

    const note = warnings.find((message) => message.includes("not attributed to a page"));
    expect(note, `warnings: ${JSON.stringify(warnings)}`).toBeDefined();
    expect(note).toMatch(/^2 file-level imports not attributed to a page/);
  });
});
