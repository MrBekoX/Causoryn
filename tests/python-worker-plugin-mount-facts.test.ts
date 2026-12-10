/**
 * Python worker facts: a plugin or conftest that changes the selection of a
 * session without a collection hook, `-p no:NAME`, applications that a mount
 * takes through a loop, a rebound name, a dict of factories or a wrapper call,
 * a Flask application behind `DispatcherMiddleware`, and a call base before the
 * leading base. Every case names what CPython, pytest (9.2 and 8.4) or the
 * framework printed for the example; a capped form is `heuristic` (or has no
 * route), never `verified`, and the controls stay `verified`.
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
    id: "plugin-mount-facts",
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

const TESTS = "import pytest\n\n\ndef test_upload():\n    assert True\n\n\n@pytest.mark.slow\ndef test_flaky_upload():\n    assert True\n";
const PYPROJECT = (addopts: string): string =>
  `[tool.pytest.ini_options]\naddopts = "${addopts}"\nmarkers = ["slow: slow tests"]\n`;
const VERS =
  "from fastapi import FastAPI\n\n\ndef create_v1() -> FastAPI:\n    api = FastAPI()\n\n    @api.get('/ping')\n    async def ping():\n        return {}\n\n    return api\n\n\ndef create_v2() -> FastAPI:\n    api = FastAPI()\n\n    @api.get('/status')\n    async def status():\n        return {}\n\n    return api\n";
const FLASK_HEAD =
  "from flask import Flask\nfrom werkzeug.middleware.dispatcher import DispatcherMiddleware\n\n\ndef metrics_app(environ, start_response):\n    return []\n\n\n";

describe.skipIf(!pythonAvailable)("python worker: plugin effects, -p no:, mounted factories, wsgi_app wrappers, call bases", () => {
  describe("a plugin or conftest that changes the selection without a collection hook", () => {
    const run = (plugin: string, extra: Record<string, string> = {}, addopts = "-ra -p tests.plugin") =>
      analyze({
        "pyproject.toml": PYPROJECT(addopts),
        "tests/__init__.py": "",
        "tests/test_upload.py": TESTS,
        "tests/plugin.py": plugin,
        ...extra,
      });
    const cls = (r: Response) => testClassification(r, "tests.test_upload.test_upload");
    const capped: Record<string, string> = {
      "pytest_configure that sets the mark expression": "def pytest_configure(config):\n    config.option.markexpr = 'not slow'\n",
      "pytest_sessionstart that sets the keyword": "def pytest_sessionstart(session):\n    session.config.option.keyword = 'not flaky'\n",
      "an alias of the option namespace": "def pytest_configure(config):\n    opts = config.option\n    opts.markexpr = 'not slow'\n",
      "setattr on the option namespace": "def pytest_configure(config):\n    setattr(config.option, 'markexpr', 'not slow')\n",
      "a deselect list": "def pytest_configure(config):\n    config.option.deselect = ['tests/test_upload.py::test_flaky_upload']\n",
      "a norecursedirs line": "def pytest_configure(config):\n    config.addinivalue_line('norecursedirs', 'integration')\n",
      "an ini name that is not a literal": "NAME = 'norecursedirs'\n\n\ndef pytest_configure(config):\n    config.addinivalue_line(NAME, 'integration')\n",
      "an args mutation": "def pytest_load_initial_conftests(early_config, parser, args):\n    args.extend(['-m', 'not slow'])\n",
      "a registered class of another module": "from tests.extra import Quarantine\n\n\ndef pytest_configure(config):\n    config.pluginmanager.register(Quarantine())\n",
      "a registered module object": "import tests.extra as extra\n\n\ndef pytest_configure(config):\n    pm = config.pluginmanager\n    pm.register(extra)\n",
      "a helper module that writes the option": "from tests.helper import apply\n\n\ndef pytest_configure(config):\n    apply(config)\n",
    };
    const extra = {
      "tests/extra.py": "class Quarantine:\n    pass\n",
      "tests/helper.py": "def apply(config):\n    config.option.markexpr = 'not slow'\n",
    };
    for (const [name, source] of Object.entries(capped)) {
      it(`caps a -p plugin with ${name}`, () => {
        expect(cls(run(source, extra))).toBe("heuristic");
      });
    }

    it("caps the same forms in a conftest and in a plugin package __init__", () => {
      const conftest = analyze({
        "pyproject.toml": PYPROJECT("-ra"),
        "tests/__init__.py": "",
        "tests/test_upload.py": TESTS,
        "conftest.py": "def pytest_sessionstart(session):\n    session.config.option.markexpr = 'not slow'\n",
      });
      expect(cls(conftest)).toBe("heuristic");
      const pkg = analyze({
        "pyproject.toml": PYPROJECT("-ra -p tests.plug"),
        "tests/__init__.py": "",
        "tests/test_upload.py": TESTS,
        "tests/plug/__init__.py": "def pytest_configure(config):\n    config.option.markexpr = 'not slow'\n",
      });
      expect(cls(pkg)).toBe("heuristic");
    });

    const harmless: Record<string, string> = {
      "reads of the options": "def pytest_configure(config):\n    expr = config.option.markexpr\n    config.getoption('-m')\n    config._seen = bool(expr)\n",
      "literal markers and filterwarnings lines": "def pytest_configure(config):\n    config.addinivalue_line('markers', 'slow: slow tests')\n    config.addinivalue_line('filterwarnings', 'ignore::DeprecationWarning')\n",
      "a class of the same module that is registered": "class Reporter:\n    def pytest_report_header(self):\n        return 'x'\n\n\ndef pytest_configure(config):\n    config.pluginmanager.register(Reporter(), 'reporter')\n",
      "only an option and a pyfunc hook (the trio plugin)": "def pytest_addoption(parser):\n    parser.addoption('--zz', action='store_true')\n\n\ndef pytest_configure(config):\n    config.addinivalue_line('markers', 'trio: trio tests')\n\n\ndef pytest_pyfunc_call(pyfuncitem):\n    return None\n",
    };
    for (const [name, source] of Object.entries(harmless)) {
      it(`keeps the Tests verified for a plugin with ${name}`, () => {
        expect(cls(run(source))).toBe("verified");
      });
    }
  });

  describe("-p no:NAME", () => {
    const run = (opts: string, extra: Record<string, string> = {}) =>
      analyze({
        "pyproject.toml": `[tool.pytest.ini_options]\naddopts = ${opts}\n`,
        "tests/__init__.py": "",
        "tests/test_upload.py": "def test_upload():\n    assert True\n",
        ...extra,
      });
    const cls = (r: Response) => testClassification(r, "tests.test_upload.test_upload");
    for (const name of ["python", "unittest", "pytest_python", "mark", "fixtures", "tests/conftest.py"]) {
      it(`caps -p no:${name}`, () => {
        expect(cls(run(`"-p no:${name}"`))).toBe("heuristic");
      });
    }
    it("caps -p no: of a plugin module of the request", () => {
      expect(cls(run('"-p no:tests.plug"', { "tests/plug.py": "x = 1\n" }))).toBe("heuristic");
    });
    for (const name of ["cacheprovider", "asyncio", "randomly", "warnings", "doctest"]) {
      it(`keeps the Tests verified for -p no:${name}`, () => {
        expect(cls(run(`"-p no:${name}"`))).toBe("verified");
      });
    }
    it("keeps the Tests verified for the attached and the TOML list spellings of a harmless plugin", () => {
      expect(cls(run('"-pno:cacheprovider"'))).toBe("verified");
      expect(cls(run('["-ra", "-p", "no:randomly", "-p", "no:asyncio"]'))).toBe("verified");
    });
  });

  describe("an application that a mount takes through a loop, a rebound name, a dict or a wrapper", () => {
    const forms: Record<string, Record<string, string>> = {
      "a loop over factories": {
        "versions.py": VERS,
        "main.py": "from fastapi import FastAPI\nfrom versions import create_v1, create_v2\n\napp = FastAPI()\nfor prefix, factory in (('/v1', create_v1), ('/v2', create_v2)):\n    app.mount(prefix, factory())\n",
      },
      "a loop over instances": {
        "versions.py": VERS,
        "main.py": "from fastapi import FastAPI\nfrom versions import create_v1, create_v2\n\napp = FastAPI()\nfor prefix, sub in [('/v1', create_v1()), ('/v2', create_v2())]:\n    app.mount(prefix, sub)\n",
      },
      "a rebound name": {
        "versions.py": VERS,
        "main.py": "from fastapi import FastAPI\nfrom versions import create_v1, create_v2\n\napp = FastAPI()\nsub = create_v1()\napp.mount('/v1', sub)\nsub = create_v2()\napp.mount('/v2', sub)\n",
      },
      "a dict of factories of another module": {
        "versions.py": VERS,
        "registry.py": "from versions import create_v1, create_v2\n\nFACTORIES = {'/v1': create_v1, '/v2': create_v2}\n",
        "main.py": "from fastapi import FastAPI\nfrom registry import FACTORIES\n\napp = FastAPI()\nfor prefix, make in FACTORIES.items():\n    app.mount(prefix, make())\n",
      },
      "a factory that returns a middleware wrapper": {
        "main.py": "from fastapi import FastAPI\nfrom starlette.middleware.cors import CORSMiddleware\n\n\ndef create_public_api():\n    api = FastAPI()\n\n    @api.get('/ping')\n    async def ping():\n        return {}\n\n    return CORSMiddleware(api, allow_origins=['*'])\n\n\napp = FastAPI()\napp.mount('/public', create_public_api())\n",
      },
      "a wrapped variable that another module imports": {
        "v1.py": "from fastapi import FastAPI\nfrom starlette.middleware.cors import CORSMiddleware\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = CORSMiddleware(api, allow_origins=['*'])\n",
        "main.py": "from fastapi import FastAPI\nimport v1\n\napp = FastAPI()\napp.mount('/v1', v1.app)\n",
      },
    };
    for (const [name, files] of Object.entries(forms)) {
      it(`emits no route for ${name}`, () => {
        expect(routes(analyze(files))).toEqual([]);
      });
    }

    it("keeps the route of an application whose mount only takes a static directory", () => {
      const response = analyze({
        "main.py": "from pathlib import Path\n\nfrom fastapi import FastAPI\nfrom fastapi.staticfiles import StaticFiles\n\n\ndef static_dir():\n    return str(Path(__file__).parent)\n\n\napp = FastAPI()\napp.mount('/static', StaticFiles(directory=static_dir(), check_dir=False))\n\n\n@app.get('/ping')\nasync def ping():\n    return {}\n",
      });
      expect(routes(response)).toEqual(["GET /ping -> main.ping verified"]);
    });
  });

  describe("a Flask application behind DispatcherMiddleware", () => {
    const run = (source: string) => routes(analyze({ "app.py": FLASK_HEAD + source }));
    const hello = "app = Flask(__name__)\n\n\n@app.route('/hello')\ndef hello():\n    return 'hi'\n\n\n";
    it("keeps the routes of X when X.wsgi_app is wrapped and stored back", () => {
      expect(run(`${hello}app.wsgi_app = DispatcherMiddleware(app.wsgi_app, {'/metrics': metrics_app})\n`)).toEqual([
        "GET /hello -> app.hello verified",
      ]);
      expect(run(`${hello}app.wsgi_app = DispatcherMiddleware(app=app.wsgi_app, mounts={'/metrics': metrics_app})\n`)).toEqual([
        "GET /hello -> app.hello verified",
      ]);
    });
    it("drops a route that a mount key shadows", () => {
      const source = `${hello}@app.route('/metrics/info')\ndef info():\n    return 'x'\n\n\napp.wsgi_app = DispatcherMiddleware(app.wsgi_app, {'/metrics': metrics_app})\n`;
      expect(run(source)).toEqual(["GET /hello -> app.hello verified"]);
    });
    it("emits no route when the mount keys are not literal or X is not the wrapped receiver", () => {
      expect(run(`${hello}K = '/m'\napp.wsgi_app = DispatcherMiddleware(app.wsgi_app, {K: metrics_app})\n`)).toEqual([]);
      expect(run(`${hello}other = Flask('o')\nother.wsgi_app = DispatcherMiddleware(app.wsgi_app, {'/o': other})\n`)).toEqual([]);
    });
  });

  describe("a call base before the leading base", () => {
    const run = (api: string) =>
      analyze({
        "views.py": "class BaseView:\n    def dispatch(self):\n        return self.render()\n\n    def render(self):\n        return 'html'\n",
        "mixins.py": "class JsonMixin:\n    def render(self):\n        return 'json'\n\n\ndef renderer(kind):\n    return JsonMixin\n",
        "api.py": api,
      });
    const rel = (r: Response) => edge(r, "CALLS", "views.BaseView.dispatch", "views.BaseView.render");
    it("caps a self call that a call base may override", () => {
      expect(rel(run("from mixins import renderer\nfrom views import BaseView\n\n\nclass ApiView(renderer('json'), BaseView):\n    pass\n"))).toBe("heuristic");
      expect(rel(run("import mixins\nfrom views import BaseView\n\n\nclass ApiView(mixins.renderer('json'), BaseView):\n    pass\n"))).toBe("heuristic");
    });
    it("keeps the call verified when the call base stands after the leading base", () => {
      expect(rel(run("from mixins import renderer\nfrom views import BaseView\n\n\nclass ApiView(BaseView, renderer('json')):\n    pass\n"))).toBe("verified");
    });
  });
});
