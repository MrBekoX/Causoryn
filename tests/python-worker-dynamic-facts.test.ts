/**
 * Python worker facts that a code path other than the one written down may
 * change: a sibling mixin earlier in a subclass's MRO, a function-local
 * subclass, a class that its defining module or a package `__init__` rebinds,
 * `nonlocal`, `__all__` extended by a call, a guarded redefinition, a class
 * decorator that rewrites methods, and the pytest collection facts that a
 * `collect_ignore` change, a `pytest_plugins` module or a duplicate basename
 * may alter. Every case names what CPython or pytest printed for the example
 * (Python 3.13, pytest 9.2 and 8.4); a capped form is `heuristic`, never `verified`.
 *
 * Processes run via spawnSync with a literal "python" executable, the isolated
 * interpreter flags and shell: false; source travels on stdin only.
 */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_SCRIPT = join(REPO_ROOT, "native", "python-worker", "worker.py");
const pythonAvailable = spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;

interface Ref {
  readonly kind: string;
  readonly qualifiedName: string;
}
interface Response {
  readonly nodes: readonly {
    readonly kind: string;
    readonly qualifiedName: string;
    readonly span?: { readonly startLine: number; readonly endLine: number };
    readonly attributes: Record<string, unknown>;
  }[];
  readonly edges: readonly { readonly kind: string; readonly from: Ref; readonly to: Ref; readonly resolution: string }[];
}

const CONFIG_NAMES = new Set(["pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"]);

function analyze(files: Record<string, string>): Response {
  const entries = Object.entries(files);
  const request = {
    id: "dynamic-facts",
    type: "analyze",
    protocolVersion: "1",
    files: entries.filter(([path]) => path.endsWith(".py")).map(([path, content]) => ({ path, content })),
    runnerConfig: {
      files: entries
        .filter(([path]) => CONFIG_NAMES.has(path.split("/").pop() ?? ""))
        .map(([path, content]) => ({ path, content })),
      unreadable: [],
    },
  };
  const result = spawnSync("python", ["-I", "-B", "-X", "utf8", WORKER_SCRIPT], {
    input: `${JSON.stringify(request)}\n`,
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.split("\n").find((line) => line.trim().length > 0) ?? "{}") as Response;
}

function edge(response: Response, kind: string, from: string, to: string): string | undefined {
  return response.edges.find((e) => e.kind === kind && e.from.qualifiedName === from && e.to.qualifiedName === to)
    ?.resolution;
}

function testClassification(response: Response, qualifiedName: string): string | undefined {
  const node = response.nodes.find((n) => n.kind === "Test" && n.qualifiedName === qualifiedName);
  if (node === undefined) return undefined;
  return (node.attributes.classification as string | undefined) ?? "verified";
}

const BASE = "class Base:\n    def run(self):\n        return self.render()\n\n    def render(self):\n        return 'base'\n";

describe.skipIf(!pythonAvailable)("python worker: facts that another code path may change", () => {
  describe("self.m() with another base in a subclass's MRO", () => {
    it("caps a call when a sibling mixin before the class binds the name", () => {
      const response = analyze({
        "main.py": `${BASE}\n\nclass Mixin:\n    def render(self):\n        return 'mixin'\n\n\nclass View(Mixin, Base):\n    pass\n`,
      });
      expect(edge(response, "CALLS", "main.Base.run", "main.Base.render")).toBe("heuristic");
      expect(edge(response, "CALLS", "main.Base.run", "main.Mixin.render")).toBe("heuristic");
    });

    it("keeps a verified call when the sibling binds another name", () => {
      const response = analyze({
        "main.py": `${BASE}\n\nclass Mixin:\n    def other(self):\n        return 1\n\n\nclass View(Mixin, Base):\n    pass\n`,
      });
      expect(edge(response, "CALLS", "main.Base.run", "main.Base.render")).toBe("verified");
    });

    it("caps a call when a function-local subclass of a module-level base overrides it", () => {
      const response = analyze({
        "plugin.py": "class Plugin:\n    def run(self):\n        return self.execute()\n\n    def execute(self):\n        return 1\n",
        "main.py":
          "from plugin import Plugin\n\n\ndef test_x():\n    class Dummy(Plugin):\n        def execute(self):\n            return 2\n    return Dummy().run()\n",
      });
      expect(edge(response, "CALLS", "plugin.Plugin.run", "plugin.Plugin.execute")).toBe("heuristic");
      expect(edge(response, "CALLS", "plugin.Plugin.run", "main.test_x.Dummy.execute")).toBe("heuristic");
    });

    it("caps a call when a class derived from a parameter binds the name", () => {
      const response = analyze({
        "main.py":
          "class Plugin:\n    def run(self):\n        return self.execute()\n\n    def execute(self):\n        return 1\n\n\ndef make(cls=Plugin):\n    class Sub(cls):\n        def execute(self):\n            return 2\n    return Sub()\n",
      });
      expect(edge(response, "CALLS", "main.Plugin.run", "main.Plugin.execute")).toBe("heuristic");
    });

    it("caps a call when a class decorator of the request rewrites the methods", () => {
      const response = analyze({
        "main.py":
          "def log_methods(cls):\n    for name, value in list(vars(cls).items()):\n        setattr(cls, name, value)\n    return cls\n\n\n@log_methods\nclass Service:\n    def go(self):\n        return self.step()\n\n    def step(self):\n        return 1\n",
      });
      expect(edge(response, "CALLS", "main.Service.go", "main.Service.step")).toBe("heuristic");
    });

    it("keeps a verified call for a class decorator that only registers the class", () => {
      const response = analyze({
        "main.py":
          "REGISTRY = []\n\n\ndef register(cls):\n    REGISTRY.append(cls)\n    return cls\n\n\n@register\nclass Service:\n    def go(self):\n        return self.step()\n\n    def step(self):\n        return 1\n",
      });
      expect(edge(response, "CALLS", "main.Service.go", "main.Service.step")).toBe("verified");
    });
  });

  describe("INHERITS to a class that a module rebinds", () => {
    const FAST = "class Parser:\n    kind = 'fast'\n";
    it("is heuristic when the defining module imports another class of the name afterwards", () => {
      const response = analyze({
        "pkg/__init__.py": "",
        "pkg/_fast.py": FAST,
        "pkg/parser.py": "class Parser:\n    kind = 'slow'\n\n\ntry:\n    from pkg._fast import Parser\nexcept ImportError:\n    pass\n",
        "main.py": "from pkg.parser import Parser\n\n\nclass Csv(Parser):\n    pass\n",
      });
      expect(edge(response, "INHERITS", "main.Csv", "pkg.parser.Parser")).toBe("heuristic");
    });

    it("is heuristic for a class nested in a class that the module rebinds", () => {
      const response = analyze({
        "pkg/__init__.py": "",
        "pkg/_fast.py": "class Outer:\n    class Inner:\n        pass\n",
        "pkg/parser.py":
          "class Outer:\n    class Inner:\n        pass\n\n\ntry:\n    from pkg._fast import Outer\nexcept ImportError:\n    pass\n",
        "main.py": "from pkg.parser import Outer\n\n\nclass Csv(Outer.Inner):\n    pass\n",
      });
      expect(edge(response, "INHERITS", "main.Csv", "pkg.parser.Outer.Inner")).toBe("heuristic");
    });

    it("stays verified for a class that its module defines once", () => {
      const response = analyze({
        "pkg/__init__.py": "",
        "pkg/parser.py": "class Parser:\n    pass\n",
        "main.py": "from pkg.parser import Parser\n\n\nclass Csv(Parser):\n    pass\n",
      });
      expect(edge(response, "INHERITS", "main.Csv", "pkg.parser.Parser")).toBe("verified");
    });

    it("is heuristic through a package re-export that a try import rebinds", () => {
      const response = analyze({
        "pkg/__init__.py": "from pkg._pure import Parser\n\ntry:\n    from pkg._fast import Parser\nexcept ImportError:\n    pass\n",
        "pkg/_pure.py": "class Parser:\n    pass\n",
        "pkg/_fast.py": FAST,
        "main.py": "from pkg import Parser\n\n\nclass Csv(Parser):\n    pass\n",
      });
      expect(edge(response, "INHERITS", "main.Csv", "pkg._pure.Parser")).toBe("heuristic");
    });

    it("stays verified through a package re-export with two top-level imports (the last wins)", () => {
      const response = analyze({
        "pkg/__init__.py": "from pkg._pure import Parser\nfrom pkg._fast import Parser\n",
        "pkg/_pure.py": "class Parser:\n    pass\n",
        "pkg/_fast.py": FAST,
        "main.py": "from pkg import Parser\n\n\nclass Csv(Parser):\n    pass\n",
      });
      expect(edge(response, "INHERITS", "main.Csv", "pkg._fast.Parser")).toBe("verified");
    });
  });

  describe("names rebound in ways the call walk must see", () => {
    it("does not verify a call to a nested def that a nonlocal statement rebinds", () => {
      const response = analyze({
        "main.py":
          "def make():\n    def report():\n        return 'old'\n\n    def patch():\n        nonlocal report\n        report = lambda: 'new'\n    patch()\n    return report()\n",
      });
      expect(edge(response, "CALLS", "main.make", "main.make.report")).toBeUndefined();
    });

    it("does not verify a def that a star import may rebind when __all__ is extended by a call", () => {
      const response = analyze({
        "helpers.py": "__all__ = ['other']\n\n\ndef other():\n    return 1\n\n\ndef normalize(x):\n    return x\n\n\n__all__.append('normalize')\n",
        "main.py": "def normalize(x):\n    return x\n\n\nfrom helpers import *\n\n\ndef clean(v):\n    return normalize(v)\n",
      });
      expect(edge(response, "CALLS", "main.clean", "main.normalize")).toBe("heuristic");
    });

    it("widens the node of a name to its guarded redefinitions", () => {
      const response = analyze({
        "main.py":
          "import sys\n\n\ndef removeprefix(text, prefix):\n    return text\n\n\nif sys.version_info >= (3, 9):\n    def removeprefix(text, prefix):\n        return text.removeprefix(prefix)\n",
      });
      const node = response.nodes.find((n) => n.kind === "Function" && n.qualifiedName === "main.removeprefix");
      expect(node?.span).toEqual({ startLine: 4, endLine: 10 });
    });
  });

  describe("pytest collection", () => {
    const CASE = {
      "pytest.ini": "[pytest]\npython_files = *.py\n",
      "pkg/__init__.py": "",
      "pkg/test_module.py": "def test_ok():\n    assert True\n",
      "pkg/module_py2.py": "def test_only_py2():\n    assert True\n",
    };
    it("caps the tests of a file that collect_ignore.append may name", () => {
      const response = analyze({
        ...CASE,
        "conftest.py": "import sys\n\ncollect_ignore = ['setup.py']\nif sys.version_info[0] > 2:\n    collect_ignore.append('pkg/module_py2.py')\n",
      });
      expect(testClassification(response, "pkg.module_py2.test_only_py2")).toBe("heuristic");
      expect(testClassification(response, "pkg.test_module.test_ok")).toBe("verified");
    });

    it("caps the tests that a collect_ignore_glob extension may match, and no others", () => {
      const response = analyze({
        "conftest.py": "collect_ignore_glob = []\ncollect_ignore_glob.extend(['*_gpu.py'])\n",
        "test_a.py": "def test_a():\n    assert True\n",
        "test_b_gpu.py": "def test_b():\n    assert True\n",
      });
      expect(testClassification(response, "test_b_gpu.test_b")).toBe("heuristic");
      expect(testClassification(response, "test_a.test_a")).toBe("verified");
    });

    it("caps every test of the request for a non-literal collect_ignore argument", () => {
      const response = analyze({
        "conftest.py": "import os\n\ncollect_ignore = []\ncollect_ignore.append(os.path.join('x', 'y.py'))\n",
        "test_a.py": "def test_a():\n    assert True\n",
      });
      expect(testClassification(response, "test_a.test_a")).toBe("heuristic");
    });

    it("caps the tests when a module that pytest_plugins loads defines a collection hook", () => {
      const response = analyze({
        "conftest.py": "pytest_plugins = ['tests.plugins.selection']\n",
        "tests/__init__.py": "",
        "tests/test_fast.py": "def test_fast():\n    assert True\n",
        "tests/plugins/__init__.py": "",
        "tests/plugins/selection.py": "def pytest_ignore_collect(collection_path, config):\n    return None\n",
      });
      expect(testClassification(response, "tests.test_fast.test_fast")).toBe("heuristic");
    });

    it("keeps the tests verified for a plugin module without a hook and for an installed plugin", () => {
      const response = analyze({
        "conftest.py": "pytest_plugins = ['pytester', 'tests.plugins.fixtures']\n",
        "tests/__init__.py": "",
        "tests/test_fast.py": "def test_fast():\n    assert True\n",
        "tests/plugins/__init__.py": "",
        "tests/plugins/fixtures.py": "import pytest\n\n\n@pytest.fixture\ndef thing():\n    return 1\n",
      });
      expect(testClassification(response, "tests.test_fast.test_fast")).toBe("verified");
    });

    it("caps both modules of a duplicate basename", () => {
      const response = analyze({
        "pytest.ini": "[pytest]\ntestpaths =\n    tests/unit\n    tests/integration\n",
        "tests/unit/test_utils.py": "def test_unit_helper():\n    assert True\n",
        "tests/integration/test_utils.py": "def test_integration_helper():\n    assert True\n",
      });
      expect(testClassification(response, "tests.unit.test_utils.test_unit_helper")).toBe("heuristic");
      expect(testClassification(response, "tests.integration.test_utils.test_integration_helper")).toBe("heuristic");
    });
  });
});
