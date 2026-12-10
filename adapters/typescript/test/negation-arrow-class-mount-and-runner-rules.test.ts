import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { analyzeTypeScriptProgram, type TsAdapterSourceFile, type TypeScriptAdapterResult } from "../src/index.js";

/**
 * Rules for: Jest `testMatch` negations after picomatch drops `./`, arrows that only run later, per-class routers of a base
 * class, Mocha YAML configs, test directories for route gating (`mocks/`), guarded entries loaded through helpers, a `var` declared
 * again, an implementer typed as its base class, and a base instance field that a subclass method does not replace.
 */

const ROOT = "/virtual/project";

function run(sources: Record<string, string>, packageJson?: Record<string, unknown>, rootDir = ROOT, inMemoryManifest = true): TypeScriptAdapterResult {
  // Handlers are written as `(req, res) => res.end()`; a ROUTES_TO edge needs a declared function, so each file declares one.
  const files: TsAdapterSourceFile[] = Object.entries(sources).map(([relativePath, content]) => ({
    relativePath,
    content: content.includes("(req, res) => res.end()") ? `${content.split("(req, res) => res.end()").join("handle")}\nfunction handle(_req${relativePath.endsWith(".ts") ? ": unknown" : ""}, res${relativePath.endsWith(".ts") ? ": { end(): void }" : ""}) { res.end(); }\n` : content,
  }));
  return analyzeTypeScriptProgram({
    workspaceId: "w_r8",
    rootDir,
    sources: files,
    ...(inMemoryManifest ? { packageFiles: [{ relativePath: "package.json", content: JSON.stringify(packageJson ?? { name: "p", private: true }) }] } : {}),
  });
}

const endpoints = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName).sort();
const verifiedEndpoints = (result: TypeScriptAdapterResult): string[] =>
  result.edges.filter((edge) => edge.kind === "ROUTES_TO" && edge.resolution === "verified").map((edge) => edge.from.qualifiedName).sort();
const tests = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Test").map((node) => `${node.location?.relativePath ?? "?"}:${node.qualifiedName}`).sort();

const EXPRESS = { name: "p", private: true, dependencies: { express: "^4.19.0" } };
const JEST = { ...EXPRESS, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };
const MOCHA = { ...EXPRESS, scripts: { test: "mocha" }, devDependencies: { mocha: "^11.0.0" } };

describe("goal 1: Jest testMatch negations", () => {
  const files = (config: string): Record<string, string> => ({
    "jest.config.js": config,
    "src/sum.test.js": "test('adds', () => {});\n",
    "src/legacy/old.test.js": "test('legacy', () => {});\n",
  });
  it("keeps `!./` negations, so the excluded directory is not declared", () => {
    expect(tests(run(files("module.exports = { testMatch: ['./**/*.test.js', '!./**/legacy/**'] };\n"), JEST))).toEqual(["src/sum.test.js:adds"]);
  });
  it("drops every leading ./, also `././` and `!././`", () => {
    expect(tests(run(files("module.exports = { testMatch: ['././**/*.test.js', '!././**/legacy/**'] };\n"), JEST))).toEqual(["src/sum.test.js:adds"]);
  });
  it("does not read an extglob negation as a plain glob", () => {
    expect(tests(run(files("module.exports = { testMatch: ['**/*.test.js', '!(**/legacy/**)'] };\n"), JEST))).toEqual([]);
  });
  it("ignores a plain relative negation as Jest does", () => {
    expect(tests(run(files("module.exports = { testMatch: ['**/*.test.js', '!src/legacy/**'] };\n"), JEST))).toEqual(["src/legacy/old.test.js:legacy", "src/sum.test.js:adds"]);
  });
});

describe("goal 2: an arrow that is not invoked in place proves nothing while building", () => {
  const api = "import { BaseServer } from './base';\nexport class ApiServer extends BaseServer {\n  registerRoutes() { this.app.get('/items', (req, res) => res.end()); }\n}\n";
  const server = "import { ApiServer } from './api';\nexport default new ApiServer().app;\n";
  const base = (body: string): string => `import express from 'express';\nexport class BaseServer {\n  app = express();\n${body}\n  registerRoutes() {}\n}\n`;
  it("does not prove through an arrow field", () => {
    expect(verifiedEndpoints(run({ "base.ts": base("  start = () => { this.registerRoutes(); };"), "api.ts": api, "server.ts": server }, EXPRESS))).toEqual([]);
  });
  it("does not prove through an arrow assigned in the constructor", () => {
    expect(verifiedEndpoints(run({ "base.ts": base("  start: () => void;\n  constructor() { this.start = () => { this.registerRoutes(); }; }"), "api.ts": api, "server.ts": server }, EXPRESS))).toEqual([]);
  });
  it("proves through an arrow invoked in place", () => {
    expect(verifiedEndpoints(run({ "base.ts": base("  constructor() { (() => { this.registerRoutes(); })(); }"), "api.ts": api, "server.ts": server }, EXPRESS))).toEqual(["GET /items"]);
  });
});

describe("goal 3: routers created by a base class for several controllers", () => {
  const base = "import { Router } from 'express';\nexport abstract class Controller {\n  router = Router();\n  constructor() { this.routes(); }\n  abstract routes(): void;\n}\n";
  const users = "import { Controller } from './base';\nexport class Users extends Controller {\n  routes() { this.router.get('/', (req, res) => res.end()); }\n}\n";
  const health = "import { Controller } from './base';\nexport class Health extends Controller {\n  routes() { this.router.get('/health', (req, res) => res.end()); }\n}\n";
  const app = (mounts: string): string => `import express from 'express';\nimport { Users } from './users';\nimport { Health } from './health';\nconst app = express();\n${mounts}\nexport default app;\n`;
  it("composes each controller with its own mount", () => {
    const result = run({ "base.ts": base, "users.ts": users, "health.ts": health, "app.ts": app("app.use('/users', new Users().router);\napp.use('/', new Health().router);") }, EXPRESS);
    expect(verifiedEndpoints(result)).toEqual(["GET /health", "GET /users"]);
    expect(endpoints(result)).toEqual(["GET /health", "GET /users"]);
  });
  it("gives no Endpoint when the class of a mounted router is not readable", () => {
    const result = run({ "base.ts": base, "users.ts": users, "health.ts": health, "app.ts": app("const pick: Controller = process.env.H ? new Health() : new Users();\napp.use('/users', pick.router);\napp.use('/', new Health().router);").replace("import express", "import type { Controller } from './base';\nimport express") }, EXPRESS);
    expect(verifiedEndpoints(result)).toEqual([]);
  });
});

describe("goal 4: Mocha YAML configuration and route gating", () => {
  it("does not declare Tests from an unread .mocharc.yml", () => {
    const dir = mkdtempSync(join(tmpdir(), "r8-mocha-"));
    writeFileSync(join(dir, ".mocharc.yml"), "spec: test/unit/**/*.spec.js\n");
    const result = run({ "test/integration.js": "describe('i', () => { it('x', () => {}); });\n", "test/unit/a.spec.js": "describe('u', () => { it('y', () => {}); });\n" }, MOCHA, dir, false);
    expect(tests(result)).toEqual([]);
    expect(result.warnings.some((warning) => /not modeled/.test(warning))).toBe(true);
  });
  it("treats a file in a test directory as a test for route gating when the runner config is not read", () => {
    const sources = {
      "app.js": "const express = require('express');\nconst app = express();\nmodule.exports = app;\n",
      "routes.js": "const app = require('./app');\napp.get('/users', (req, res) => res.end());\n",
      "test/api.js": "const app = require('../app');\nrequire('../routes');\ndescribe('api', () => { it('x', () => {}); });\n",
    };
    expect(verifiedEndpoints(run(sources, MOCHA))).toEqual([]);
  });
});

describe("goals 5 to 9", () => {
  it("goal 5: a class that implements the base class and declares the method keeps the base route unproven", () => {
    const sources = {
      "health.ts": "import type { Application } from 'express';\nexport class HealthModule {\n  register(app: Application): void { app.get('/health', (req, res) => res.end()); }\n}\n",
      "detailed.ts": "import type { Application } from 'express';\nimport type { HealthModule } from './health';\nexport class Detailed implements HealthModule {\n  register(app: Application): void { app.get('/health/details', (req, res) => res.end()); }\n}\n",
      "server.ts": "import express from 'express';\nimport { HealthModule } from './health';\nimport { Detailed } from './detailed';\nfunction make(): HealthModule { return process.env.D ? new Detailed() : new HealthModule(); }\nconst app = express();\nmake().register(app);\nexport default app;\n",
    };
    expect(verifiedEndpoints(run(sources, EXPRESS))).toEqual([]);
  });
  it("goal 6: a root mocks/ folder that only tests load is a test helper", () => {
    const sources = {
      "mocks/payments.js": "const express = require('express');\nconst mock = express();\nmock.post('/v1/charges', (req, res) => res.end());\nmodule.exports = mock;\n",
      "test/checkout.test.js": "const mock = require('../mocks/payments');\ntest('answers', () => { expect(mock).toBeDefined(); });\n",
    };
    expect(verifiedEndpoints(run(sources, JEST))).toEqual([]);
  });
  it("goal 7: a require.main guarded entry loaded by tests through a helper keeps its routes", () => {
    const sources = {
      "app.js": "const express = require('express');\nmodule.exports = express();\n",
      "server.js": "const app = require('./app');\nrequire('./routes');\nif (require.main === module) app.listen(3000);\nmodule.exports = app;\n",
      "routes.js": "const app = require('./app');\napp.get('/users', (req, res) => res.end());\n",
      "test/helpers/app.js": "module.exports = require('../../server');\n",
      "test/users.test.js": "const app = require('./helpers/app');\ntest('x', () => { expect(app).toBeDefined(); });\n",
    };
    expect(verifiedEndpoints(run(sources, JEST))).toEqual(["GET /users"]);
  });
  it("goal 8: a var declared again in the same scope names no single function", () => {
    const sources = {
      "v1.js": "module.exports = function (app) { app.get('/users', (req, res) => res.end()); };\n",
      "v2.js": "module.exports = function (app) { app.get('/users', (req, res) => res.end()); };\n",
      "server.js": "const express = require('express');\nconst app = express();\nvar register = require('./v2');\nif (process.env.V) { var register = require('./v1'); }\nregister(app);\nmodule.exports = app;\n",
    };
    expect(verifiedEndpoints(run(sources, EXPRESS))).toEqual([]);
  });
  it("goal 9: a base instance field is not replaced by a subclass method", () => {
    const sources = {
      "base.js": "const express = require('express');\nclass Base {\n  registerRoutes = () => { this.app.get('/health', (req, res) => res.end()); };\n  constructor() { this.app = express(); this.registerRoutes(); }\n}\nmodule.exports = Base;\n",
      "api.js": "const Base = require('./base');\nclass Api extends Base {\n  registerRoutes() { this.app.get('/items', (req, res) => res.end()); }\n}\nmodule.exports = Api;\n",
      "server.js": "const Api = require('./api');\nmodule.exports = new Api().app;\n",
    };
    expect(verifiedEndpoints(run(sources, EXPRESS))).toEqual(["GET /health"]);
  });
});
