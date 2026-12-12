/**
 * Spec-grounded edge-case mock project tests for Python scoping, OOP, MRO,
 * descriptors, decorators, name mangling, PEP 695 generics, and documented
 * non-goals (Causoryn 0.6.0 audit).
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
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-py-oop-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  const service = new IndexService({
    workspaceId: "ws-audit-py-oop",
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
  "Python edge-case audit: scoping, OOP, MRO, mangling, PEP 695",
  { timeout: 120_000 },
  () => {
    /**
     * PY-02 — Inherited self.m(), super().m(), and Sub.inherited_classmethod()
     * Spec: Python Language Reference §3.3 Data Model (C3 MRO & super())
     * https://docs.python.org/3/reference/datamodel.html
     * Paper: Salis et al. PyCG (ICSE 2021) https://doi.org/10.1109/ICSE43902.2021.00146
     */
    it("GAP: PY-02 resolves inherited self.m(), super().m(), and Child.classmethod() via MRO", async () => {
      const { snapshot } = await indexPythonProject({
        "orders.py": [
          "class Base:",
          "    def validate(self):",
          "        return True",
          "",
          "    @classmethod",
          "    def create(cls):",
          "        return cls()",
          "",
          "class Child(Base):",
          "    def save(self):",
          "        self.validate()",
          "        super().validate()",
          "        Child.create()",
          "",
        ].join("\n"),
      });

      const toValidate = edgesByName(snapshot, "CALLS", "orders.Child.save", "orders.Base.validate");
      const toCreate = edgesByName(snapshot, "CALLS", "orders.Child.save", "orders.Base.create");
      const unresolvedCalls = edgesByName(snapshot, "CALLS", "orders.Child.save").filter(
        ({ edge }) => edge.resolution === "unresolved",
      );

      expect(
        toValidate.length,
        "self.validate() and super().validate() in Child.save must resolve to orders.Base.validate (not unresolved)",
      ).toBeGreaterThan(0);
      expect(
        toCreate.length,
        "Child.create() must resolve to inherited classmethod orders.Base.create (not unresolved)",
      ).toBeGreaterThan(0);
      expect(
        unresolvedCalls.map(({ to }) => to.qualifiedName),
        "none of self.validate(), super().validate(), or Child.create() should degrade to unresolved",
      ).toEqual([]);
    });

    /**
     * PY-03 — Name-mangled self.__m() under instance shadowing & same-name subclass
     * Spec: Python Language Reference §3.3 / §4.2.2 Private name mangling
     * https://docs.python.org/3/reference/executionmodel.html
     * Causoryn docs: docs/en/language-analyzers.md:123 & native/python-worker/PROTOCOL.md:389
     */
    it("GAP: PY-03 caps name-mangled self.__step() to heuristic under instance shadowing and same-name subclass", async () => {
      const { snapshot } = await indexPythonProject({
        "a.py": [
          "class Svc:",
          "    def __init__(self):",
          "        self.__step = lambda: None",
          "",
          "    def __step(self):",
          "        return 1",
          "",
          "    def run(self):",
          "        self.__step()",
          "",
        ].join("\n"),
        "b.py": [
          "import a",
          "",
          "class Svc(a.Svc):",
          "    def __step(self):",
          "        return 2",
          "",
        ].join("\n"),
      });

      const runEdges = edgesByName(snapshot, "CALLS", "a.Svc.run", "a.Svc.__step");
      expect(runEdges.length).toBe(1);
      expect(
        runEdges[0]?.edge.resolution,
        "self.__step() shadowed in __init__ and overridden by same-name subclass b.Svc MUST be heuristic, never verified",
      ).toBe("heuristic");
    });

    /**
     * PY-05 — Python 3.12+ PEP 695 type-parameter / annotation scope isolation
     * Spec: Python 3.13 Language Reference §4.2.2 Annotation Scopes
     * https://docs.python.org/3/reference/executionmodel.html
     * PEP 695: https://peps.python.org/pep-0695/
     */
    it("GAP: PY-05 isolates PEP 695 type-parameter T in annotation and class-method scopes from outer def T()", async () => {
      const { snapshot } = await indexPythonProject({
        "generics_pep695.py": [
          "def T():",
          "    return int",
          "",
          "class Base:",
          "    def __class_getitem__(cls, item):",
          "        return cls",
          "",
          "class Box[T](Base[T() if False else T]):",
          "    def inspect(self):",
          "        if False:",
          "            T()",
          "        return T",
          "",
          "def outer():",
          "    def T():",
          "        return str",
          "",
          "    def wrap[T](x: T() if False else T) -> T:",
          "        return x",
          "",
          "    return wrap",
          "",
        ].join("\n"),
      });

      const falseMethodCall = edgesByName(
        snapshot,
        "CALLS",
        "generics_pep695.Box.inspect",
        "generics_pep695.T",
      );
      const falseAnnotationCall = edgesByName(
        snapshot,
        "CALLS",
        "generics_pep695.outer",
        "generics_pep695.outer.T",
      );

      expect(
        falseMethodCall,
        "T inside Box[T].inspect is the PEP 695 TypeVar (free var), NOT module-level def T()",
      ).toEqual([]);
      expect(
        falseAnnotationCall,
        "T inside wrap[T] annotations is the PEP 695 TypeVar, NOT outer.T",
      ).toEqual([]);
    });

    /**
     * PY-07 (extra edge case) — External class-attribute mutation on SameModuleClass.m()
     * Spec: Python Language Reference §3.3 Data Model (class attribute assignment replaces method)
     * https://docs.python.org/3/reference/datamodel.html
     */
    it("GAP: PY-07 caps SameModuleClass.step() to heuristic when Service.step is overwritten outside class body", async () => {
      const { snapshot } = await indexPythonProject({
        "mutated_cls.py": [
          "class Service:",
          "    @staticmethod",
          "    def step():",
          "        return 1",
          "",
          "Service.step = lambda: 2",
          "",
          "def run():",
          "    return Service.step()",
          "",
        ].join("\n"),
      });

      const callEdges = edgesByName(snapshot, "CALLS", "mutated_cls.run", "mutated_cls.Service.step");
      expect(callEdges.length).toBe(1);
      expect(
        callEdges[0]?.edge.resolution,
        "Service.step was rebound at module level (Service.step = ...); run -> Service.step must be heuristic, not verified",
      ).toBe("heuristic");
    });

    /**
     * PY-08 (regression) — LEGB scoping, class-scope exclusion, walrus in comprehension,
     * nested defs, lambdas, and cyclomatic complexity (XL-01 Python)
     * Spec: Python Language Reference §4.2.2 Naming and binding
     * https://docs.python.org/3/reference/executionmodel.html
     */
    it("PY-08 models LEGB, class-scope exclusion, local shadowing, nested defs, lambdas, and cyclomatic complexity", async () => {
      const { snapshot } = await indexPythonProject({
        "scoping.py": [
          "def helper(x=0):",
          "    return x + 1",
          "",
          "class Box:",
          "    def helper(self):",
          "        return 99",
          "",
          "    def run(self):",
          "        # Class scope is NOT visible to methods: bare helper() calls module scoping.helper",
          "        return helper(1)",
          "",
          "def shadowed(helper):",
          "    return helper(2)",
          "",
          "def with_nested_and_lambda(items):",
          "    def inner():",
          "        return helper(3)",
          "    fn = lambda v: helper(v) if v > 0 else 0",
          "    vals = [y for x in items if (y := fn(x)) and y < 10]",
          "    return inner() if vals else 0",
          "",
        ].join("\n"),
      });

      // Class-scope exclusion: Box.run calls module-level scoping.helper, NOT Box.helper
      const boxToModuleHelper = edgesByName(snapshot, "CALLS", "scoping.Box.run", "scoping.helper");
      expect(boxToModuleHelper).toHaveLength(1);
      expect(boxToModuleHelper[0]?.edge.resolution).toBe("verified");
      expect(edgesByName(snapshot, "CALLS", "scoping.Box.run", "scoping.Box.helper")).toEqual([]);

      // Parameter shadowing: shadowed(helper) never points at module scoping.helper
      expect(edgesByName(snapshot, "CALLS", "scoping.shadowed", "scoping.helper")).toEqual([]);
      const shadowedUnresolved = edgesByName(snapshot, "CALLS", "scoping.shadowed");
      expect(shadowedUnresolved).toHaveLength(1);
      expect(shadowedUnresolved[0]?.edge.resolution).toBe("unresolved");

      // Nested def owns its own calls; enclosing function owns lambda & comprehension calls
      const innerCall = edgesByName(
        snapshot,
        "CALLS",
        "scoping.with_nested_and_lambda.inner",
        "scoping.helper",
      );
      expect(innerCall).toHaveLength(1);
      expect(innerCall[0]?.edge.resolution).toBe("verified");

      const outerToInner = edgesByName(
        snapshot,
        "CALLS",
        "scoping.with_nested_and_lambda",
        "scoping.with_nested_and_lambda.inner",
      );
      expect(outerToInner).toHaveLength(1);
      expect(outerToInner[0]?.edge.resolution).toBe("verified");

      // Lambda inside enclosing function attributes helper(v) to enclosing function
      const outerToHelper = edgesByName(
        snapshot,
        "CALLS",
        "scoping.with_nested_and_lambda",
        "scoping.helper",
      );
      expect(outerToHelper).toHaveLength(1);
      expect(outerToHelper[0]?.edge.resolution).toBe("verified");

      // Cyclomatic complexity: 1 + (if v>0) + (for x in items) + (if y:=...) + (and) + (if vals) = 6
      const outerNode = snapshot.nodes.find(
        (node) => node.qualifiedName === "scoping.with_nested_and_lambda",
      );
      expect(outerNode?.attributes["cyclomatic"]).toBe(6);
    });

    /**
     * PY-09 (regression) — Decorators, descriptors (@property), @staticmethod,
     * and subclass/mixin override MRO cap on self.m()
     * Spec: Python Language Reference §3.3 Data Model
     * https://docs.python.org/3/reference/datamodel.html
     */
    it("PY-09 handles identity vs replacing decorators, @property descriptors, @staticmethod, and subclass override caps", async () => {
      const { snapshot } = await indexPythonProject({
        "oop_rules.py": [
          "import functools",
          "",
          "def custom_wrap(fn):",
          "    def wrapper(*args, **kwargs):",
          "        return fn(*args, **kwargs)",
          "    return wrapper",
          "",
          "@functools.lru_cache(maxsize=8)",
          "def cached_fn():",
          "    return 1",
          "",
          "@custom_wrap",
          "def wrapped_fn():",
          "    return 2",
          "",
          "class Base:",
          "    def hook(self):",
          "        return 1",
          "",
          "    def process(self):",
          "        return self.hook()",
          "",
          "    @staticmethod",
          "    def util(first_param):",
          "        # first_param is NOT self on a @staticmethod",
          "        return first_param.hook()",
          "",
          "class Sub(Base):",
          "    def hook(self):",
          "        return 2",
          "",
          "def caller():",
          "    cached_fn()",
          "    wrapped_fn()",
          "",
        ].join("\n"),
      });

      // lru_cache is identity-preserving -> verified; custom_wrap may replace -> heuristic
      const toCached = edgesByName(snapshot, "CALLS", "oop_rules.caller", "oop_rules.cached_fn");
      expect(toCached).toHaveLength(1);
      expect(toCached[0]?.edge.resolution).toBe("verified");

      const toWrapped = edgesByName(snapshot, "CALLS", "oop_rules.caller", "oop_rules.wrapped_fn");
      expect(toWrapped).toHaveLength(1);
      expect(toWrapped[0]?.edge.resolution).toBe("heuristic");

      // Base.process -> self.hook() overridden by Sub.hook -> heuristic listing both candidates
      const processHooks = edgesByName(snapshot, "CALLS", "oop_rules.Base.process");
      expect(processHooks.length).toBeGreaterThanOrEqual(2);
      expect(processHooks.every(({ edge }) => edge.resolution === "heuristic")).toBe(true);
      expect(processHooks[0]?.edge.ambiguity?.candidates).toEqual([
        "oop_rules.Base.hook",
        "oop_rules.Sub.hook",
      ]);

      // @staticmethod first parameter is NOT treated as self
      const staticUtilCalls = edgesByName(snapshot, "CALLS", "oop_rules.Base.util");
      expect(staticUtilCalls).toHaveLength(1);
      expect(staticUtilCalls[0]?.edge.resolution).toBe("unresolved");
    });

    /**
     * PY-06 — Documented intentional non-goals (local-variable type inference,
     * PEP 420 namespace package file nodes, FastAPI Depends)
     * Spec: PEP 420 https://peps.python.org/pep-0420/ ; Causoryn docs/en/language-analyzers.md:207, 215
     */
    it("NON-GOAL: PY-06 honestly degrades local-variable calls to unresolved and PEP 420 namespace imports to heuristic UnknownExternal", async () => {
      const { snapshot } = await indexPythonProject({
        "ns_pkg/mod.py": "def helper():\n    return 1\n",
        "service.py": [
          "import ns_pkg",
          "",
          "class OrderService:",
          "    def create(self):",
          "        return 1",
          "",
          "def run():",
          "    svc = OrderService()",
          "    svc.create()",
          "",
        ].join("\n"),
      });

      // Local-variable type inference is a documented non-goal -> unresolved (never false verified)
      const localCall = edgesByName(snapshot, "CALLS", "service.run", "svc.create");
      expect(localCall).toHaveLength(1);
      expect(localCall[0]?.edge.resolution).toBe("unresolved");
      expect(localCall[0]?.to.kind).toBe("UnknownExternal");

      // PEP 420 namespace package has no __init__.py -> heuristic UnknownExternal
      const nsImport = edgesByName(snapshot, "IMPORTS", "service.py", "ns_pkg");
      expect(nsImport).toHaveLength(1);
      expect(nsImport[0]?.edge.resolution).toBe("heuristic");
      expect(nsImport[0]?.to.kind).toBe("UnknownExternal");
      expect(nsImport[0]?.edge.ambiguity?.reason).toContain("PEP 420");
    });
  },
);
