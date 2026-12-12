/**
 * End-to-end IndexService regression test for Python duplicate-edge resolution dedup (NEW-01).
 *
 * Drives the full indexing pipeline (`IndexService.runIndexAsync` with `InMemoryGraphRepository`)
 * on a Python package whose module imports `..models` both unconditionally (`verified`) and inside
 * `if TYPE_CHECKING:` (`heuristic`), in both source orders. Verifies publishing succeeds without
 * `graph/duplicate-edge` and yields one verified `IMPORTS` edge keeping both evidence spans.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { IndexService } from "@causoryn/indexing";
import { createDefaultIndexingAdapters } from "@causoryn/mcp-server";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

const pythonAvailable =
  spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;

const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeProject(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-py-dup-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return root;
}

function fixtureFiles(typeCheckingFirst: boolean): Record<string, string> {
  const researchModels = typeCheckingFirst
    ? [
        "from typing import TYPE_CHECKING",
        "",
        "if TYPE_CHECKING:",
        "    from ..models import TypedDetail",
        "",
        "from ..models import BaseRecord",
        "",
        "class ResearchModel(BaseRecord):",
        '    detail: "TypedDetail"',
        "",
      ].join("\n")
    : [
        "from typing import TYPE_CHECKING",
        "from ..models import BaseRecord",
        "",
        "if TYPE_CHECKING:",
        "    from ..models import TypedDetail",
        "",
        "class ResearchModel(BaseRecord):",
        '    detail: "TypedDetail"',
        "",
      ].join("\n");

  return {
    "pkg/__init__.py": "",
    "pkg/models/__init__.py": "class BaseRecord:\n    pass\n\nclass TypedDetail:\n    pass\n",
    "pkg/research/__init__.py": "",
    "pkg/research/models.py": researchModels,
  };
}

describe.skipIf(!pythonAvailable)(
  "IndexService Python edge deduplication across resolutions (NEW-01)",
  { timeout: 120_000 },
  () => {
    for (const [label, typeCheckingFirst, expectedLines] of [
      ["unconditional import before TYPE_CHECKING block", false, [2, 5]],
      ["TYPE_CHECKING block before unconditional import", true, [4, 6]],
    ] as const) {
      it(`publishes snapshot without graph/duplicate-edge (${label})`, async () => {
        const root = writeProject(fixtureFiles(typeCheckingFirst));
        const service = new IndexService({
          workspaceId: typeCheckingFirst ? "ws-py-dedup-tc-first" : "ws-py-dedup-uncond-first",
          policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
          repository: new InMemoryGraphRepository(),
          adapters: createDefaultIndexingAdapters(),
          clock: () => "2026-12-11T00:00:00.000Z",
          limits: { maxFiles: 2_000 },
        });

        const run = await service.runIndexAsync(root);
        expect(run.outcome).toBe("published");
        expect(run.published).toBe(true);
        expect(run.snapshot.meta.state).toBe("ready");

        const nodeById = new Map(run.snapshot.nodes.map((node) => [node.id, node]));
        const evidenceById = new Map(run.snapshot.evidence.map((item) => [item.id, item]));
        const imports = run.snapshot.edges.filter(
          (edge) =>
            edge.kind === "IMPORTS" &&
            nodeById.get(edge.from)?.kind === "File" &&
            nodeById.get(edge.from)?.qualifiedName === "pkg/research/models.py" &&
            nodeById.get(edge.to)?.kind === "File" &&
            nodeById.get(edge.to)?.qualifiedName === "pkg/models/__init__.py",
        );

        expect(imports).toHaveLength(1);
        const edge = imports[0]!;
        expect(edge.resolution).toBe("verified");
        expect(edge.ambiguity).toBeUndefined();
        expect(edge.evidenceIds).toHaveLength(2);

        const spanLines = edge.evidenceIds
          .map((id) => evidenceById.get(id)?.span?.startLine)
          .filter((line): line is number => typeof line === "number")
          .sort((a, b) => a - b);
        expect(spanLines).toEqual([...expectedLines]);
      });
    }
  },
);
