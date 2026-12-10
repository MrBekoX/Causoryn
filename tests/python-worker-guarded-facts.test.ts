/**
 * Python worker facts that a statement outside the straight line of a module
 * may change: a subclass under `if`/`try`/`with`/a loop, a sibling mixin that a
 * module-level alias names, a class that a dotted decorator or call rewrites,
 * a `pytest_collection_modifyitems` that drops items of the whole session, a
 * collection hook that a star import, a conditional definition or a test
 * module's `pytest_plugins` brings in, `load_tests`, and an imported
 * `collect_ignore`. Every case names what CPython or pytest printed for the
 * example (Python 3.13, pytest 9.2 and 8.4); a capped form is `heuristic`,
 * never `verified`, and the controls stay `verified`.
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
    id: "guarded-facts",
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

const BASE = "class Base:\n    def run(self):\n        return self.step()\n\n    def step(self):\n        return 'base'\n";
const DRIVE = "\n\ndef drive():\n    return Impl().run()\n\n\ndrive()\n";
const VIEWS = "class BaseView:\n    def dispatch(self):\n        return self.render()\n\n    def render(self):\n        return 'base'\n";
const MIXIN = "class JsonMixin:\n    def render(self):\n        return 'json'\n";
const LOGGED =
  "import functools\n\n\ndef _logged(fn):\n    @functools.wraps(fn)\n    def wrapper(*a, **k):\n        return fn(*a, **k)\n    return wrapper\n";
const LOG_METHODS =
  "\n\ndef log_methods(cls):\n    for name, value in list(vars(cls).items()):\n        if callable(value) and not name.startswith('__'):\n            setattr(cls, name, _logged(value))\n    return cls\n";
const SERVICE = "class Service:\n    def go(self):\n        return self.step()\n\n    def step(self):\n        return 1\n";
const REMOVE = "def pytest_collection_modifyitems(config, items):\n    items[:] = [i for i in items if not i.name.endswith('_slow')]\n";
const SUITE = {
  "tests/unit/test_core.py": "def test_parse():\n    assert True\n\n\ndef test_parse_slow():\n    assert True\n",
  "tests/integration/test_api.py": "def test_api():\n    assert True\n\n\ndef test_api_slow():\n    assert True\n",
};
const WIN_HOOK =
  "import sys\n\n\ndef pytest_ignore_collect(collection_path, config):\n    if sys.platform != 'win32' and collection_path.name.startswith('test_win'):\n        return True\n    return None\n";
const PLAIN = {
  "tests/__init__.py": "",
  "tests/test_fast.py": "def test_fast():\n    assert True\n",
  "tests/test_win_registry.py": "def test_registry():\n    assert True\n",
};
const UNITTEST_BODY =
  "import unittest\n\n\nclass FastTests(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(1 + 1, 2)\n\n\nclass SlowTests(unittest.TestCase):\n    def test_big_sum(self):\n        self.assertEqual(sum(range(10)), 45)\n";

describe.skipIf(!pythonAvailable)("python worker: facts that a nested or distant statement may change", () => {
  describe("self.m() with a subclass under if, try, with or a loop", () => {
    const guarded: Record<string, string> = {
      if: "import sys\n\nif sys.platform == 'linux':\n    class Impl(Base):\n        def step(self):\n            return 'linux'\n",
      try: "try:\n    import missing_zz\nexcept ImportError:\n    class Impl(Base):\n        def step(self):\n            return 'fallback'\n",
      with: "import contextlib\n\nwith contextlib.suppress(ImportError):\n    class Impl(Base):\n        def step(self):\n            return 'with'\n",
      for: "for _ in range(1):\n    class Impl(Base):\n        def step(self):\n            return 'loop'\n",
      match:
        "import sys\n\nmatch sys.platform:\n    case _:\n        class Impl(Base):\n            def step(self):\n                return 'match'\n",
    };
    for (const [name, source] of Object.entries(guarded)) {
      it(`caps a call that a subclass under ${name} overrides`, () => {
        const response = analyze({ "main.py": `${BASE}\n\n${source}${DRIVE}` });
        expect(edge(response, "CALLS", "main.Base.run", "main.Base.step")).toBe("heuristic");
      });
    }

    it("keeps the call verified when the guarded subclass binds another name", () => {
      const response = analyze({
        "main.py": `${BASE}\n\nimport sys\n\nif sys.platform == 'linux':\n    class Impl(Base):\n        def other(self):\n            return 1\n${DRIVE}`,
      });
      expect(edge(response, "CALLS", "main.Base.run", "main.Base.step")).toBe("verified");
    });
  });

  describe("a sibling mixin that a module-level alias names", () => {
    const api = (bases: string) => `import mixins\nfrom views import BaseView\n\n\nclass ApiView(${bases}):\n    pass\n`;
    it("caps a call through an alias attribute of a module of the request", () => {
      const response = analyze({
        "mixins.py": `${MIXIN}\n\nRenderMixin = JsonMixin\n`,
        "views.py": VIEWS,
        "api.py": api("mixins.RenderMixin, BaseView"),
      });
      expect(edge(response, "CALLS", "views.BaseView.dispatch", "views.BaseView.render")).toBe("heuristic");
    });

    it("caps a call through a try/except alias", () => {
      const response = analyze({
        "mixins.py": `${MIXIN}\n\ntry:\n    from missing_zz import Fast as RenderMixin\nexcept ImportError:\n    RenderMixin = JsonMixin\n`,
        "views.py": VIEWS,
        "api.py": api("mixins.RenderMixin, BaseView"),
      });
      expect(edge(response, "CALLS", "views.BaseView.dispatch", "views.BaseView.render")).toBe("heuristic");
    });

    it("keeps the call verified when the alias comes after the class's own base", () => {
      const response = analyze({
        "mixins.py": `${MIXIN}\n\nRenderMixin = JsonMixin\n`,
        "views.py": VIEWS,
        "api.py": api("BaseView, mixins.RenderMixin"),
      });
      expect(edge(response, "CALLS", "views.BaseView.dispatch", "views.BaseView.render")).toBe("verified");
    });
  });

  describe("a class that a dotted decorator, call or store rewrites", () => {
    const hooks = LOGGED + LOG_METHODS;
    it("caps a call in a class with a dotted class decorator", () => {
      const response = analyze({ "hooks.py": hooks, "service.py": `import hooks\n\n\n@hooks.log_methods\n${SERVICE}` });
      expect(edge(response, "CALLS", "service.Service.go", "service.Service.step")).toBe("heuristic");
    });

    it("caps a call in a class that a dotted function call rewrites", () => {
      const response = analyze({
        "hooks.py": hooks,
        "service.py": SERVICE,
        "main.py": "import hooks\nimport service\n\nhooks.log_methods(service.Service)\n",
      });
      expect(edge(response, "CALLS", "service.Service.go", "service.Service.step")).toBe("heuristic");
    });

    it("caps a call in a class whose method a dotted store replaces", () => {
      const response = analyze({
        "hooks.py": LOGGED,
        "service.py": SERVICE,
        "main.py": "import hooks\nimport service\n\nservice.Service.step = hooks._logged(service.Service.step)\n",
      });
      expect(edge(response, "CALLS", "service.Service.go", "service.Service.step")).toBe("heuristic");
    });

    it("keeps the call verified for a dotted decorator that only returns the class", () => {
      const response = analyze({
        "hooks.py": "def register(cls):\n    return cls\n",
        "service.py": `import hooks\n\n\n@hooks.register\n${SERVICE}`,
      });
      expect(edge(response, "CALLS", "service.Service.go", "service.Service.step")).toBe("verified");
    });
  });

  describe("pytest_collection_modifyitems is called for every item of the session", () => {
    it("caps the tests of other directories when a sibling conftest drops items", () => {
      const response = analyze({ "tests/__init__.py": "", "tests/integration/conftest.py": REMOVE, ...SUITE });
      expect(testClassification(response, "tests.unit.test_core.test_parse_slow")).toBe("heuristic");
      expect(testClassification(response, "tests.integration.test_api.test_api")).toBe("heuristic");
    });

    it("finds the items parameter by name, not by position", () => {
      const response = analyze({
        "tests/__init__.py": "",
        "tests/integration/conftest.py":
          "def pytest_collection_modifyitems(items, session, config):\n    del items[:1]\n",
        ...SUITE,
      });
      expect(testClassification(response, "tests.unit.test_core.test_parse")).toBe("heuristic");
    });

    it("follows a helper of the same module that drops items", () => {
      const response = analyze({
        "tests/__init__.py": "",
        "tests/integration/conftest.py":
          "def _drop(lst, suffix):\n    lst[:] = [i for i in lst if not i.name.endswith(suffix)]\n\n\ndef pytest_collection_modifyitems(config, items):\n    _drop(suffix='_slow', lst=items)\n",
        ...SUITE,
      });
      expect(testClassification(response, "tests.unit.test_core.test_parse")).toBe("heuristic");
    });

    it("counts items passed to a call that cannot be followed as a removal", () => {
      const response = analyze({
        "tests/__init__.py": "",
        "tests/helpers.py": "def drop(items):\n    items[:] = []\n",
        "tests/integration/conftest.py":
          "from tests.helpers import drop\n\n\ndef pytest_collection_modifyitems(config, items):\n    drop(items)\n",
        ...SUITE,
      });
      expect(testClassification(response, "tests.unit.test_core.test_parse")).toBe("heuristic");
    });

    it("keeps the tests verified for a hook that only adds markers or reads the list", () => {
      const response = analyze({
        "tests/__init__.py": "",
        "tests/integration/conftest.py":
          "import pytest\n\n\ndef _mark(items):\n    for item in items:\n        item.add_marker(pytest.mark.slow)\n\n\ndef pytest_collection_modifyitems(config, items):\n    _mark(items)\n    print(len(items))\n    items.sort(key=lambda i: i.name)\n",
        ...SUITE,
      });
      expect(testClassification(response, "tests.unit.test_core.test_parse_slow")).toBe("verified");
    });
  });

  describe("collection hooks that the conftest scan has to find", () => {
    it("reads a hook that a conftest star-imports", () => {
      const response = analyze({
        "conftest.py": "from tests.support import *\n",
        "tests/support.py": WIN_HOOK,
        ...PLAIN,
      });
      expect(testClassification(response, "tests.test_win_registry.test_registry")).toBe("heuristic");
    });

    it("reads a hook defined under if, try or with", () => {
      for (const wrapper of [
        "import sys\n\nif sys.platform != 'win32':\n",
        "try:\n    import missing_zz\nexcept ImportError:\n",
        "import contextlib\n\nwith contextlib.suppress(Exception):\n",
      ]) {
        const response = analyze({
          "conftest.py": `${wrapper}    def pytest_ignore_collect(collection_path, config):\n        return collection_path.name.startswith('test_win')\n`,
          ...PLAIN,
        });
        expect(testClassification(response, "tests.test_win_registry.test_registry")).toBe("heuristic");
      }
    });

    it("reads pytest_plugins of a test module with the effect on the whole session", () => {
      const response = analyze({
        "tests/__init__.py": "",
        "tests/plugins/__init__.py": "",
        "tests/plugins/hide.py": REMOVE.replace("_slow", "_two"),
        "a/__init__.py": "",
        "a/test_one.py": "pytest_plugins = ['tests.plugins.hide']\n\n\ndef test_one():\n    assert True\n",
        "b/__init__.py": "",
        "b/test_two.py": "def test_two():\n    assert True\n",
      });
      expect(testClassification(response, "b.test_two.test_two")).toBe("heuristic");
    });

    it("does not read a star import of the standard library or of pytest as a hook", () => {
      for (const line of ["from os.path import *\n", "from pytest import *\n"]) {
        const response = analyze({ "conftest.py": line, ...PLAIN });
        expect(testClassification(response, "tests.test_win_registry.test_registry")).toBe("verified");
      }
    });

    it("treats a star import that names no module of the request as unknown below the conftest", () => {
      const response = analyze({ "conftest.py": "from sqla_plugin_zz import *\n", ...PLAIN });
      expect(testClassification(response, "tests.test_fast.test_fast")).toBe("heuristic");
    });

    it("keeps fixtures that a conftest star-imports from the request verified", () => {
      const response = analyze({
        "conftest.py": "from tests.fixtures import *\n",
        "tests/fixtures.py": "import pytest\n\n\n@pytest.fixture\ndef thing():\n    return 1\n",
        ...PLAIN,
      });
      expect(testClassification(response, "tests.test_win_registry.test_registry")).toBe("verified");
    });

    it("caps the tests when a conftest imports collect_ignore", () => {
      const response = analyze({
        "conftest.py": "from tests.ignores import collect_ignore\n",
        "tests/ignores.py": "collect_ignore = ['tests/test_win_registry.py']\n",
        ...PLAIN,
      });
      expect(testClassification(response, "tests.test_fast.test_fast")).toBe("heuristic");
    });

    it("does not read an import of another name as collect_ignore", () => {
      const response = analyze({
        "conftest.py": "from tests.ignores import collect_ignore as unused\n",
        "tests/ignores.py": "collect_ignore = ['tests/test_win_registry.py']\n",
        ...PLAIN,
      });
      expect(testClassification(response, "tests.test_fast.test_fast")).toBe("verified");
    });
  });

  describe("unittest load_tests", () => {
    it("is heuristic for a unittest-only module whose load_tests may filter", () => {
      const response = analyze({
        "tests/__init__.py": "",
        "tests/testmath.py": `${UNITTEST_BODY}\n\ndef load_tests(loader, tests, pattern):\n    return loader.loadTestsFromTestCase(FastTests)\n`,
      });
      expect(testClassification(response, "tests.testmath.SlowTests.test_big_sum")).toBe("heuristic");
    });

    it("is heuristic when the package __init__ binds load_tests", () => {
      const response = analyze({
        "tests/__init__.py": "def load_tests(loader, tests, pattern):\n    return tests\n",
        "tests/testmath.py": UNITTEST_BODY,
      });
      expect(testClassification(response, "tests.testmath.FastTests.test_add")).toBe("heuristic");
    });

    it("stays verified for a unittest-only module without load_tests", () => {
      const response = analyze({ "tests/__init__.py": "", "tests/testmath.py": UNITTEST_BODY });
      expect(testClassification(response, "tests.testmath.FastTests.test_add")).toBe("verified");
    });
  });
});
