/**
 * Python worker facts: a local subclass below a guarded
 * def or class, a mixin alias that imports or a star import bind, an `addopts`
 * short option in any spelling (and `-p` read as a plugin), and a
 * factory-built application that a mount takes. Every case names what CPython,
 * pytest (9.2 and 8.4) or the framework's own route table printed for the
 * example; a capped form is `heuristic` (or has no route), never `verified`,
 * and the controls stay `verified`.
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
  readonly nodes: readonly { readonly kind: string; readonly qualifiedName: string; readonly attributes: Record<string, unknown> }[];
  readonly edges: readonly { readonly kind: string; readonly from: Ref; readonly to: Ref; readonly resolution: string }[];
}

const CONFIG_NAMES = new Set(["pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"]);

function analyze(files: Record<string, string>): Response {
  const entries = Object.entries(files);
  const request = {
    id: "alias-addopts-facts",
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

function routes(response: Response): string[] {
  return response.edges
    .filter((e) => e.kind === "ROUTES_TO")
    .map((e) => `${e.from.qualifiedName} -> ${e.to.qualifiedName} ${e.resolution}`)
    .sort();
}

const BASE = "class Base:\n    def run(self):\n        return self.step()\n\n    def step(self):\n        return 'base'\n";
const VIEWS = "class BaseView:\n    def dispatch(self):\n        return self.render()\n\n    def render(self):\n        return 'base'\n";
const MIXINS = "class JsonMixin:\n    def render(self):\n        return 'json'\n\n\nRenderMixin = JsonMixin\n";
const API_TESTS = "def test_fast():\n    assert True\n\n\ndef test_slow():\n    assert True\n";
const QUARANTINE =
  "def pytest_collection_modifyitems(config, items):\n    items[:] = [i for i in items if i.name != 'test_slow']\n";
const BENIGN_PLUGIN = "def pytest_addoption(parser):\n    parser.addoption('--zz', action='store_true')\n\n\ndef pytest_configure(config):\n    pass\n";

describe.skipIf(!pythonAvailable)("python worker: guarded subclasses, import aliases, addopts and factory mounts", () => {
  describe("a local subclass below a guarded def or class", () => {
    const run = (guard: string) =>
      analyze({
        "base.py": BASE,
        "main.py": `from base import Base\n\n${guard}\n\ndef drive():\n    return make().run()\n\n\ndrive()\n`,
      });
    const local = "class Impl(Base):\n            def step(self):\n                return 'x'\n";
    const forms: Record<string, string> = {
      "a def under if": `import sys\n\nif sys.platform == 'linux':\n\n    def make():\n        ${local}\n        return Impl()\n`,
      "a def under for": `for _ in range(1):\n\n    def make():\n        ${local}\n        return Impl()\n`,
      "a def under with": `import contextlib\n\nwith contextlib.suppress(ImportError):\n\n    def make():\n        ${local}\n        return Impl()\n`,
      "a nested def under try": "try:\n    import json\n\n    def make():\n        def inner():\n            class Impl(Base):\n                def step(self):\n                    return 'x'\n\n            return Impl()\n\n        return inner()\n\nexcept ImportError:\n    make = None\n",
    };
    for (const [name, source] of Object.entries(forms)) {
      it(`caps the call that ${name} overrides`, () => {
        expect(edge(run(source), "CALLS", "base.Base.run", "base.Base.step")).toBe("heuristic");
      });
    }

    it("keeps the call verified when the local subclass binds another name", () => {
      const source = "import sys\n\nif sys.platform == 'linux':\n\n    def make():\n        class Impl(Base):\n            def other(self):\n                return 1\n\n        return Impl()\n";
      expect(edge(run(source), "CALLS", "base.Base.run", "base.Base.step")).toBe("verified");
    });
  });

  describe("a mixin alias that an import fallback or a star import binds", () => {
    const run = (api: string, extra: Record<string, string> = {}) =>
      analyze({
        "views.py": VIEWS,
        "mixins.py": MIXINS,
        "xml_mixins.py": "class XmlMixin:\n    def render(self):\n        return 'xml'\n",
        "api.py": api,
        ...extra,
      });
    const cls = "\n\nclass ApiView(RenderMixin, BaseView):\n    pass\n";
    const fallbacks: Record<string, string> = {
      "try/except imports": `try:\n    from xml_mixins import XmlMixin as RenderMixin\nexcept ImportError:\n    from mixins import JsonMixin as RenderMixin\nfrom views import BaseView\n${cls}`,
      "if/else imports": `import os\n\nif os.environ.get('X'):\n    from xml_mixins import XmlMixin as RenderMixin\nelse:\n    from mixins import JsonMixin as RenderMixin\nfrom views import BaseView\n${cls}`,
      "a star import of a module of the request": `from mixins import *\nfrom views import BaseView\n${cls}`,
      "a module that two imports bind": `try:\n    import _speedups_zz as impl\nexcept ImportError:\n    import mixins as impl\nfrom views import BaseView\n\n\nclass ApiView(impl.JsonMixin, BaseView):\n    pass\n`,
    };
    for (const [name, source] of Object.entries(fallbacks)) {
      it(`caps a call through ${name}`, () => {
        expect(edge(run(source), "CALLS", "views.BaseView.dispatch", "views.BaseView.render")).toBe("heuristic");
      });
    }

    it("keeps the call verified when both imports name a module outside the request", () => {
      const source = `try:\n    from json import JSONEncoder as RenderMixin\nexcept ImportError:\n    from collections import OrderedDict as RenderMixin\nfrom views import BaseView\n${cls}`;
      expect(edge(run(source), "CALLS", "views.BaseView.dispatch", "views.BaseView.render")).toBe("verified");
    });

    it("keeps the call verified when the alias stands after the base that leads to the class", () => {
      const source = `try:\n    from xml_mixins import XmlMixin as RenderMixin\nexcept ImportError:\n    from mixins import JsonMixin as RenderMixin\nfrom views import BaseView\n\n\nclass ApiView(BaseView, RenderMixin):\n    pass\n`;
      expect(edge(run(source), "CALLS", "views.BaseView.dispatch", "views.BaseView.render")).toBe("verified");
    });
  });

  describe("addopts short options in any spelling", () => {
    const tests = { "tests/__init__.py": "", "tests/test_api.py": API_TESTS };
    const ini = (opts: string) => ({ "pytest.ini": `[pytest]\naddopts = ${opts}\n`, ...tests });
    const toml = (items: string[]) => ({
      "pyproject.toml": `[tool.pytest.ini_options]\naddopts = [${items.map((i) => JSON.stringify(i)).join(", ")}]\n`,
      ...tests,
    });
    const capped: Record<string, Record<string, string>> = {
      "an attached -k": ini("-ksmoke"),
      "joined flags and -k": ini("-xk smoke"),
      "an attached -m": ini("-vmsmoke"),
      "a TOML list item -m EXPR": toml(["-m smoke"]),
      "a TOML list item -qk EXPR": toml(["-qk smoke"]),
      "an attached -o": ini("-opython_files=check_*.py"),
      "an attached -c": ini("-cother.ini"),
      "-p no:NAME": ini("-p no:cacheprovider"),
      "an attached -pno:NAME": ini("-pno:cacheprovider"),
    };
    for (const [name, files] of Object.entries(capped)) {
      it(`makes the collection unknown for ${name}`, () => {
        expect(testClassification(analyze(files), "tests.test_api.test_slow")).toBe("heuristic");
      });
    }

    const plugin = (opts: string, text: string, extra: Record<string, string> = {}) =>
      analyze({ ...ini(opts), "plug.py": text, ...extra });
    it("caps a -p plugin of the request that drops items", () => {
      expect(testClassification(plugin("-p plug", QUARANTINE), "tests.test_api.test_fast")).toBe("heuristic");
    });
    it("caps an attached -p plugin of the request that drops items", () => {
      expect(testClassification(plugin("-pplug", QUARANTINE), "tests.test_api.test_fast")).toBe("heuristic");
    });
    it("caps a TOML list item -p plugin whose star import brings a removing hook", () => {
      const response = analyze({
        ...toml(["--strict-markers", "-p plug"]),
        "plug.py": "from quarantine import *\n",
        "quarantine.py": QUARANTINE,
      });
      expect(testClassification(response, "tests.test_api.test_fast")).toBe("heuristic");
    });
    it("keeps the Tests verified for a -p plugin of the request that defines no collection hook", () => {
      expect(testClassification(plugin("-p plug", BENIGN_PLUGIN), "tests.test_api.test_fast")).toBe("verified");
    });
    it("keeps the Tests verified for the trio spelling with a benign plugin", () => {
      const response = analyze({
        ...toml(["--strict-markers", "-p tests.plug", "--import-mode=importlib"]),
        "tests/plug.py": BENIGN_PLUGIN,
      });
      expect(testClassification(response, "tests.test_api.test_fast")).toBe("verified");
    });
    it("keeps the Tests verified for an installed plugin and for flags with an attached value", () => {
      expect(testClassification(analyze(ini("-p pytester")), "tests.test_api.test_fast")).toBe("verified");
      expect(testClassification(analyze(ini("-ra -q -x")), "tests.test_api.test_fast")).toBe("verified");
      expect(testClassification(analyze(ini("-Wignore::DeprecationWarning -v")), "tests.test_api.test_fast")).toBe("verified");
    });
  });

  describe("a factory-built application that a mount takes", () => {
    const sub = "from fastapi import FastAPI\n\n\ndef create_v1() -> FastAPI:\n    api = FastAPI()\n\n    @api.get('/ping')\n    def ping():\n        return 'pong'\n\n    return api\n";
    const forms: Record<string, Record<string, string>> = {
      "a call argument": { "main.py": `${sub}\n\napp = FastAPI()\napp.mount('/v1', create_v1())\n` },
      "a keyword argument": { "main.py": `${sub}\n\napp = FastAPI()\napp.mount(path='/v1', app=create_v1())\n` },
      "a name bound to the call": { "main.py": `${sub}\n\nsub = create_v1()\napp = FastAPI()\napp.mount('/v1', sub)\n` },
      "a factory of another module": {
        "sub.py": sub,
        "main.py": "from fastapi import FastAPI\n\nfrom sub import create_v1\n\napp = FastAPI()\napp.mount('/v1', create_v1())\n",
      },
      "a factory that returns another factory's result": {
        "main.py": `${sub}\n\ndef outer() -> FastAPI:\n    return create_v1()\n\n\napp = FastAPI()\napp.mount('/v1', outer())\n`,
      },
      "a dispatcher of Flask factories": {
        "main.py":
          "from flask import Flask\nfrom werkzeug.middleware.dispatcher import DispatcherMiddleware\n\n\ndef make(name):\n    sub = Flask(name)\n\n    @sub.route('/hello')\n    def hello():\n        return name\n\n    return sub\n\n\nroot = Flask(__name__)\napp = DispatcherMiddleware(root, {'/a': make('a'), '/b': make('b')})\n",
      },
    };
    for (const [name, files] of Object.entries(forms)) {
      it(`emits no route for ${name}`, () => {
        expect(routes(analyze(files))).toEqual([]);
      });
    }

    it("keeps the routes of an application that a factory returns and nothing mounts", () => {
      const response = analyze({ "main.py": `${sub}\n\napp = create_v1()\n` });
      expect(routes(response)).toHaveLength(1);
      expect(routes(response)[0]).toContain("main.create_v1.ping");
      expect(routes(response)[0]).toMatch(/verified$/);
    });
  });
});
