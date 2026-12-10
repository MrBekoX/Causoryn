import { describe, expect, it } from "vitest";

import { analyzeTypeScriptProgram, type TsAdapterSourceFile, type TypeScriptAdapterResult } from "../src/index.js";

/**
 * Rules for registrations that are reached only conditionally (through a function), writes to the exported configuration
 * object after its literal, Jest `modulePathIgnorePatterns`, Vitest `%p` titles, bare Vitest setup file names and the
 * shadowing of a mounted router's route by a route of the application. Every case builds its input in memory.
 */

const ROOT = "/virtual/project";

function run(sources: Record<string, string>, packageJson?: Record<string, unknown>): TypeScriptAdapterResult {
  const files: TsAdapterSourceFile[] = Object.entries(sources).map(([relativePath, content]) => ({ relativePath, content }));
  return analyzeTypeScriptProgram({
    workspaceId: "w_reach",
    rootDir: ROOT,
    sources: files,
    packageFiles: [{ relativePath: "package.json", content: JSON.stringify(packageJson ?? { name: "p", private: true }) }],
  });
}

const endpoints = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName).sort();
const edgesOf = (result: TypeScriptAdapterResult, kind: string) => result.edges.filter((edge) => edge.kind === kind);
const tests = (result: TypeScriptAdapterResult): string[] => result.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName).sort();
const sites = (result: TypeScriptAdapterResult, relativePath: string): string[] => {
  const file = result.nodes.find((node) => node.kind === "File" && node.qualifiedName === relativePath);
  const kept = (file?.attributes?.["unprovenRoutes"] ?? []) as Array<Record<string, unknown>>;
  return kept.map((site) => `${String(site["method"])} ${String(site["path"])}`);
};

const EXPRESS = { name: "p", private: true, dependencies: { express: "^4.19.0" } };
const HEAD = ["const express = require('express');", "const app = express();", "function h(req, res) { res.json({}); }", ""].join("\n");

describe("a registration inside a function that is reached conditionally", () => {
  it("is not proven when the only call of the function is conditional", () => {
    const result = run({ "server.js": `${HEAD}function dbg(a) { a.get('/debug', h); }\nif (process.env.X) { dbg(app); }\napp.get('/users', h);\n` }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /users"]);
    expect(sites(result, "server.js")).toContain("GET /debug");
  });

  it("is not proven when the function is never called", () => {
    const result = run({ "server.js": `${HEAD}function dbg(a) { a.get('/metrics', h); }\napp.get('/users', h);\n` }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /users"]);
  });

  it("follows a chain of calls and a module function called as require()(app)", () => {
    const result = run(
      {
        "server.js": `${HEAD}function setup(a) { require('./dev')(a); }\nif (process.env.X) setup(app);\n`,
        "dev.js": "function seed(req, res) {}\nmodule.exports = function (app) { app.post('/dev/seed', seed); };\n",
      },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual([]);
    expect(sites(result, "dev.js")).toContain("POST /dev/seed");
  });

  it("keeps a route verified when one call site is unconditional", () => {
    const result = run({ "server.js": `${HEAD}function reg(a) { a.get('/e1', h); }\nif (process.env.X) reg(app);\nreg(app);\n` }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /e1"]);
    expect(edgesOf(result, "ROUTES_TO")[0]?.resolution).toBe("verified");
  });

  it("keeps a route verified when the function is called unconditionally, also through a module function", () => {
    const result = run(
      {
        "server.js": `${HEAD}require('./routes')(app);\n(function (a) { a.get('/iife', h); })(app);\n`,
        "routes.js": "function h(req, res) {}\nmodule.exports = function (app) { app.get('/b1', h); };\n",
      },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual(["GET /b1", "GET /iife"]);
  });

  it("does not prove a mount made inside a function that is called conditionally", () => {
    const result = run(
      { "server.js": `${HEAD}const admin = express.Router();\nadmin.get('/stats', h);\nfunction mountAdmin(a) { a.use('/admin', admin); }\nif (process.env.X) mountAdmin(app);\n` },
      EXPRESS,
    );
    expect(endpoints(result)).not.toContain("GET /admin/stats");
  });

  it("does not follow a function passed as a value", () => {
    const result = run({ "server.js": `${HEAD}function reg(a) { a.get('/v1', h); }\n[reg].forEach((f) => f(app));\n` }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
  });

  it("ends on mutual recursion that nothing calls", () => {
    const result = run({ "server.js": `${HEAD}function a1(x) { x.get('/i1', h); b1(x); }\nfunction b1(x) { a1(x); }\n` }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
  });
});

describe("writes to the exported configuration object after its literal", () => {
  const NEXT = { name: "p", private: true, dependencies: { next: "^16.0.0" } };
  const route = "export async function GET() { return new Response('x'); }\n";
  const next = (config: string): TypeScriptAdapterResult => run({ "app/api/health/route.ts": route, "next.config.js": config }, NEXT);

  it("caps a basePath written after the literal", () => {
    expect(endpoints(next('const c = {};\nc.basePath = "/docs";\nmodule.exports = c;\n'))).toEqual([]);
  });

  it("caps a basePath written under a condition", () => {
    expect(endpoints(next('const c = {};\nif (process.env.B) { c.basePath = process.env.B; }\nmodule.exports = c;\n'))).toEqual([]);
  });

  it("caps Object.assign, a computed key, an alias and a reassignment", () => {
    expect(endpoints(next('const c = {};\nObject.assign(c, { basePath: "/x" });\nmodule.exports = c;\n'))).toEqual([]);
    expect(endpoints(next('const c = {};\nconst k = "basePath";\nc[k] = "/x";\nmodule.exports = c;\n'))).toEqual([]);
    expect(endpoints(next('const c = {};\nfunction apply(o) { o.basePath = "/x"; }\napply(c);\nmodule.exports = c;\n'))).toEqual([]);
    expect(endpoints(next('let c = {};\nc = { ...c, basePath: "/x" };\nmodule.exports = c;\n'))).toEqual([]);
  });

  it("caps module.exports.basePath written after the literal", () => {
    expect(endpoints(next('module.exports = {};\nmodule.exports.basePath = "/m";\n'))).toEqual([]);
  });

  it("keeps the path when only an unrelated key is written", () => {
    expect(endpoints(next("const c = {};\nc.images = { unoptimized: true };\nmodule.exports = c;\n"))).toEqual(["GET /api/health"]);
  });

  it("caps a Jest testMatch written after the literal and keeps an unrelated write", () => {
    const JEST = { name: "p", private: true, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };
    const files = {
      "src/a.spec.js": "describe('a', () => { it('x', () => {}); });\n",
      "test/b.test.js": "describe('b', () => { it('y', () => {}); });\n",
    };
    const written = run({ ...files, "jest.config.js": "const c = {};\nc.testMatch = ['<rootDir>/src/**/*.spec.js'];\nmodule.exports = c;\n" }, JEST);
    expect(tests(written)).toEqual([]);
    expect(written.warnings.some((warning) => warning.includes("jest.config.js"))).toBe(true);
    const unrelated = run({ ...files, "jest.config.js": "const c = {};\nc.verbose = true;\nmodule.exports = c;\n" }, JEST);
    expect(tests(unrelated)).toHaveLength(2);
  });

  it("caps a Vitest test.include written after the literal", () => {
    const VITEST = { name: "p", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^5.1.0" } };
    const result = run(
      {
        "vitest.config.js": "const c = { test: { include: ['src/**/*.test.js'] } };\nc.test.include = ['tests/**/*.test.js'];\nexport default c;\n",
        "src/a.test.js": "import { it } from 'vitest';\nit('a', () => {});\n",
        "tests/b.test.js": "import { it } from 'vitest';\nit('b', () => {});\n",
      },
      VITEST,
    );
    expect(tests(result)).toEqual([]);
  });
});

describe("Jest modulePathIgnorePatterns", () => {
  const JEST = { name: "p", private: true, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };
  it("declares no Test while the option is set", () => {
    const result = run(
      { "jest.config.js": "module.exports = { modulePathIgnorePatterns: ['<rootDir>/examples/'] };\n", "src/a.test.js": "test('a', () => {});\n", "examples/b.test.js": "test('b', () => {});\n" },
      JEST,
    );
    expect(tests(result)).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes("modulePathIgnorePatterns"))).toBe(true);
  });
});

describe("Vitest %p titles", () => {
  const VITEST = { name: "p", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^5.1.0" } };
  const source = (title: string): string =>
    ["import { describe, it, expect } from 'vitest';", "import { double } from './math.js';", "describe('double', () => {", `  it.each([[1, 2], [3, 6]])('${title}', (i, o) => { expect(double(i)).toBe(o); });`, "});", ""].join("\n");
  const math = "export function double(n) { return n * 2; }\n";

  it("declares no Test for a title with %p (Vitest keeps it literal)", () => {
    expect(tests(run({ "src/math.js": math, "src/math.test.js": source("double(%p) is %p") }, VITEST))).toEqual([]);
  });

  it("keeps %d titles, which Vitest formats", () => {
    expect(tests(run({ "src/math.js": math, "src/math.test.js": source("double(%d) is %d") }, VITEST))).toHaveLength(2);
  });

  it("keeps %p for Jest, which prints the value", () => {
    const JEST = { name: "p", private: true, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };
    const jestSource = source("double(%p) is %p").replace(/import [^\n]*\n/g, "").replace("import", "");
    const result = run({ "src/math.js": "function double(n) { return n * 2; }\nmodule.exports = { double };\n", "src/math.test.js": `const { double } = require('./math.js');\n${jestSource}` }, JEST);
    expect(tests(result).some((name) => name.includes("double(1) is 2"))).toBe(true);
  });
});

describe("Vitest setupFiles given as a bare file name", () => {
  const VITEST = { name: "p", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^5.1.0" } };
  const files = (specifier: string): Record<string, string> => ({
    "vitest.config.js": `export default { test: { setupFiles: ['${specifier}'] } };\n`,
    "vitest.setup.js": "import { vi } from 'vitest';\nvi.mock('./src/mailer.js');\n",
    "src/mailer.js": "export function send() { return 1; }\n",
    "src/send.test.js": "import { it } from 'vitest';\nimport { send } from './mailer.js';\nit('sends', () => { send(); });\n",
  });
  it("reads the file of the root as a setup file, so the edge is heuristic", () => {
    const bare = edgesOf(run(files("vitest.setup.js"), VITEST), "TESTS").map((edge) => edge.resolution);
    expect(bare).not.toContain("verified");
    const explicit = edgesOf(run(files("./vitest.setup.js"), VITEST), "TESTS").map((edge) => edge.resolution);
    expect(explicit).not.toContain("verified");
  });
});

describe("a route of the application before a mounted router's route", () => {
  const route = (order: "app-first" | "router-first"): TypeScriptAdapterResult => {
    const app = "app.get('/users/:id', h);\n";
    const mount = "const r = express.Router();\nr.get('/me', h);\napp.use('/users', r);\n";
    return run({ "server.js": HEAD + (order === "app-first" ? app + mount : mount + app) }, EXPRESS);
  };
  const resolutionOf = (result: TypeScriptAdapterResult, path: string): string | undefined =>
    edgesOf(result, "ROUTES_TO").find((edge) => edge.from.qualifiedName === `GET ${path}`)?.resolution;

  it("caps the router's literal path when the application's pattern may match it", () => {
    expect(resolutionOf(route("app-first"), "/users/me")).toBe("heuristic");
    expect(resolutionOf(route("router-first"), "/users/me")).toBe("heuristic");
    expect(resolutionOf(route("app-first"), "/users/:id")).toBe("verified");
  });

  it("keeps a verified route when the full paths do not match", () => {
    const result = run(
      { "server.js": `${HEAD}const a = express.Router();\nconst b = express.Router();\na.get('/:id', h);\nb.get('/me', h);\napp.use('/u', a);\napp.use('/v', b);\n` },
      EXPRESS,
    );
    expect(resolutionOf(result, "/v/me")).toBe("verified");
  });
});
