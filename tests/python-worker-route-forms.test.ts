/**
 * Python worker routes registered by application factories, `add_api_route` and
 * `add_url_rule`. Every case lists the routes that the framework's own route
 * table printed for the example (FastAPI 0.166 and 0.165, Flask 3.1 and 2.3; the
 * oracle is `tools/oracle_routes.py` of the Python standard) or, for a capped
 * form, the empty list: the worker emits no route that is not proven.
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
  readonly qualifiedName: string;
}
interface Response {
  readonly warnings: readonly string[];
  readonly edges: readonly { readonly kind: string; readonly from: Ref; readonly to: Ref; readonly resolution: string }[];
}

function routesOf(files: Record<string, string>): { routes: string[]; warnings: readonly string[] } {
  const request = {
    id: "route-forms",
    type: "analyze",
    protocolVersion: "1",
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
  };
  const result = spawnSync("python", ["-I", "-B", "-X", "utf8", WORKER_SCRIPT], {
    input: `${JSON.stringify(request)}\n`,
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
  });
  expect(result.status).toBe(0);
  const response = JSON.parse(result.stdout.split("\n").find((line) => line.trim().length > 0) ?? "{}") as Response;
  const routes = response.edges
    .filter((edge) => edge.kind === "ROUTES_TO")
    .map((edge) => {
      expect(edge.resolution).toBe("verified");
      return `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`;
    })
    .sort();
  return { routes, warnings: response.warnings };
}

const AUTH = [
  "from flask import Blueprint",
  "",
  'bp = Blueprint("auth", __name__, url_prefix="/auth")',
  "",
  '@bp.route("/register", methods=("GET", "POST"))',
  "def register():",
  '    return "r"',
  "",
].join("\n");
const USERS = [
  "from fastapi import APIRouter",
  "",
  'router = APIRouter(prefix="/users")',
  "",
  '@router.get("/{uid}")',
  "def get_user(uid: int):",
  "    return uid",
  "",
].join("\n");
const REGISTER = ["GET /auth/register -> pkg.auth.register", "POST /auth/register -> pkg.auth.register"];

function flaskFactory(body: string, tail: string): Record<string, string> {
  return { "pkg/__init__.py": "", "pkg/auth.py": AUTH, "main.py": `from flask import Flask\nfrom pkg import auth\n\n${body}\n${tail}\n` };
}

const FACTORY = "def create_app(test_config=None):\n    app = Flask(__name__)\n    if test_config is None:\n        app.config['X'] = 1\n    else:\n        app.config.update(test_config)\n    app.register_blueprint(auth.bp)\n    return app\n";

describe.skipIf(!pythonAvailable)("python worker: factories, add_api_route and add_url_rule", () => {
  it("an application factory that is called registers its blueprint (configuration branches do not matter)", () => {
    expect(routesOf(flaskFactory(FACTORY, "app = create_app()")).routes).toEqual(REGISTER);
  });

  it("a factory with a Flask factory name needs no call; a factory with another name does", () => {
    expect(routesOf(flaskFactory(FACTORY, "")).routes).toEqual(REGISTER);
    const renamed = routesOf(flaskFactory(FACTORY.replace("create_app", "build"), ""));
    expect(renamed.routes).toEqual([]);
    expect(renamed.warnings.join("\n")).toContain("is not called in the request and flask does not call it by itself");
  });

  it("a factory is capped when a registration is conditional, in a loop, or the app is passed on or rebound before it", () => {
    const capped = [
      "def create_app():\n    app = Flask(__name__)\n    if app.debug:\n        app.register_blueprint(auth.bp)\n    return app\n",
      "def create_app():\n    app = Flask(__name__)\n    for bp in (auth.bp,):\n        app.register_blueprint(bp)\n    return app\n",
      "def create_app():\n    app = Flask(__name__)\n    print(repr(app))\n    app.register_blueprint(auth.bp)\n    return app\n",
      "def create_app():\n    app = Flask(__name__)\n    app = Flask('other')\n    app.register_blueprint(auth.bp)\n    return app\n",
      "def create_app(early=False):\n    app = Flask(__name__)\n    if early:\n        return app\n    app.register_blueprint(auth.bp)\n    return app\n",
    ];
    for (const body of capped) expect(routesOf(flaskFactory(body, "app = create_app()")).routes, body).toEqual([]);
  });

  it("two factories that register one blueprint serve both prefixes; a factory nobody calls serves none", () => {
    const two =
      "def create_a():\n    app = Flask(__name__)\n    app.register_blueprint(auth.bp, url_prefix='/a')\n    return app\n\n" +
      "def build_b():\n    app = Flask(__name__)\n    app.register_blueprint(auth.bp, url_prefix='/b')\n    return app\n";
    expect(routesOf(flaskFactory(two, "app_a = create_a()")).routes).toEqual(["GET /a/register -> pkg.auth.register", "POST /a/register -> pkg.auth.register"]);
  });

  it("a FastAPI factory needs a call, whatever its name", () => {
    const body = "def create_app():\n    app = FastAPI()\n    app.include_router(users.router, prefix='/api')\n    return app\n";
    const files = (tail: string): Record<string, string> => ({
      "api/__init__.py": "",
      "api/users.py": USERS,
      "main.py": `from fastapi import FastAPI\nfrom api import users\n\n${body}\n${tail}\n`,
    });
    expect(routesOf(files("app = create_app()")).routes).toEqual(["GET /api/users/{uid} -> api.users.get_user"]);
    expect(routesOf(files("")).routes).toEqual([]);
  });

  it("a local application that is mounted serves its routes below the mount, and nowhere when the mount is conditional", () => {
    const body = (mount: string): string =>
      `def create_app():\n    app = FastAPI()\n    sub = FastAPI()\n\n    @sub.get('/s')\n    def s():\n        return 1\n\n${mount}    return app\n`;
    const files = (mount: string): Record<string, string> => ({ "main.py": `from fastapi import FastAPI\n\n${body(mount)}\napp = create_app()\n` });
    expect(routesOf(files("    app.mount('/m', sub)\n")).routes).toEqual(["GET /m/s -> main.create_app.s"]);
    expect(routesOf(files("    if app.debug:\n        app.mount('/m', sub)\n")).routes).toEqual([]);
  });

  it("add_api_route registers a route like the decorator, with the router prefix", () => {
    const files = {
      "main.py":
        "from fastapi import APIRouter, FastAPI\n\ndef ping():\n    return 1\n\nrouter = APIRouter(prefix='/r')\nrouter.add_api_route('/ping', ping, methods=['post', 'Put'])\napp = FastAPI(root_path='/svc')\napp.include_router(router, prefix='/p')\napp.add_api_route('/plain', ping)\n",
    };
    expect(routesOf(files).routes).toEqual([
      "GET /plain -> main.ping",
      "POST /p/r/ping -> main.ping",
      "PUT /p/r/ping -> main.ping",
    ]);
  });

  it("add_api_route is capped for a non-literal methods, a lambda, a conditional call and a router nobody includes", () => {
    const head = "from fastapi import APIRouter, FastAPI\nimport os\n\ndef ping():\n    return 1\n\nrouter = APIRouter()\napp = FastAPI()\n";
    for (const tail of [
      "app.add_api_route('/a', ping, methods=[os.environ.get('V', 'GET')])\n",
      "app.add_api_route('/a', lambda: 1)\n",
      "if os.environ.get('X'):\n    app.add_api_route('/a', ping)\n",
      "router.add_api_route('/a', ping)\n",
    ]) {
      expect(routesOf({ "main.py": head + tail }).routes, tail).toEqual([]);
    }
  });

  it("add_url_rule registers one route per HTTP method of a MethodView and GET for a plain View or function", () => {
    const files = {
      "main.py": [
        "from flask import Flask",
        "from flask.views import MethodView, View",
        "",
        "class Items(MethodView):",
        "    def get(self):",
        "        return 'g'",
        "",
        "    def post(self):",
        "        return 'p'",
        "",
        "class Page(View):",
        "    def dispatch_request(self):",
        "        return 'v'",
        "",
        "def index():",
        "    return 'i'",
        "",
        "app = Flask(__name__)",
        "app.add_url_rule('/items', view_func=Items.as_view('items'))",
        "app.add_url_rule('/page', view_func=Page.as_view('page'))",
        "app.add_url_rule('/', 'index', index, methods=['GET', 'post'])",
        "",
      ].join("\n"),
    };
    expect(routesOf(files).routes).toEqual([
      "GET / -> main.index",
      "GET /items -> main.Items.get",
      "GET /page -> main.Page.dispatch_request",
      "POST / -> main.index",
      "POST /items -> main.Items.post",
    ]);
  });

  it("add_url_rule is capped when the class sets methods, inherits a handler, or the view is a variable", () => {
    const head = "from flask import Flask\nfrom flask.views import MethodView\n\n";
    for (const body of [
      "class Items(MethodView):\n    methods = ['GET']\n\n    def get(self):\n        return 'g'\n\n    def post(self):\n        return 'p'\n\napp = Flask(__name__)\napp.add_url_rule('/i', view_func=Items.as_view('i'))\n",
      "class Base(MethodView):\n    def get(self):\n        return 'g'\n\nclass Items(Base):\n    def post(self):\n        return 'p'\n\napp = Flask(__name__)\napp.add_url_rule('/i', view_func=Items.as_view('i'))\n",
      "class Items(MethodView):\n    def get(self):\n        return 'g'\n\nview = Items.as_view('i')\napp = Flask(__name__)\napp.add_url_rule('/i', view_func=view)\n",
      "class Items(MethodView):\n    def get(self):\n        return 'g'\n\nItems.methods = ['GET']\napp = Flask(__name__)\napp.add_url_rule('/i', view_func=Items.as_view('i'))\n",
    ]) {
      expect(routesOf({ "main.py": head + body }).routes, body).toEqual([]);
    }
  });

  it("add_url_rule on a blueprint joins the url_prefix of its registration", () => {
    const files = {
      "main.py":
        "from flask import Blueprint, Flask\n\ndef index():\n    return 'i'\n\nbp = Blueprint('b', __name__, url_prefix='/own')\nbp.add_url_rule('/x', view_func=index)\napp = Flask(__name__)\napp.register_blueprint(bp, url_prefix='/over')\n",
    };
    expect(routesOf(files).routes).toEqual(["GET /over/x -> main.index"]);
  });
});
