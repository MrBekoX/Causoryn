/**
 * Python worker facts: the cost of a mount walk, applications that a mount takes
 * through a dict, a comprehension, a loop over modules or a dict that is filled
 * afterwards, `config.option` handed to a call, a registered subclass of a plugin
 * class of another module, and `addinivalue_line` in a loop over literal pairs.
 * Every case names what pytest (9.2 and 8.4) or the framework's own route table
 * (fastapi 0.166 / 0.165, werkzeug 3.1 / 2.3) printed for the example: a capped
 * form is `heuristic` (or has no route), never `verified`, and the controls stay
 * `verified`.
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
    id: "memo-loop-option-facts",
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

const TEST_LAYOUT: Record<string, string> = {
  "pyproject.toml": '[tool.pytest.ini_options]\nmarkers = ["slow: slow tests"]\n',
  "tests/__init__.py": "",
  "tests/test_upload.py":
    "import pytest\n\n\ndef test_upload():\n    assert True\n\n\n@pytest.mark.slow\ndef test_flaky_upload():\n    assert True\n",
};

const MEMO_ROUTES: ReadonlyArray<readonly [string, Record<string, string>, string[]]> = [
    ["chain-of-value-calls", {"main.py": "from fastapi import FastAPI\nfrom versions import create_v1, create_v2\n\nF = {'a': create_v1, 'b': create_v2}\n\n\ndef pick(key):\n    return F[key]()\n\n\ndef outer(key):\n    return pick(key)\n\n\napp = FastAPI()\n\n\n@app.get('/own')\nasync def own():\n    return {}\n\n\napp.mount('/x', outer('a'))\n", "versions.py": "from fastapi import FastAPI\n\n\ndef create_v1():\n    api = FastAPI()\n\n    @api.get('/ping')\n    async def ping():\n        return {}\n\n    return api\n\n\ndef create_v2():\n    api = FastAPI()\n\n    @api.get('/status')\n    async def status():\n        return {}\n\n    return api\n"}, ["GET /own -> main.own verified"]],
    ["two-mounts-share-expansion", {"main.py": "from fastapi import FastAPI\nfrom versions import create_v1, create_v2\n\nF = {'a': create_v1, 'b': create_v2}\napp = FastAPI()\n\n\n@app.get('/own')\nasync def own():\n    return {}\n\n\nfor key in F:\n    app.mount('/' + key, F[key]())\napp.mount('/again', F['a']())\n", "versions.py": "from fastapi import FastAPI\n\n\ndef create_v1():\n    api = FastAPI()\n\n    @api.get('/ping')\n    async def ping():\n        return {}\n\n    return api\n\n\ndef create_v2():\n    api = FastAPI()\n\n    @api.get('/status')\n    async def status():\n        return {}\n\n    return api\n"}, ["GET /own -> main.own verified"]],
    ["deep-chain-nine-functions", {"main.py": "from fastapi import FastAPI\n\ndef f1():\n    return F['n2']()\n\n\ndef f2():\n    return F['n3']()\n\n\ndef f3():\n    return F['n4']()\n\n\ndef f4():\n    return F['n5']()\n\n\ndef f5():\n    return F['n6']()\n\n\ndef f6():\n    return F['n7']()\n\n\ndef f7():\n    return F['n8']()\n\n\ndef f8():\n    return F['n9']()\n\n\ndef f9():\n    api = FastAPI()\n\n    @api.get('/deep')\n    async def deep():\n        return {}\n\n    return api\n\n\nF = {'n1': f1, 'n2': f2, 'n3': f3, 'n4': f4, 'n5': f5, 'n6': f6, 'n7': f7, 'n8': f8, 'n9': f9}\napp = FastAPI()\napp.mount('/x', F['n1']())\n"}, []],
    ["imported-factory-values", {"main.py": "from fastapi import FastAPI\nfrom reg import TABLE\n\napp = FastAPI()\nfor make in TABLE:\n    app.mount('/' + make.__name__, make())\n", "reg.py": "from versions import create_v1, create_v2\n\nTABLE = [create_v1, create_v2]\n", "versions.py": "from fastapi import FastAPI\n\n\ndef create_v1():\n    api = FastAPI()\n\n    @api.get('/ping')\n    async def ping():\n        return {}\n\n    return api\n\n\ndef create_v2():\n    api = FastAPI()\n\n    @api.get('/status')\n    async def status():\n        return {}\n\n    return api\n"}, []],
];
const MOUNT_FORMS: ReadonlyArray<readonly [string, Record<string, string>, string[]]> = [
    ["dict-values-enumerate", {"main.py": "from fastapi import FastAPI\n\nfrom v1 import app as a1\nfrom v2 import app as a2\n\nSUB = {'x': a1, 'y': a2}\napp = FastAPI()\nfor i, sub in enumerate(SUB.values(), 1):\n    app.mount(f'/v{i}', sub)\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["dict-comprehension-then-loop", {"main.py": "from fastapi import FastAPI\n\nfrom v1 import app as a1\nfrom v2 import app as a2\n\nSUB = {'/v1': a1, '/v2': a2}\nMOUNTS = {p: a for p, a in SUB.items()}\napp = FastAPI()\nfor p, a in MOUNTS.items():\n    app.mount(p, a)\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["list-comprehension-of-pairs", {"main.py": "from fastapi import FastAPI\n\nfrom v1 import app as a1\nfrom v2 import app as a2\n\nPAIRS = [('/v1', a1), ('/v2', a2)]\napp = FastAPI()\n[app.mount(p, a) for p, a in PAIRS]\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["sub-app-dict-in-other-file", {"main.py": "from fastapi import FastAPI\n\nfrom registry import SUB\n\napp = FastAPI()\nfor prefix, sub in SUB.items():\n    app.mount(prefix, sub)\n", "registry.py": "from v1 import app as a1\nfrom v2 import app as a2\n\nSUB = {'/v1': a1, '/v2': a2}\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["loop-in-function", {"main.py": "from fastapi import FastAPI\n\nfrom v1 import app as a1\nfrom v2 import app as a2\n\nSUB = {'/v1': a1, '/v2': a2}\napp = FastAPI()\n\n\ndef mount_all():\n    for prefix, sub in SUB.items():\n        app.mount(prefix, sub)\n\n\nmount_all()\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["keyword-mount-loop", {"main.py": "from fastapi import FastAPI\n\nfrom v1 import app as a1\nfrom v2 import app as a2\n\nSUB = {'/v1': a1, '/v2': a2}\napp = FastAPI()\nfor prefix, sub in SUB.items():\n    app.mount(path=prefix, app=sub)\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["loop-over-modules-getattr", {"main.py": "from fastapi import FastAPI\n\nimport v1\nimport v2\n\napp = FastAPI()\nfor prefix, module in (('/v1', v1), ('/v2', v2)):\n    app.mount(prefix, getattr(module, 'app'))\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["loop-over-module-list-attribute", {"main.py": "from fastapi import FastAPI\n\nimport v1\nimport v2\n\nMODULES = [v1, v2]\napp = FastAPI()\nfor module in MODULES:\n    app.mount('/' + module.__name__, module.app)\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["loop-over-unresolved-plugins", {"main.py": "from fastapi import FastAPI\n\nfrom plugins import load\n\napp = FastAPI()\nfor plugin in load():\n    app.mount(plugin.prefix, plugin.app)\n", "plugins.py": "def load():\n    import importlib\n    return [importlib.import_module(n) for n in ('v1', 'v2')]\n", "v1.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/ping')\nasync def ping():\n    return {}\n\n\napp = api\n", "v2.py": "from fastapi import FastAPI\n\napi = FastAPI()\n\n\n@api.get('/status')\nasync def status():\n    return {}\n\n\napp = api\n"}, []],
    ["mounts-dict-update-in-loop", {"frontend.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/home')\ndef home():\n    return 'h'\n", "main.py": "import v1\nimport v2\nfrom frontend import app as front\nfrom werkzeug.middleware.dispatcher import DispatcherMiddleware\n\nSUB = {'/v1': v1.app, '/v2': v2.app}\nmounts = {}\nfor prefix, a in SUB.items():\n    mounts.update({prefix: a})\napp = DispatcherMiddleware(front, mounts)\n", "v1.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/ping')\ndef ping():\n    return 'p'\n", "v2.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/status')\ndef status():\n    return 's'\n"}, []],
    ["mounts-dict-setdefault", {"frontend.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/home')\ndef home():\n    return 'h'\n", "main.py": "import v1\nimport v2\nfrom frontend import app as front\nfrom werkzeug.middleware.dispatcher import DispatcherMiddleware\n\nSUB = {'/v1': v1.app, '/v2': v2.app}\nmounts = {}\nfor prefix, a in SUB.items():\n    mounts.setdefault(prefix, a)\napp = DispatcherMiddleware(front, mounts)\n", "v1.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/ping')\ndef ping():\n    return 'p'\n", "v2.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/status')\ndef status():\n    return 's'\n"}, []],
    ["mounts-dict-subscript-in-function", {"frontend.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/home')\ndef home():\n    return 'h'\n", "main.py": "import v1\nimport v2\nfrom frontend import app as front\nfrom werkzeug.middleware.dispatcher import DispatcherMiddleware\n\nmounts = {}\n\n\ndef register(prefix, a):\n    mounts[prefix] = a\n\n\nregister('/v1', v1.app)\nregister('/v2', v2.app)\napplication = DispatcherMiddleware(front, mounts)\n", "v1.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/ping')\ndef ping():\n    return 'p'\n", "v2.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/status')\ndef status():\n    return 's'\n"}, []],
    ["mounts-dict-comprehension", {"frontend.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/home')\ndef home():\n    return 'h'\n", "main.py": "import v1\nimport v2\nfrom frontend import app as front\nfrom werkzeug.middleware.dispatcher import DispatcherMiddleware\n\nSUB = {'/v1': v1.app, '/v2': v2.app}\nmounts = {p: a for p, a in SUB.items()}\napplication = DispatcherMiddleware(front, mounts)\n", "v1.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/ping')\ndef ping():\n    return 'p'\n", "v2.py": "from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route('/status')\ndef status():\n    return 's'\n"}, []],
    ["control-literal-routes-only", {"main.py": "from fastapi import FastAPI\n\napp = FastAPI()\nSUB = {'a': 1, 'b': 2}\nfor key, value in SUB.items():\n    print(key, value)\n\n\n@app.get('/own')\nasync def own():\n    return {}\n"}, ["GET /own -> main.own verified"]],
    ["control-loop-mounts-static-files", {"main.py": "from fastapi import FastAPI\n\nfrom fastapi.staticfiles import StaticFiles\n\napp = FastAPI()\nfor name in ('a', 'b'):\n    app.mount('/' + name, StaticFiles(directory=name, check_dir=False), name=name)\n\n\n@app.get('/own')\nasync def own():\n    return {}\n"}, ["GET /own -> main.own verified"]],
    ["control-config-dict-from-parameter-in-child-constructor", {"main.py": "from fastapi import FastAPI\n\napp = FastAPI()\n\n\ndef build(flag):\n    cfg = {}\n    cfg['deepLinking'] = flag\n    child = FastAPI(swagger_ui_parameters=cfg)\n    app.mount('/child', child)\n    return child\n\n\nbuild(True)\n", "other.py": "from fastapi import FastAPI\n\napp = FastAPI()\n\n\n@app.get('/other')\nasync def other():\n    return {}\n"}, ["GET /other -> other.other verified"]],
    ["control-two-apps-one-mount-of-instance", {"main.py": "from fastapi import FastAPI\n\napp = FastAPI()\nchild = FastAPI()\nroutes = {}\nroutes['x'] = child\n\n\n@child.get('/c')\nasync def c():\n    return {}\n\n\napp.mount('/child', child)\n", "other.py": "from fastapi import FastAPI\n\napp = FastAPI()\n\n\n@app.get('/other')\nasync def other():\n    return {}\n"}, ["GET /child/c -> main.c verified", "GET /other -> other.other verified"]],
];
const OPTION_FORMS: ReadonlyArray<readonly [string, Record<string, string>, string]> = [
    ["keyword-helper-with-option-in-package", {"tests/conftest.py": "from tests.support import tune\n\n\ndef pytest_configure(config):\n    tune(config.option)\n", "tests/support/__init__.py": "from tests.support.options import tune\n", "tests/support/options.py": "def tune(opts):\n    opts.keyword = 'not flaky'\n"}, "heuristic"],
    ["helper-called-with-keyword-argument", {"tests/conftest.py": "def apply(options=None):\n    options.markexpr = 'not slow'\n\n\ndef pytest_configure(config):\n    apply(options=config.option)\n"}, "heuristic"],
    ["alias-passed-to-helper", {"tests/conftest.py": "def apply(options):\n    options.markexpr = 'not slow'\n\n\ndef pytest_configure(config):\n    opts = config.option\n    apply(opts)\n"}, "heuristic"],
    ["known-args-namespace-to-helper", {"tests/conftest.py": "def apply(ns):\n    ns.markexpr = 'not slow'\n\n\ndef pytest_load_initial_conftests(early_config, parser, args):\n    apply(early_config.known_args_namespace)\n"}, "heuristic"],
    ["method-call-with-option", {"tests/conftest.py": "class Tuner:\n    def apply(self, options):\n        options.markexpr = 'not slow'\n\n\ndef pytest_configure(config):\n    Tuner().apply(config.option)\n"}, "heuristic"],
    ["option-passed-to-vars-update", {"tests/conftest.py": "def pytest_configure(config):\n    vars(config.option).update({'markexpr': 'not slow'})\n"}, "heuristic"],
    ["registered-subclass-of-helper-plugin", {"tests/conftest.py": "from tests.support import MarkerFilter\n\n\nclass ProjectFilter(MarkerFilter):\n    skipped_markers = ('slow',)\n\n\ndef pytest_configure(config):\n    config.pluginmanager.register(ProjectFilter(), 'project-filter')\n", "tests/support.py": "class MarkerFilter:\n    skipped_markers = ()\n\n    def pytest_collection_modifyitems(self, items):\n        items[:] = [i for i in items if not any(m.name in self.skipped_markers for m in i.iter_markers())]\n"}, "heuristic"],
    ["registered-subclass-of-local-subclass-of-helper", {"tests/conftest.py": "from tests.support import MarkerFilter\n\n\nclass Mid(MarkerFilter):\n    pass\n\n\nclass ProjectFilter(Mid):\n    skipped_markers = ('slow',)\n\n\ndef pytest_configure(config):\n    config.pluginmanager.register(ProjectFilter(), 'project-filter')\n", "tests/support.py": "class MarkerFilter:\n    skipped_markers = ()\n\n    def pytest_collection_modifyitems(self, items):\n        items[:] = [i for i in items if not any(m.name in self.skipped_markers for m in i.iter_markers())]\n"}, "heuristic"],
    ["registered-subclass-attribute-base", {"tests/conftest.py": "import tests.support as support\n\n\nclass ProjectFilter(support.MarkerFilter):\n    skipped_markers = ('slow',)\n\n\ndef pytest_configure(config):\n    config.pluginmanager.register(ProjectFilter(), 'project-filter')\n", "tests/support.py": "class MarkerFilter:\n    skipped_markers = ()\n\n    def pytest_collection_modifyitems(self, items):\n        items[:] = [i for i in items if not any(m.name in self.skipped_markers for m in i.iter_markers())]\n"}, "heuristic"],
    ["registered-class-with-object-base-control", {"tests/conftest.py": "class Reporter(object):\n    def pytest_report_header(self):\n        return 'x'\n\n\ndef pytest_configure(config):\n    config.pluginmanager.register(Reporter(), 'reporter')\n"}, "verified"],
    ["registered-class-with-local-base-control", {"tests/conftest.py": "class Base:\n    pass\n\n\nclass Reporter(Base):\n    pass\n\n\ndef pytest_configure(config):\n    config.pluginmanager.register(Reporter(), 'reporter')\n"}, "verified"],
    ["annotated-alias-attribute", {"tests/conftest.py": "import argparse\n\n\ndef pytest_configure(config):\n    ns: argparse.Namespace = config.option\n    ns.keyword = 'not flaky'\n"}, "heuristic"],
    ["option-dict-setdefault", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.__dict__.setdefault('markexpr', 'not slow')\n    config.option.__dict__['markexpr'] = 'not slow'\n"}, "heuristic"],
    ["option-dict-update-kwargs", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.__dict__.update(markexpr='not slow')\n"}, "heuristic"],
    ["reads-only-control", {"tests/conftest.py": "def pytest_configure(config):\n    verbose = getattr(config.option, 'verbose', 0)\n    has = hasattr(config.option, 'markexpr')\n    config._x = (verbose, has, isinstance(config.option, object))\n"}, "verified"],
];
const INI_FORMS: ReadonlyArray<readonly [string, Record<string, string>, string]> = [
    ["loop-pairs-markers-filterwarnings", {"tests/conftest.py": "def pytest_configure(config):\n    for key, value in (('markers', 'a: a'), ('filterwarnings', 'ignore')):\n        config.addinivalue_line(key, value)\n"}, "verified"],
    ["loop-single-names-markers", {"tests/conftest.py": "def pytest_configure(config):\n    for name in ['markers']:\n        config.addinivalue_line(name, 'a: a')\n"}, "verified"],
    ["loop-pairs-with-norecursedirs", {"tests/conftest.py": "def pytest_configure(config):\n    for key, value in (('markers', 'a: a'), ('norecursedirs', 'integration')):\n        config.addinivalue_line(key, value)\n", "tests/integration/__init__.py": "", "tests/integration/test_db.py": "def test_db():\n    assert True\n"}, "heuristic"],
    ["loop-pairs-with-python-files", {"tests/check_extra.py": "def test_extra():\n    assert True\n", "tests/conftest.py": "def pytest_configure(config):\n    for key, value in (('markers', 'a: a'), ('python_files', 'check_*.py')):\n        config.addinivalue_line(key, value)\n"}, "heuristic"],
    ["loop-pairs-with-python-functions", {"tests/conftest.py": "def pytest_configure(config):\n    for key, value in [('python_functions', 'check_*')]:\n        config.addinivalue_line(key, value)\n", "tests/test_more.py": "def check_a():\n    assert True\n"}, "heuristic"],
    ["loop-over-name-list-constant-control", {"tests/conftest.py": "LINES = [('markers', 'a: a')]\n\n\ndef pytest_configure(config):\n    for key, value in LINES:\n        config.addinivalue_line(key, value)\n"}, "heuristic"],
    ["loop-pair-with-non-literal-key", {"tests/conftest.py": "KEY = 'norecursedirs'\n\n\ndef pytest_configure(config):\n    for key, value in ((KEY, 'integration'),):\n        config.addinivalue_line(key, value)\n"}, "heuristic"],
    ["loop-key-rebound-in-body", {"tests/conftest.py": "def pytest_configure(config):\n    for key, value in (('markers', 'a: a'),):\n        key = 'norecursedirs'\n        config.addinivalue_line(key, 'tests')\n"}, "heuristic"],
    ["loop-malformed-pair-shape", {"tests/conftest.py": "def pytest_configure(config):\n    for key, value in (('markers', 'a: a'), 'norecursedirs'):\n        config.addinivalue_line(key, value)\n"}, "heuristic"],
    ["option-verbose-store", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.verbose = 2\n    config.option.tbstyle = 'short'\n"}, "verified"],
    ["option-custom-store", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.astropy_header = True\n"}, "verified"],
    ["option-alias-custom-store", {"tests/conftest.py": "def pytest_configure(config):\n    opts = config.option\n    opts.astropy_header = True\n"}, "verified"],
    ["option-setattr-literal-harmless", {"tests/conftest.py": "def pytest_configure(config):\n    setattr(config.option, 'verbose', 2)\n"}, "verified"],
    ["option-setattr-literal-selecting", {"tests/conftest.py": "def pytest_configure(config):\n    setattr(config.option, 'markexpr', 'not slow')\n"}, "heuristic"],
    ["option-setattr-dynamic-name", {"tests/conftest.py": "NAME = 'markexpr'\n\n\ndef pytest_configure(config):\n    setattr(config.option, NAME, 'not slow')\n"}, "heuristic"],
    ["option-store-deselect", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.deselect = ['tests/test_upload.py::test_flaky_upload']\n"}, "heuristic"],
    ["option-store-collectonly-importmode", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.importmode = 'importlib'\n"}, "heuristic"],
    ["option-store-ignore-glob", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.ignore_glob = ['*flaky*']\n"}, "heuristic"],
    ["option-store-override-ini", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.override_ini = ['python_functions=check_*']\n"}, "heuristic"],
    ["option-store-xdist-numprocesses", {"tests/conftest.py": "def pytest_configure(config):\n    config.option.numprocesses = 2\n    config.option.dist = 'loadscope'\n"}, "verified"],
];

describe.skipIf(!pythonAvailable)("python worker: mount walk cost, mounted dicts, option handed to a call, ini loops", () => {
  describe("the cost of a mount walk", () => {
    it("reads 40 endpoints and a mount whose argument calls through a value in a few seconds", () => {
      const endpoints = Array.from({ length: 40 }, (_, i) => `async def page_${i}(request):\n    return templates.TemplateResponse(request, 'p${i}.html')\n`);
      const routeList = Array.from({ length: 40 }, (_, i) => `    Route('/page/${i}', page_${i}),`);
      const source =
        "from starlette.applications import Starlette\nfrom starlette.config import Config\nfrom starlette.routing import Mount, Route\n" +
        "from starlette.staticfiles import StaticFiles\nfrom starlette.templating import Jinja2Templates\n\nconfig = Config('.env')\ntemplates = Jinja2Templates('t')\n\n\n" +
        `${endpoints.join("\n\n")}\n\nroutes = [\n${routeList.join("\n")}\n    Mount('/static', app=StaticFiles(directory=config('STATIC_DIR', default='static')), name='static'),\n]\napp = Starlette(routes=routes)\n`;
      const started = Date.now();
      const response = analyze({ "app.py": source });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(routes(response)).toEqual([]);
    });
    for (const [name, files, expected] of MEMO_ROUTES) {
      it(`keeps the escapes of a walk that is memoised: ${name}`, () => {
        expect(routes(analyze(files))).toEqual(expected);
      });
    }
  });

  describe("an application that a mount takes through a dict, a comprehension or a loop over modules", () => {
    for (const [name, files, expected] of MOUNT_FORMS) {
      it(`${expected.length === 0 ? "emits no route for" : "keeps the verified route of"} ${name}`, () => {
        expect(routes(analyze(files))).toEqual(expected);
      });
    }
  });

  describe("config.option handed to a call, and a registered subclass of a plugin class of another module", () => {
    for (const [name, files, expected] of OPTION_FORMS) {
      it(`classifies the Tests of ${name} as ${expected}`, () => {
        expect(testClassification(analyze({ ...TEST_LAYOUT, ...files }), "tests.test_upload.test_upload")).toBe(expected);
      });
    }
  });

  describe("addinivalue_line in a loop, and option stores that do not select", () => {
    for (const [name, files, expected] of INI_FORMS) {
      it(`classifies the Tests of ${name} as ${expected}`, () => {
        expect(testClassification(analyze({ ...TEST_LAYOUT, ...files }), "tests.test_upload.test_upload")).toBe(expected);
      });
    }
  });
});
