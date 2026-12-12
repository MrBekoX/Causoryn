/**
 * Spec-grounded edge-case mock project tests for Python imports:
 * PyPA src/ layout, relative imports, star imports, conditional / TYPE_CHECKING
 * imports, and package __init__.py re-exports (Causoryn 0.6.0 audit).
 *
 * Drives the real indexing pipeline (`IndexService.runIndexAsync` ->
 * `adapters/python` -> `native/python-worker/worker.py` -> `createSnapshot`).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode, SnapshotGraph } from "@causoryn/domain";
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

async function indexPythonProject(
  files: Readonly<Record<string, string>>,
): Promise<{ readonly snapshot: SnapshotGraph; readonly warnings: readonly string[] }> {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-py-imp-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  const service = new IndexService({
    workspaceId: "ws-audit-py-imp",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters: createDefaultIndexingAdapters(),
    clock: () => "2026-12-11T00:00:00.000Z",
    limits: { maxFiles: 2_000 },
  });
  const result = await service.runIndexAsync(root);
  return { snapshot: result.snapshot, warnings: result.warnings };
}

function edgesByName(
  snapshot: SnapshotGraph,
  kind: GraphEdge["kind"],
  fromQn: string,
  toQn?: string,
): Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> {
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const matches: Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> = [];
  for (const edge of snapshot.edges) {
    if (edge.kind !== kind) continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (from.qualifiedName !== fromQn) continue;
    if (toQn !== undefined && to.qualifiedName !== toQn) continue;
    matches.push({ edge, from, to });
  }
  return matches;
}

describe.skipIf(!pythonAvailable)(
  "Python edge-case audit: imports, src-layout, re-exports, conditional/star imports",
  { timeout: 120_000 },
  () => {
    /**
     * PY-04 — Standard PyPA src/ layout breaks workspace absolute imports
     * Spec: PyPA Packaging User Guide — src layout vs flat layout
     * https://packaging.python.org/en/latest/discussions/src-layout-vs-flat-layout/
     * Python Language Reference §5 The import system https://docs.python.org/3/reference/import.html
     */
    it("GAP: PY-04 resolves workspace imports and cross-module calls under standard PyPA src/ layout", async () => {
      const { snapshot } = await indexPythonProject({
        "pyproject.toml": [
          "[build-system]",
          'requires = ["setuptools"]',
          'build-backend = "setuptools.build_meta"',
          "",
          "[tool.setuptools.packages.find]",
          'where = ["src"]',
          "",
        ].join("\n"),
        "src/orders/__init__.py": "",
        "src/orders/repo.py": "def save(order_id):\n    return order_id\n",
        "src/orders/service.py": [
          "from orders.repo import save",
          "",
          "def create(order_id):",
          "    return save(order_id)",
          "",
        ].join("\n"),
      });

      const fileImport = edgesByName(
        snapshot,
        "IMPORTS",
        "src/orders/service.py",
        "src/orders/repo.py",
      );
      expect(
        fileImport,
        "from orders.repo import save under pyproject.toml where=['src'] must emit IMPORTS to src/orders/repo.py",
      ).toHaveLength(1);

      const callEdges = edgesByName(snapshot, "CALLS", "src.orders.service.create").filter(
        ({ to }) => to.kind === "Function" && to.location?.relativePath === "src/orders/repo.py",
      );
      expect(
        callEdges,
        "create() calling save() imported from src/orders/repo.py must target the workspace Function, not UnknownExternal",
      ).toHaveLength(1);
    });

    /**
     * PY-10 (extra edge case) — Conditional try/except ImportError fallback imports
     * Spec: Python Language Reference §5 The import system
     * https://docs.python.org/3/reference/import.html
     */
    it("GAP: PY-10 resolves calls through try/except ImportError fallback imports as heuristic candidates", async () => {
      const { snapshot } = await indexPythonProject({
        "fast_impl.py": "def compute(x):\n    return x * 2\n",
        "slow_impl.py": "def compute(x):\n    return x + x\n",
        "caller.py": [
          "try:",
          "    from fast_impl import compute",
          "except ImportError:",
          "    from slow_impl import compute",
          "",
          "def run(v):",
          "    return compute(v)",
          "",
        ].join("\n"),
      });

      // IMPORTS edges exist for both modules (except branch is heuristic)
      expect(edgesByName(snapshot, "IMPORTS", "caller.py", "fast_impl.py")).toHaveLength(1);
      const slowImport = edgesByName(snapshot, "IMPORTS", "caller.py", "slow_impl.py");
      expect(slowImport).toHaveLength(1);
      expect(slowImport[0]?.edge.resolution).toBe("heuristic");

      // Call to compute(v) should resolve as heuristic to workspace candidate(s), NOT unresolved UnknownExternal
      const calls = edgesByName(snapshot, "CALLS", "caller.run");
      const workspaceTargets = calls.filter(({ to }) => to.kind === "Function");
      expect(
        workspaceTargets.length,
        "compute(v) imported via try/except ImportError should link heuristically to fast_impl.compute / slow_impl.compute, not degrade to unresolved",
      ).toBeGreaterThan(0);
    });

    /**
     * PY-12 (extra edge case) — Calling a workspace function imported via `from mod import *`
     * Spec: Python Language Reference §7.11 The import statement (wildcard imports)
     * https://docs.python.org/3/reference/simple_stmts.html#the-import-statement
     */
    it("GAP: PY-12 resolves calls to workspace symbols imported via star import (`from helpers import *`) as heuristic", async () => {
      const { snapshot } = await indexPythonProject({
        "helpers.py": [
          '__all__ = ["compute"]',
          "",
          "def compute(x):",
          "    return x + 1",
          "",
        ].join("\n"),
        "app.py": [
          "from helpers import *",
          "",
          "def run(v):",
          "    return compute(v)",
          "",
        ].join("\n"),
      });

      expect(edgesByName(snapshot, "IMPORTS", "app.py", "helpers.py")).toHaveLength(1);
      const calls = edgesByName(snapshot, "CALLS", "app.run", "helpers.compute");
      expect(
        calls,
        "compute(v) exported in helpers.__all__ and brought in via `from helpers import *` should emit a heuristic CALLS edge to helpers.compute rather than unresolved",
      ).toHaveLength(1);
      expect(calls[0]?.edge.resolution).toBe("heuristic");
    });

    /**
     * PY-11 (regression) — Relative imports, __init__.py re-exports, TYPE_CHECKING /
     * sys.platform conditional imports, attribute-vs-submodule disambiguation, and
     * star-import rebinding uncertainty
     * Spec: Python Language Reference §5 https://docs.python.org/3/reference/import.html
     */
    it("PY-11 handles relative imports, __init__ re-exports, TYPE_CHECKING/platform guards, and star-import rebinding", async () => {
      const { snapshot } = await indexPythonProject({
        "pkg/__init__.py": [
          "from .models import BaseEntity",
          "shadow = 1",
          "",
        ].join("\n"),
        "pkg/models.py": "class BaseEntity:\n    pass\n",
        "pkg/shadow.py": "def noop():\n    pass\n",
        "pkg/sub/__init__.py": "",
        "pkg/sub/worker.py": [
          "from typing import TYPE_CHECKING",
          "import sys",
          "from .. import BaseEntity",
          "from pkg import shadow",
          "from . import sibling",
          "",
          "if TYPE_CHECKING:",
          "    from . import typing_only",
          "",
          "if sys.platform == 'win32':",
          "    from . import win_only",
          "",
          "class Worker(BaseEntity):",
          "    def run(self):",
          "        sibling.ping()",
          "",
        ].join("\n"),
        "pkg/sub/sibling.py": "def ping():\n    return True\n",
        "pkg/sub/typing_only.py": "class Hints:\n    pass\n",
        "pkg/sub/win_only.py": "def win_call():\n    pass\n",
        "star_rebind.py": [
          "def target():",
          "    return 1",
          "",
          "from external_unknown import *",
          "",
          "def caller():",
          "    return target()",
          "",
        ].join("\n"),
      });

      // Relative import `from . import sibling` -> verified File->File IMPORTS
      const relSibling = edgesByName(
        snapshot,
        "IMPORTS",
        "pkg/sub/worker.py",
        "pkg/sub/sibling.py",
      );
      expect(relSibling).toHaveLength(1);
      expect(relSibling[0]?.edge.resolution).toBe("verified");

      // __init__.py re-export INHERITS: Worker -> pkg.models.BaseEntity (verified)
      const reexportInherits = edgesByName(
        snapshot,
        "INHERITS",
        "pkg.sub.worker.Worker",
        "pkg.models.BaseEntity",
      );
      expect(reexportInherits).toHaveLength(1);
      expect(reexportInherits[0]?.edge.resolution).toBe("verified");

      // TYPE_CHECKING and sys.platform imports MUST be heuristic, NEVER verified
      const tcImport = edgesByName(
        snapshot,
        "IMPORTS",
        "pkg/sub/worker.py",
        "pkg/sub/typing_only.py",
      );
      expect(tcImport).toHaveLength(1);
      expect(tcImport[0]?.edge.resolution).toBe("heuristic");

      const platImport = edgesByName(
        snapshot,
        "IMPORTS",
        "pkg/sub/worker.py",
        "pkg/sub/win_only.py",
      );
      expect(platImport).toHaveLength(1);
      expect(platImport[0]?.edge.resolution).toBe("heuristic");

      // `from pkg import shadow` when pkg/__init__.py binds `shadow`: pkg/__init__.py verified, pkg/shadow.py heuristic
      const shadowPkg = edgesByName(snapshot, "IMPORTS", "pkg/sub/worker.py", "pkg/__init__.py");
      expect(shadowPkg).toHaveLength(1);
      expect(shadowPkg[0]?.edge.resolution).toBe("verified");
      const shadowSubmod = edgesByName(snapshot, "IMPORTS", "pkg/sub/worker.py", "pkg/shadow.py");
      expect(shadowSubmod).toHaveLength(1);
      expect(shadowSubmod[0]?.edge.resolution).toBe("heuristic");

      // Unknown star import may rebind target -> caller -> target must be heuristic
      const starTarget = edgesByName(snapshot, "CALLS", "star_rebind.caller", "star_rebind.target");
      expect(starTarget).toHaveLength(1);
      expect(starTarget[0]?.edge.resolution).toBe("heuristic");
    });
  },
);
