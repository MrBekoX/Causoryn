/**
 * Spec-grounded edge-case mock project tests for Python web routes
 * (FastAPI, Flask, Starlette 1.0 vs 0.x) and test discovery (pytest 8/9,
 * conftest.py, parametrize, unittest, runner-config limits) (Causoryn 0.6.0 audit).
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
}, 60_000);

async function indexPythonProject(
  files: Readonly<Record<string, string>>,
  maxFiles = 2_000,
): Promise<{
  readonly snapshot: SnapshotGraph;
  readonly warnings: readonly string[];
  readonly state: string;
}> {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-py-rt-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  const service = new IndexService({
    workspaceId: "ws-audit-py-rt",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters: createDefaultIndexingAdapters(),
    clock: () => "2026-12-11T00:00:00.000Z",
    limits: { maxFiles },
  });
  const result = await service.runIndexAsync(root);
  return { snapshot: result.snapshot, warnings: result.warnings, state: result.snapshot.meta.state };
}

function edgesByName(
  snapshot: SnapshotGraph,
  kind: GraphEdge["kind"],
  fromQn?: string,
  toQn?: string,
): Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> {
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const matches: Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> = [];
  for (const edge of snapshot.edges) {
    if (edge.kind !== kind) continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (fromQn !== undefined && from.qualifiedName !== fromQn) continue;
    if (toQn !== undefined && to.qualifiedName !== toQn) continue;
    matches.push({ edge, from, to });
  }
  return matches;
}

describe.skipIf(!pythonAvailable)(
  "Python edge-case audit: FastAPI/Flask/Starlette routes and pytest/unittest discovery",
  { timeout: 120_000 },
  () => {
    /**
     * PY-01a (also audit A-08) — Starlette 1.0 removed @app.route
     * Spec: Starlette 1.0 Routing https://www.starlette.io/routing/
     * Causoryn cross-version honesty invariant: docs/en/language-analyzers.md:283
     */
    it("GAP: PY-01a caps legacy Starlette @app.route() to heuristic instead of verified (removed in Starlette 1.0)", async () => {
      const { snapshot } = await indexPythonProject({
        "legacy_starlette.py": [
          "from starlette.applications import Starlette",
          "",
          "app = Starlette()",
          "",
          '@app.route("/legacy")',
          "async def legacy(request):",
          "    return request",
          "",
        ].join("\n"),
      });

      const routes = edgesByName(snapshot, "ROUTES_TO", "GET /legacy", "legacy_starlette.legacy");
      expect(routes).toHaveLength(1);
      expect(
        routes[0]?.edge.resolution,
        "Starlette 1.0 removed @app.route (AttributeError); emitting verified violates Causoryn cross-version honesty",
      ).toBe("heuristic");
    });

    /**
     * PY-01b — Standard Starlette 1.0 routing via Starlette(routes=[Route(...)]) & app.add_route(...)
     * Spec: Starlette 1.0 Routing https://www.starlette.io/routing/
     */
    it("GAP: PY-01b models Starlette 1.0 Route(...) / app.add_route(...) registrations or emits explicit warnings", async () => {
      const { snapshot, warnings } = await indexPythonProject({
        "modern_starlette.py": [
          "from starlette.applications import Starlette",
          "from starlette.routing import Route",
          "",
          "async def modern(request):",
          "    return request",
          "",
          "async def added(request):",
          "    return request",
          "",
          'app = Starlette(routes=[Route("/modern", modern)])',
          'app.add_route("/added", added)',
          "",
        ].join("\n"),
      });

      const modernRoute = edgesByName(
        snapshot,
        "ROUTES_TO",
        "GET /modern",
        "modern_starlette.modern",
      );
      const addedRoute = edgesByName(snapshot, "ROUTES_TO", "GET /added", "modern_starlette.added");
      const hasStarletteWarning = warnings.some((warning) => /starlette|route|add_route/i.test(warning));

      expect(
        modernRoute.length > 0 && addedRoute.length > 0 || hasStarletteWarning,
        "Starlette 1.0 Route() and app.add_route() must emit Endpoint/ROUTES_TO or an explicit unmodeled-route warning (never silently drop both)",
      ).toBe(true);
    });

    /**
     * PY-13 (regression) — FastAPI APIRouter + include_router + add_api_route + mount,
     * Flask Blueprint + url_prefix override + create_app factory + MethodView.as_view
     * Spec: https://fastapi.tiangolo.com/tutorial/bigger-applications/
     *       https://flask.palletsprojects.com/en/stable/blueprints/
     *       https://flask.palletsprojects.com/en/stable/views/
     */
    it("PY-13 resolves FastAPI routers/add_api_route/mount and Flask Blueprints/factory/MethodView routes", async () => {
      const { snapshot } = await indexPythonProject({
        "api_fastapi.py": [
          "from fastapi import FastAPI, APIRouter",
          "",
          "app = FastAPI()",
          'router = APIRouter(prefix="/orders")',
          "",
          '@router.get("/{order_id}")',
          "def get_order(order_id: str):",
          "    return order_id",
          "",
          "def health():",
          "    return {'ok': True}",
          "",
          'app.add_api_route("/health", health, methods=["GET"])',
          'app.include_router(router, prefix="/api/v1")',
          "",
          "sub = FastAPI()",
          '@sub.get("/ping")',
          "def sub_ping():",
          "    return 'pong'",
          'app.mount("/sub", sub)',
          "",
        ].join("\n"),
        "api_flask.py": [
          "from flask import Blueprint, Flask",
          "from flask.views import MethodView",
          "",
          'bp = Blueprint("items", __name__, url_prefix="/old")',
          "",
          '@bp.route("/list", methods=["GET", "POST"])',
          "def list_items():",
          "    return []",
          "",
          "class ItemView(MethodView):",
          "    def get(self):",
          "        return 'g'",
          "    def delete(self):",
          "        return 'd'",
          "",
          "def create_app():",
          "    flask_app = Flask(__name__)",
          '    flask_app.register_blueprint(bp, url_prefix="/v2")',
          '    flask_app.add_url_rule("/item", view_func=ItemView.as_view("item"))',
          "    return flask_app",
          "",
        ].join("\n"),
      });

      // FastAPI verified routes
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /api/v1/orders/{order_id}", "api_fastapi.get_order")[0]
          ?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /health", "api_fastapi.health")[0]?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /sub/ping", "api_fastapi.sub_ping")[0]?.edge.resolution,
      ).toBe("verified");

      // Flask Blueprint url_prefix override in create_app() factory + MethodView
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /v2/list", "api_flask.list_items")[0]?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "POST /v2/list", "api_flask.list_items")[0]?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /item", "api_flask.ItemView.get")[0]?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "DELETE /item", "api_flask.ItemView.delete")[0]?.edge
          .resolution,
      ).toBe("verified");
    });

    /**
     * PY-14 (regression) — pytest 9 native [tool.pytest], classes, parametrize,
     * fixtures, __init__/__test__=False/dataclass exclusions, and unittest.TestCase discovery
     * Spec: https://docs.pytest.org/en/stable/explanation/goodpractices.html#conventions-for-python-test-discovery
     *       https://docs.pytest.org/en/stable/reference/customize.html
     *       https://docs.python.org/3/library/unittest.html#test-discovery
     */
    it("PY-14 discovers pytest parametrize/classes/exclusions and unittest.TestCase with TESTS edges", async () => {
      const { snapshot } = await indexPythonProject({
        "pyproject.toml": [
          "[tool.pytest]",
          'python_files = ["test_*.py", "*_test.py"]',
          "",
        ].join("\n"),
        "calc.py": "def add(a, b):\n    return a + b\n",
        "tests/__init__.py": "",
        "tests/test_calc.py": [
          "from dataclasses import dataclass",
          "import pytest",
          "import unittest",
          "from calc import add",
          "",
          "@pytest.fixture",
          "def test_not_a_test_fixture():",
          "    return 1",
          "",
          '@pytest.mark.parametrize("a,b", [(1, 2), (3, 4)])',
          "def test_add_param(a, b):",
          "    assert add(a, b) > 0",
          "",
          "class TestValid:",
          "    def test_ok(self):",
          "        assert add(1, 1) == 2",
          "",
          "class TestWithInit:",
          "    def __init__(self):",
          "        pass",
          "    def test_skipped(self):",
          "        pass",
          "",
          "@dataclass",
          "class TestData:",
          "    x: int = 1",
          "    def test_skipped_dc(self):",
          "        pass",
          "",
          "class TestDisabled:",
          "    __test__ = False",
          "    def test_disabled(self):",
          "        pass",
          "",
          "class CalcUnitCase(unittest.TestCase):",
          "    def test_unit_add(self):",
          "        self.assertEqual(add(2, 2), 4)",
          "",
        ].join("\n"),
      });

      const testQns = new Set(
        snapshot.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName),
      );

      expect(testQns.has("tests.test_calc.test_add_param")).toBe(true);
      expect(testQns.has("tests.test_calc.TestValid.test_ok")).toBe(true);
      expect(testQns.has("tests.test_calc.CalcUnitCase.test_unit_add")).toBe(true);

      // Excluded items MUST NOT become Test nodes
      expect(testQns.has("tests.test_calc.test_not_a_test_fixture")).toBe(false);
      expect(testQns.has("tests.test_calc.TestWithInit.test_skipped")).toBe(false);
      expect(testQns.has("tests.test_calc.TestData.test_skipped_dc")).toBe(false);
      expect(testQns.has("tests.test_calc.TestDisabled.test_disabled")).toBe(false);

      // TESTS edges from discovered tests to calc.add
      expect(
        edgesByName(snapshot, "TESTS", "tests.test_calc.test_add_param", "calc.add"),
      ).toHaveLength(1);
      expect(
        edgesByName(snapshot, "TESTS", "tests.test_calc.CalcUnitCase.test_unit_add", "calc.add"),
      ).toHaveLength(1);
    });

    /**
     * PY-16 (extra edge case discovered via audit) — conftest.py `collect_ignore = [...]`
     * still emits heuristic `Test` nodes for explicitly excluded test files, contradicting
     * pytest collection semantics and docs/en/language-analyzers.md:159 & PROTOCOL.md:756-757
     * ("a rule that excludes a file or directory means no Test node at all").
     * Spec: https://docs.pytest.org/en/stable/reference/customize.html (collect_ignore)
     * Source: native/python-worker/causoryn_pyworker/runner.py:475-476
     */
    it("GAP: PY-16 emits no Test node for files explicitly excluded by conftest.py collect_ignore", async () => {
      const { snapshot } = await indexPythonProject({
        "tests/__init__.py": "",
        "tests/conftest.py": 'collect_ignore = ["test_ignored.py"]\n',
        "tests/test_ignored.py": "def test_never_collected():\n    assert True\n",
        "tests/test_kept.py": "def test_collected():\n    assert True\n",
      });

      const testNodes = snapshot.nodes.filter((node) => node.kind === "Test");
      const testQns = new Set(testNodes.map((node) => node.qualifiedName));

      expect(testQns.has("tests.test_kept.test_collected")).toBe(true);
      expect(
        testQns.has("tests.test_ignored.test_never_collected"),
        'conftest.py collect_ignore = ["test_ignored.py"] explicitly excludes test_ignored.py; docs/en/language-analyzers.md:159 & PROTOCOL.md:756-757 forbid emitting any Test node',
      ).toBe(false);
    });

    /**
     * PY-15 (audit A-04) — Host runner-config.ts sends >1,000 pytest config files,
     * triggering worker LIMIT_EXCEEDED and wiping out the entire Python analysis
     * Spec: native/python-worker/PROTOCOL.md §2 runnerConfig (at most 1000 entries)
     * Source: adapters/python/src/runner-config.ts vs native/python-worker/causoryn_pyworker/validation.py:21
     */
    it("GAP: PY-15 caps runnerConfig files at <= 1,000 in host adapter instead of crashing worker with LIMIT_EXCEEDED", async () => {
      const files: Record<string, string> = {
        "app.py": "def helper():\n    return 1\n\ndef entry():\n    return helper()\n",
      };
      // 1,001 subdirectories each with a pytest.ini and a tiny .py file so runner-config visits them
      for (let i = 0; i < 1001; i += 1) {
        const dir = `pkgs/p${String(i).padStart(4, "0")}`;
        files[`${dir}/pytest.ini`] = "[pytest]\n";
        files[`${dir}/m.py`] = "x = 1\n";
      }

      const { snapshot, warnings } = await indexPythonProject(files, 5_000);
      const entryCall = edgesByName(snapshot, "CALLS", "app.entry", "app.helper");
      const hitLimitExceeded = warnings.some((warning) => warning.includes("LIMIT_EXCEEDED"));

      expect(
        hitLimitExceeded,
        "adapter must cap runnerConfig.files at <= 1000 with truncation warning rather than triggering worker LIMIT_EXCEEDED",
      ).toBe(false);
      expect(
        entryCall,
        "Python worker must stay available and still resolve app.entry -> app.helper",
      ).toHaveLength(1);
    });
  },
);
