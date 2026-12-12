/**
 * Regression tests for Python worker edge deduplication across resolutions (NEW-01).
 *
 * Domain `edgeId` hashes `(workspaceId, kind, from, to)` without `resolution`.
 * When a Python module imports the same workspace target both unconditionally
 * (`verified`) and inside `if TYPE_CHECKING:` (`heuristic`), the worker must emit
 * a single `IMPORTS` edge at the highest resolution (`verified`), drop `ambiguity`,
 * and retain both evidence spans regardless of source order.
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createSnapshot } from "@causoryn/domain";
import { analyzePythonWorkspace, type PythonSourceFile } from "../src/index.js";

const WORKER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "native", "python-worker");

const pythonAvailable =
  spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;

function runCollectorProbe(scriptLines: readonly string[]): Record<string, unknown> {
  const script = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[1])",
    "import causoryn_pyworker.collector as collector_mod",
    "from causoryn_pyworker.collector import RequestCollector",
    "from causoryn_pyworker.protocol import MAX_RESPONSE_BYTES, canonical, utf8_size",
    ...scriptLines,
  ].join("\n");
  const result = spawnSync("python", ["-I", "-B", "-c", script, WORKER_DIR], {
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
}

function makeFixture(typeCheckingFirst: boolean): readonly PythonSourceFile[] {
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

  return [
    { path: "pkg/__init__.py", content: "" },
    {
      path: "pkg/models/__init__.py",
      content: "class BaseRecord:\n    pass\n\nclass TypedDetail:\n    pass\n",
    },
    { path: "pkg/research/__init__.py", content: "" },
    { path: "pkg/research/models.py", content: researchModels },
  ];
}

describe.skipIf(!pythonAvailable)(
  "Python worker edge deduplication across resolutions (NEW-01)",
  { timeout: 60_000 },
  () => {
    it("deduplicates unconditional (verified) then TYPE_CHECKING (heuristic) IMPORTS to one verified edge with both evidence spans", async () => {
      const files = makeFixture(false);
      const result = await analyzePythonWorkspace({
        workspaceId: "py-edge-dedup-uncond-first",
        files,
      });

      expect(result.workerAvailable).toBe(true);
      expect(result.state).toBe("ready");

      const importEdges = result.edges.filter(
        (edge) =>
          edge.kind === "IMPORTS" &&
          edge.from.kind === "File" &&
          edge.from.qualifiedName === "pkg/research/models.py" &&
          edge.to.kind === "File" &&
          edge.to.qualifiedName === "pkg/models/__init__.py",
      );

      expect(importEdges).toHaveLength(1);
      const edge = importEdges[0]!;
      expect(edge.resolution).toBe("verified");
      expect(edge.ambiguity).toBeUndefined();
      expect("ambiguity" in edge).toBe(false);

      const evidence = edge.evidence ?? [];
      const startLines = evidence
        .map((item) => item.span?.startLine)
        .filter((line): line is number => typeof line === "number")
        .sort((a, b) => a - b);
      expect(evidence).toHaveLength(2);
      expect(startLines).toEqual([2, 5]);

      const snapshot = createSnapshot({
        workspaceId: "py-edge-dedup-uncond-first",
        revision: { id: "rev-uncond-first", sequence: 0 },
        configHash: "cfg-uncond-first",
        analyzerFingerprint: `python-worker@${result.analyzerVersion}`,
        state: result.state,
        createdAt: "2026-12-11T00:00:00.000Z",
        nodes: result.nodes,
        edges: result.edges,
        evidence: result.evidence,
      });
      const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
      const snapImports = snapshot.edges.filter(
        (item) =>
          item.kind === "IMPORTS" &&
          nodeById.get(item.from)?.qualifiedName === "pkg/research/models.py" &&
          nodeById.get(item.to)?.qualifiedName === "pkg/models/__init__.py",
      );
      expect(snapImports).toHaveLength(1);
      expect(snapImports[0]?.resolution).toBe("verified");
      expect(snapImports[0]?.ambiguity).toBeUndefined();
      expect(snapImports[0]?.evidenceIds).toHaveLength(2);
    });

    it("upgrades TYPE_CHECKING (heuristic) then unconditional (verified) IMPORTS to one verified edge without ambiguity", async () => {
      const files = makeFixture(true);
      const result = await analyzePythonWorkspace({
        workspaceId: "py-edge-dedup-tc-first",
        files,
      });

      expect(result.workerAvailable).toBe(true);
      expect(result.state).toBe("ready");

      const importEdges = result.edges.filter(
        (edge) =>
          edge.kind === "IMPORTS" &&
          edge.from.kind === "File" &&
          edge.from.qualifiedName === "pkg/research/models.py" &&
          edge.to.kind === "File" &&
          edge.to.qualifiedName === "pkg/models/__init__.py",
      );

      expect(importEdges).toHaveLength(1);
      const edge = importEdges[0]!;
      expect(edge.resolution).toBe("verified");
      expect(edge.ambiguity).toBeUndefined();
      expect("ambiguity" in edge).toBe(false);

      const evidence = edge.evidence ?? [];
      const startLines = evidence
        .map((item) => item.span?.startLine)
        .filter((line): line is number => typeof line === "number")
        .sort((a, b) => a - b);
      expect(evidence).toHaveLength(2);
      expect(startLines).toEqual([4, 6]);

      const snapshot = createSnapshot({
        workspaceId: "py-edge-dedup-tc-first",
        revision: { id: "rev-tc-first", sequence: 0 },
        configHash: "cfg-tc-first",
        analyzerFingerprint: `python-worker@${result.analyzerVersion}`,
        state: result.state,
        createdAt: "2026-12-11T00:00:00.000Z",
        nodes: result.nodes,
        edges: result.edges,
        evidence: result.evidence,
      });
      const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
      const snapImports = snapshot.edges.filter(
        (item) =>
          item.kind === "IMPORTS" &&
          nodeById.get(item.from)?.qualifiedName === "pkg/research/models.py" &&
          nodeById.get(item.to)?.qualifiedName === "pkg/models/__init__.py",
      );
      expect(snapImports).toHaveLength(1);
      expect(snapImports[0]?.resolution).toBe("verified");
      expect(snapImports[0]?.ambiguity).toBeUndefined();
      expect(snapImports[0]?.evidenceIds).toHaveLength(2);
    });

    it("rejects resolution upgrade without mutation once budget_exceeded is sticky", () => {
      const out = runCollectorProbe([
        "c = RequestCollector()",
        "c.add_file_node('a.py', '1' * 64)",
        "c.add_file_node('b.py', '2' * 64)",
        "a = {'kind': 'File', 'qualifiedName': 'a.py', 'relativePath': 'a.py'}",
        "b = {'kind': 'File', 'qualifiedName': 'b.py', 'relativePath': 'b.py'}",
        "ev1 = {'kind': 'ast-span', 'span': {'relativePath': 'a.py', 'startLine': 1, 'endLine': 1, 'sourceHash': '1' * 64}, 'analyzerId': 'python-worker', 'analyzerVersion': '0.1.0', 'rationale': 'guard'}",
        "ev2 = {'kind': 'ast-span', 'span': {'relativePath': 'a.py', 'startLine': 5, 'endLine': 5, 'sourceHash': '1' * 64}, 'analyzerId': 'python-worker', 'analyzerVersion': '0.1.0', 'rationale': 'direct'}",
        "amb = {'candidates': ['b.py'], 'reason': 'conditional guard'}",
        "c.add_imports(a, b, 'heuristic', ev1, amb)",
        "c._budget_used = MAX_RESPONSE_BYTES",
        "c.add_warning('overflow')",
        "c.add_imports(a, b, 'verified', ev2, None)",
        "c.add_imports(a, b, 'verified', ev1, None)",
        "resp = c.response('r1', None)",
        "print(json.dumps({'exceeded': c.budget_exceeded, 'edges': resp['edges']}))",
      ]);

      expect(out["exceeded"]).toBe(true);
      const edges = out["edges"] as Array<Record<string, unknown>>;
      expect(edges).toHaveLength(1);
      expect(edges[0]?.["resolution"]).toBe("heuristic");
      expect(edges[0]?.["ambiguity"]).toEqual({ candidates: ["b.py"], reason: "conditional guard" });
      expect(edges[0]?.["evidence"]).toHaveLength(1);
    });

    it("keeps resolution upgrade and evidence append atomic on a tight budget", () => {
      const out = runCollectorProbe([
        "def make_collector():",
        "    c = RequestCollector()",
        "    c.add_file_node('a.py', '1' * 64)",
        "    c.add_file_node('b.py', '2' * 64)",
        "    return c",
        "a = {'kind': 'File', 'qualifiedName': 'a.py', 'relativePath': 'a.py'}",
        "b = {'kind': 'File', 'qualifiedName': 'b.py', 'relativePath': 'b.py'}",
        "ev1 = {'kind': 'ast-span', 'span': {'relativePath': 'a.py', 'startLine': 1, 'endLine': 1, 'sourceHash': '1' * 64}, 'analyzerId': 'python-worker', 'analyzerVersion': '0.1.0', 'rationale': 'first'}",
        "ev2 = {'kind': 'ast-span', 'span': {'relativePath': 'a.py', 'startLine': 5, 'endLine': 5, 'sourceHash': '1' * 64}, 'analyzerId': 'python-worker', 'analyzerVersion': '0.1.0', 'rationale': 'second'}",
        "amb = {'candidates': ['b.py'], 'reason': 'conditional guard'}",
        "ev2_cost = 2 * (utf8_size(canonical(ev2)) + 1)",
        "# (a) heuristic -> verified rejected atomically when ev2 is 1 byte short",
        "c1 = make_collector()",
        "c1.add_imports(a, b, 'heuristic', ev1, amb)",
        "c1._budget_used = MAX_RESPONSE_BYTES - (ev2_cost - 1)",
        "used1 = c1._budget_used",
        "c1.add_imports(a, b, 'verified', ev2, None)",
        "# (b) unresolved -> heuristic(+amb) rejected atomically when amb fits but amb + ev2 does not",
        "c2 = make_collector()",
        "c2.add_imports(a, b, 'unresolved', ev1, None)",
        "amb_delta = utf8_size(',\"ambiguity\":') + utf8_size(canonical(amb))",
        "c2._budget_used = MAX_RESPONSE_BYTES - (amb_delta + 10)",
        "used2 = c2._budget_used",
        "c2.add_imports(a, b, 'heuristic', ev2, amb)",
        "print(json.dumps({",
        "    'c1_exceeded': c1.budget_exceeded, 'c1_used_same': c1._budget_used == used1, 'c1_edges': c1.response('r1', None)['edges'],",
        "    'c2_exceeded': c2.budget_exceeded, 'c2_used_same': c2._budget_used == used2, 'c2_edges': c2.response('r2', None)['edges'],",
        "}))",
      ]);

      expect(out["c1_exceeded"]).toBe(true);
      expect(out["c1_used_same"]).toBe(true);
      const c1Edges = out["c1_edges"] as Array<Record<string, unknown>>;
      expect(c1Edges).toHaveLength(1);
      expect(c1Edges[0]?.["resolution"]).toBe("heuristic");
      expect(c1Edges[0]?.["ambiguity"]).toEqual({ candidates: ["b.py"], reason: "conditional guard" });
      expect(c1Edges[0]?.["evidence"]).toHaveLength(1);

      expect(out["c2_exceeded"]).toBe(true);
      expect(out["c2_used_same"]).toBe(true);
      const c2Edges = out["c2_edges"] as Array<Record<string, unknown>>;
      expect(c2Edges).toHaveLength(1);
      expect(c2Edges[0]?.["resolution"]).toBe("unresolved");
      expect("ambiguity" in (c2Edges[0] ?? {})).toBe(false);
      expect(c2Edges[0]?.["evidence"]).toHaveLength(1);
    });

    it("accounts for the 13-byte ambiguity JSON key wrapper only when adding a new ambiguity field", () => {
      const out = runCollectorProbe([
        "def make_collector():",
        "    c = RequestCollector()",
        "    c.add_file_node('a.py', '1' * 64)",
        "    c.add_file_node('b.py', '2' * 64)",
        "    return c",
        "a = {'kind': 'File', 'qualifiedName': 'a.py', 'relativePath': 'a.py'}",
        "b = {'kind': 'File', 'qualifiedName': 'b.py', 'relativePath': 'b.py'}",
        "ev1 = {'kind': 'ast-span', 'span': {'relativePath': 'a.py', 'startLine': 1, 'endLine': 1, 'sourceHash': '1' * 64}, 'analyzerId': 'python-worker', 'analyzerVersion': '0.1.0', 'rationale': 'same'}",
        "old_amb = {'candidates': ['b.py'], 'reason': 'r1'}",
        "new_amb = {'candidates': ['b.py'], 'reason': 'longer reason value'}",
        "new_amb_bytes = utf8_size(canonical(new_amb))",
        "replace_delta = new_amb_bytes - utf8_size(canonical(old_amb))",
        "# Missing ambiguity before: +12 bytes short fails, +13 exact succeeds",
        "c_short = make_collector()",
        "c_short.add_imports(a, b, 'unresolved', ev1, None)",
        "c_short._budget_used = MAX_RESPONSE_BYTES - (new_amb_bytes + 12)",
        "c_short.add_imports(a, b, 'heuristic', ev1, new_amb)",
        "c_exact = make_collector()",
        "c_exact.add_imports(a, b, 'unresolved', ev1, None)",
        "c_exact._budget_used = MAX_RESPONSE_BYTES - (new_amb_bytes + 13)",
        "c_exact.add_imports(a, b, 'heuristic', ev1, new_amb)",
        "# Existing ambiguity before: replacement charges only size difference (no extra +13)",
        "c_replace = make_collector()",
        "c_replace.add_imports(a, b, 'unresolved', ev1, old_amb)",
        "c_replace._budget_used = MAX_RESPONSE_BYTES - replace_delta",
        "c_replace.add_imports(a, b, 'heuristic', ev1, new_amb)",
        "# Duplicate evidence with total==0 upgrade succeeds at 0 remaining bytes when not exceeded",
        "c_zero = make_collector()",
        "c_zero.add_imports(a, b, 'heuristic', ev1, new_amb)",
        "c_zero._budget_used = MAX_RESPONSE_BYTES",
        "c_zero.add_imports(a, b, 'verified', ev1, None)",
        "print(json.dumps({",
        "    'short_exceeded': c_short.budget_exceeded, 'short_edges': c_short.response('s', None)['edges'],",
        "    'exact_exceeded': c_exact.budget_exceeded, 'exact_edges': c_exact.response('e', None)['edges'],",
        "    'replace_exceeded': c_replace.budget_exceeded, 'replace_edges': c_replace.response('r', None)['edges'],",
        "    'zero_exceeded': c_zero.budget_exceeded, 'zero_edges': c_zero.response('z', None)['edges'],",
        "}))",
      ]);

      expect(out["short_exceeded"]).toBe(true);
      const shortEdge = (out["short_edges"] as Array<Record<string, unknown>>)[0]!;
      expect(shortEdge["resolution"]).toBe("unresolved");
      expect("ambiguity" in shortEdge).toBe(false);

      expect(out["exact_exceeded"]).toBe(false);
      const exactEdge = (out["exact_edges"] as Array<Record<string, unknown>>)[0]!;
      expect(exactEdge["resolution"]).toBe("heuristic");
      expect(exactEdge["ambiguity"]).toEqual({ candidates: ["b.py"], reason: "longer reason value" });

      expect(out["replace_exceeded"]).toBe(false);
      const replaceEdge = (out["replace_edges"] as Array<Record<string, unknown>>)[0]!;
      expect(replaceEdge["resolution"]).toBe("heuristic");
      expect(replaceEdge["ambiguity"]).toEqual({ candidates: ["b.py"], reason: "longer reason value" });

      expect(out["zero_exceeded"]).toBe(false);
      const zeroEdge = (out["zero_edges"] as Array<Record<string, unknown>>)[0]!;
      expect(zeroEdge["resolution"]).toBe("verified");
      expect("ambiguity" in zeroEdge).toBe(false);
      expect(zeroEdge["evidence"]).toHaveLength(1);
    });
  },
);
