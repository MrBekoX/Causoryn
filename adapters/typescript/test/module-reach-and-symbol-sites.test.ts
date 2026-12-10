import { describe, expect, it } from "vitest";

import { analyzeTypeScriptProgram, type TsAdapterSourceFile, type TypeScriptAdapterResult } from "../src/index.js";

/**
 * Rules: a module-level registration needs a module that is loaded; a call site is a call that names the function
 * by symbol; `this.m()` reaches an override; a field initializer belongs to the constructor; Vitest keeps `$#` literal; a
 * write to a spread base is a write to the config; a relative Jest `testMatch` glob matches nothing; `moduleFileExtensions`.
 * Every case builds its input in memory.
 */

const ROOT = "/virtual/project";

function run(sources: Record<string, string>, packageJson?: Record<string, unknown>): TypeScriptAdapterResult {
  const files: TsAdapterSourceFile[] = Object.entries(sources).map(([relativePath, content]) => ({ relativePath, content }));
  return analyzeTypeScriptProgram({
    workspaceId: "w_reach6",
    rootDir: ROOT,
    sources: files,
    packageFiles: [{ relativePath: "package.json", content: JSON.stringify(packageJson ?? { name: "p", private: true }) }],
  });
}

const endpoints = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName).sort();
const tests = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Test").map((node) => `${node.location?.relativePath ?? "?"}:${node.qualifiedName}`).sort();
const sites = (result: TypeScriptAdapterResult, relativePath: string): string[] => {
  const file = result.nodes.find((node) => node.kind === "File" && node.qualifiedName === relativePath);
  const kept = (file?.attributes?.["unprovenRoutes"] ?? []) as Array<Record<string, unknown>>;
  return kept.map((site) => `${String(site["method"])} ${String(site["path"])}`);
};

const EXPRESS = { name: "p", private: true, dependencies: { express: "^4.19.0" } };
const APP = "const express = require('express');\nconst app = express();\nmodule.exports = app;\nfunction h(req, res) { res.json({}); }\n";
const ROUTE = (path: string): string => `const app = require('./app');\nfunction h(req, res) { res.json({}); }\napp.get('${path}', h);\n`;

describe("a module-level registration on an instance of another module", () => {
  it("is proven when the app module loads the module unconditionally", () => {
    const result = run({ "app.js": `${APP}require('./users');\n`, "users.js": ROUTE("/users") }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /users"]);
  });

  it("is not proven when the only load is under a condition", () => {
    const result = run({ "app.js": `${APP}if (process.env.DEBUG) require('./debug');\n`, "debug.js": ROUTE("/debug") }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
    expect(sites(result, "debug.js")).toContain("GET /debug");
  });

  it("follows a chain of loads through a module that is loaded under a condition", () => {
    const result = run(
      { "app.js": `${APP}if (process.env.X) require('./routes');\n`, "routes.js": "require('./debug');\n", "debug.js": ROUTE("/debug") },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual([]);
  });

  it("is not proven when the load is a dynamic import under a condition", () => {
    const result = run(
      { "app.mjs": "import express from 'express';\nexport const app = express();\nif (process.env.X) { await import('./debug.mjs'); }\n", "debug.mjs": "import { app } from './app.mjs';\napp.get('/debug', (req, res) => res.end());\n" },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual([]);
  });

  it("is proven by a static ESM side-effect import", () => {
    const result = run(
      { "app.mjs": "import express from 'express';\nexport const app = express();\nimport './users.mjs';\n", "users.mjs": "import { app } from './app.mjs';\napp.get('/users', (req, res) => res.end());\n" },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual(["GET /users"]);
  });

  it("is proven when one load is unconditional and another is conditional", () => {
    const result = run(
      { "app.js": `${APP}require('./users');\nif (process.env.X) require('./users');\n`, "users.js": ROUTE("/users") },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual(["GET /users"]);
  });

  it("does not count a load in a test file as proof", () => {
    const result = run(
      {
        "app.js": APP,
        "users.js": ROUTE("/users"),
        "app.test.js": "require('./users');\ndescribe('x', () => { it('y', () => {}); });\n",
      },
      { ...EXPRESS, devDependencies: { jest: "^30.0.0" } },
    );
    expect(endpoints(result)).toEqual([]);
  });

  it("treats a file that nothing loads as an entry (documented)", () => {
    const result = run({ "app.js": APP, "legacy.js": ROUTE("/v0/users") }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /v0/users"]);
  });

  it("does not take a file as an entry when the set loads modules by a computed specifier", () => {
    const result = run(
      { "app.js": `${APP}if (process.env.PLUGINS) { const name = 'debug'; require('./plugins/' + name); }\n`, "plugins/debug.js": ROUTE("/debug").replace("./app", "../app") },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual([]);
  });

  it("does not count an import that TypeScript erases (a value import used only as a type)", () => {
    const erased = run(
      {
        "app.ts": "import express from 'express';\nimport type { Routes } from './routes';\nimport { Marker } from './marker';\nexport const app = express();\nlet r: Routes | undefined; let m: Marker | undefined;\nvoid r; void m;\n",
        "routes.ts": "export type Routes = {};\n",
        "marker.ts": "import { app } from './app';\nexport type Marker = {};\napp.get('/marker', (req, res) => res.end());\n",
      },
      EXPRESS,
    );
    expect(endpoints(erased)).toEqual([]);
    const kept = run(
      {
        "app.ts": "import express from 'express';\nimport { Marker } from './marker';\nexport const app = express();\nconsole.log(Marker);\n",
        "marker.ts": "import { app } from './app';\nexport const Marker = 1;\napp.get('/marker', (req, res) => res.end());\n",
      },
      EXPRESS,
    );
    expect(endpoints(kept)).toEqual(["GET /marker"]);
  });
});

describe("call sites are found by symbol", () => {
  const REG = "function dbg(a) { a.get('/debug', h); }\nmodule.exports = dbg;\n";
  const SERVER = (use: string): string => `${APP.replace("module.exports = app;\n", "")}${use}\n`;

  it("does not count a call through a loop variable as a call site", () => {
    const result = run({ "server.js": SERVER("const dbg = require('./dbg');\nfor (const f of [dbg]) f(app);\napp.get('/users', h);"), "dbg.js": `function h(req, res) {}\n${REG}` }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /users"]);
  });

  it("does not count a call through a ternary or an optional call", () => {
    const result = run({ "server.js": SERVER("const dbg = require('./dbg');\nconst hook = process.env.X ? dbg : undefined;\nhook?.(app);\napp.get('/users', h);"), "dbg.js": `function h(req, res) {}\n${REG}` }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /users"]);
  });

  it("counts an alias, a require binding, a destructured require and an IIFE", () => {
    const direct = run({ "server.js": SERVER("const dbg = require('./dbg');\nconst alias = dbg;\nalias(app);"), "dbg.js": `function h(req, res) {}\n${REG}` }, EXPRESS);
    expect(endpoints(direct)).toEqual(["GET /debug"]);
    const destructured = run({ "server.js": SERVER("const { setup } = require('./dbg');\nsetup(app);"), "dbg.js": "function h(req, res) {}\nexports.setup = function (a) { a.get('/debug', h); };\n" }, EXPRESS);
    expect(endpoints(destructured)).toEqual(["GET /debug"]);
    const iife = run({ "server.js": SERVER("(function (a) { a.get('/iife', h); })(app);") }, EXPRESS);
    expect(endpoints(iife)).toEqual(["GET /iife"]);
  });

  it("counts a destructured dynamic import", () => {
    const result = run(
      { "server.mjs": "import express from 'express';\nconst app = express();\nconst { default: reg } = await import('./reg.mjs');\nreg(app);\n", "reg.mjs": "export default function reg(app) { app.get('/users', (req, res) => res.end()); }\n" },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual(["GET /users"]);
  });
});

describe("a this.m() call that a subclass overrides", () => {
  const BASE = [
    "import express from 'express';",
    "export class BaseServer {",
    "  app = express();",
    "  constructor() { this.registerRoutes(); }",
    "  registerRoutes() { this.app.get('/health', (req, res) => res.end()); }",
    "}",
    "",
  ].join("\n");
  const API = "import { BaseServer } from './base';\nexport class ApiServer extends BaseServer {\n  registerRoutes() { this.app.get('/items', (req, res) => res.end()); }\n}\nnew ApiServer();\n";

  it("gives no proof for the base method and proves the override", () => {
    const result = run({ "base.ts": BASE, "api.ts": API }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /items"]);
  });

  it("proves nothing for either method when the subclass is built only under a condition", () => {
    const server = "import { ApiServer } from './api';\nimport { BaseServer } from './base';\nexport default process.env.API ? new ApiServer().app : new BaseServer().app;\n";
    const result = run({ "base.ts": BASE, "api.ts": API.replace("new ApiServer();\n", ""), "server.ts": server }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
  });

  it("gives no proof for the base method when the subclass is never built", () => {
    const result = run({ "base.ts": BASE, "api.ts": API.replace("new ApiServer();\n", "") }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
  });

  it("keeps the base route when nothing overrides the method", () => {
    const result = run({ "base.ts": BASE }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /health"]);
  });
});

describe("an instance created in a field initializer", () => {
  it("belongs to the constructor of its class", () => {
    const result = run(
      { "server.ts": "import express from 'express';\nexport class Server {\n  app = express();\n  constructor() { this.app.get('/health', (req, res) => res.end()); }\n}\nnew Server();\n" },
      EXPRESS,
    );
    expect(endpoints(result)).toEqual(["GET /health"]);
  });

  it("does not belong to the constructor when a function in the initializer creates it", () => {
    const result = run(
      { "server.ts": "import express from 'express';\nexport class Server {\n  make = () => express();\n  constructor() { const a = this.make(); a.get('/health', (req, res) => res.end()); }\n}\nnew Server();\n" },
      EXPRESS,
    );
    expect(endpoints(result)).not.toContain("GET /health");
  });
});

describe("Vitest keeps $# literal", () => {
  const VITEST = { name: "p", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^5.1.0" } };
  const JEST = { name: "p", private: true, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };
  const body = (head: string): string => `${head}describe('add', () => {\n  it.each([{ a: 1, b: 1 }, { a: 2, b: 3 }])('case #$#: $a + $b', ({ a, b }) => { add(a, b); });\n});\n`;

  it("gives no Test for a title with $# under Vitest", () => {
    const result = run({ "src/math.js": "export function add(a, b) { return a + b; }\n", "src/math.test.js": body("import { describe, it } from 'vitest';\nimport { add } from './math.js';\n") }, VITEST);
    expect(tests(result)).toEqual([]);
  });

  it("keeps the row index for Jest", () => {
    const result = run({ "src/math.js": "function add(a, b) { return a + b; }\nmodule.exports = { add };\n", "src/math.test.js": body("const { add } = require('./math.js');\n") }, JEST);
    expect(tests(result).some((name) => name.includes("case #0: 1 + 1"))).toBe(true);
  });
});

describe("a write to the base of a spread", () => {
  const JEST = { name: "p", private: true, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };
  const files = (config: string): Record<string, string> => ({ "jest.config.js": config, "src/sum.spec.js": "test('adds', () => {});\n", "test/sum.test.js": "test('legacy adds', () => {});\n" });

  it("reads a spread base nobody writes to", () => {
    const result = run(files("const base = { testMatch: ['**/*.spec.js'] };\nmodule.exports = { ...base, verbose: true };\n"), JEST);
    expect(tests(result)).toEqual(["src/sum.spec.js:adds"]);
  });

  it("does not read a spread base whose key is written", () => {
    const result = run(files("const base = { testMatch: ['**/*.spec.js'] };\nbase.testMatch = ['**/*.test.js'];\nmodule.exports = { ...base };\n"), JEST);
    expect(tests(result)).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes("jest.config.js"))).toBe(true);
  });

  it("does not read a spread base that Object.assign changes", () => {
    const result = run(files("const base = { testMatch: ['**/*.spec.js'] };\nObject.assign(base, { testMatch: ['**/*.test.js'] });\nmodule.exports = { ...base };\n"), JEST);
    expect(tests(result)).toEqual([]);
  });
});

describe("Jest options", () => {
  const JEST = { name: "p", private: true, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };

  it("ignores a relative testMatch glob (Jest matches absolute paths)", () => {
    const result = run(
      { "jest.config.js": "module.exports = { testMatch: ['src/**/*.test.js', '**/test/**/*.test.js'] };\n", "src/a.test.js": "test('a', () => {});\n", "test/b.test.js": "test('b', () => {});\n" },
      JEST,
    );
    expect(tests(result)).toEqual(["test/b.test.js:b"]);
    expect(result.warnings.some((warning) => warning.includes("relative"))).toBe(true);
  });

  it("keeps a <rootDir> and an absolute-style glob", () => {
    const result = run({ "jest.config.js": "module.exports = { testMatch: ['<rootDir>/src/**/*.test.js'] };\n", "src/a.test.js": "test('a', () => {});\n", "test/b.test.js": "test('b', () => {});\n" }, JEST);
    expect(tests(result)).toEqual(["src/a.test.js:a"]);
  });

  it("declares no Test whose extension moduleFileExtensions omits", () => {
    const result = run(
      { "jest.config.js": "module.exports = { moduleFileExtensions: ['js', 'json'] };\n", "src/a.test.js": "test('a', () => {});\n", "src/b.test.cjs": "test('b', () => {});\n" },
      JEST,
    );
    expect(tests(result)).toEqual(["src/a.test.js:a"]);
    expect(result.warnings.some((warning) => warning.includes("moduleFileExtensions"))).toBe(true);
  });
});
