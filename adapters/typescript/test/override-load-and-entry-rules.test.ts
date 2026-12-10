import { describe, expect, it } from "vitest";

import { analyzeTypeScriptProgram, type TsAdapterSourceFile, type TypeScriptAdapterResult } from "../src/index.js";

/**
 * The nearest override answers a `this.m()` call, and only while an object is being built; a `recv.m()` call
 * to a method that a subclass declares again proves nothing; a `let`/`var` require binding that is written again names no
 * function; a registration, mount, call or build in a test file (or a module only tests load) is no proof; a file that tests
 * `require.main === module` is an entry; a const enum import and a re-export of an interface depend on the build tool; a
 * Jest `testMatch` glob keeps working after picomatch drops a leading `./`. Every case builds its input in memory.
 */

const ROOT = "/virtual/project";

function run(sources: Record<string, string>, packageJson?: Record<string, unknown>): TypeScriptAdapterResult {
  const files: TsAdapterSourceFile[] = Object.entries(sources).map(([relativePath, content]) => ({ relativePath, content }));
  return analyzeTypeScriptProgram({
    workspaceId: "w_r7",
    rootDir: ROOT,
    sources: files,
    packageFiles: [{ relativePath: "package.json", content: JSON.stringify(packageJson ?? { name: "p", private: true }) }],
  });
}

const endpoints = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName).sort();
const tests = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Test").map((node) => `${node.location?.relativePath ?? "?"}:${node.qualifiedName}`).sort();

const EXPRESS = { name: "p", private: true, dependencies: { express: "^4.19.0" } };
const JEST = { ...EXPRESS, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };

describe("goal 1: the nearest override answers", () => {
  const BASE = "import express from 'express';\nexport class BaseServer {\n  app = express();\n  constructor() { this.registerRoutes(); }\n  registerRoutes() { this.app.get('/health', (req, res) => res.end()); }\n}\n";
  const API = "import { BaseServer } from './base';\nexport class ApiServer extends BaseServer {\n  registerRoutes() { this.app.get('/items', (req, res) => res.end()); }\n}\n";
  const ADMIN = "import { ApiServer } from './api';\nexport class AdminServer extends ApiServer {\n  registerRoutes() { this.app.get('/admin', (req, res) => res.end()); }\n}\n";

  it("does not prove an intermediate override through a build of a subclass that declares the method again", () => {
    const result = run({ "base.ts": BASE, "api.ts": API, "admin.ts": ADMIN, "server.ts": "import { AdminServer } from './admin';\nexport default new AdminServer().app;\n" }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /admin"]);
  });

  it("proves the intermediate override when the subclass below it inherits the method", () => {
    const leaf = "import { ApiServer } from './api';\nexport class Leaf extends ApiServer {}\n";
    const result = run({ "base.ts": BASE, "api.ts": API, "leaf.ts": leaf, "server.ts": "import { Leaf } from './leaf';\nexport default new Leaf().app;\n" }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /items"]);
  });

  it("proves an intermediate class that the application builds directly", () => {
    const server = "import { ApiServer } from './api';\nimport { AdminServer } from './admin';\nexport default new ApiServer().app;\nif (process.env.ADMIN) new AdminServer();\n";
    const result = run({ "base.ts": BASE, "api.ts": API, "admin.ts": ADMIN, "server.ts": server }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /items"]);
  });

  it("proves a dispatch only in a constructor or an instance field initializer", () => {
    const base = BASE.replace("constructor() { this.registerRoutes(); }", "constructor() { this.init(); }\n  init() { this.registerRoutes(); }");
    const result = run({ "base.ts": base, "api.ts": API, "server.ts": "import { ApiServer } from './api';\nexport default new ApiServer().app;\n" }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
  });

  it("proves a dispatch in an instance field initializer", () => {
    const base = BASE.replace("constructor() { this.registerRoutes(); }", "ready = this.registerRoutes();").replace("registerRoutes() {", "registerRoutes(): boolean {").replace("res.end()); }", "res.end()); return true; }");
    const api = API.replace("registerRoutes() {", "registerRoutes(): boolean {").replace("res.end()); }", "res.end()); return true; }");
    const result = run({ "base.ts": base, "api.ts": api, "server.ts": "import { ApiServer } from './api';\nexport default new ApiServer().app;\n" }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /items"]);
  });

  it("proves nothing for a dispatch in a method that the application calls (start())", () => {
    const base = BASE.replace("constructor() { this.registerRoutes(); }", "start() { this.registerRoutes(); return this.app; }");
    const result = run({ "base.ts": base, "api.ts": API, "server.ts": "import { ApiServer } from './api';\nexport default new ApiServer().start();\n" }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
  });
});

describe("goal 5: a receiver call to a method a subclass declares again", () => {
  const HEALTH = "export class HealthModule {\n  register(app: any) { app.get('/health', (req: any, res: any) => res.end()); }\n  static boot(app: any) { app.get('/boot', (req: any, res: any) => res.end()); }\n}\n";
  const DETAILED = "import { HealthModule } from './health';\nexport class DetailedModule extends HealthModule {\n  register(app: any) { app.get('/details', (req: any, res: any) => res.end()); }\n  static boot(app: any) { app.get('/details-boot', (req: any, res: any) => res.end()); }\n}\n";
  const FACTORY = "import { HealthModule } from './health';\nimport { DetailedModule } from './detailed';\nexport function create(): HealthModule { return process.env.D ? new DetailedModule() : new HealthModule(); }\n";

  it("gives no proof for the base method when a factory may return the subclass", () => {
    const server = "import express from 'express';\nimport { create } from './factory';\nconst app = express();\ncreate().register(app);\nexport default app;\n";
    const result = run({ "health.ts": HEALTH, "detailed.ts": DETAILED, "factory.ts": FACTORY, "server.ts": server }, EXPRESS);
    expect(endpoints(result)).toEqual([]);
  });

  it("keeps the route when no subclass declares the method again", () => {
    const server = "import express from 'express';\nimport { HealthModule } from './health';\nconst app = express();\nnew HealthModule().register(app);\nexport default app;\n";
    const result = run({ "health.ts": HEALTH, "server.ts": server }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /health"]);
  });

  it("keeps a static method (bound by the class name)", () => {
    const server = "import express from 'express';\nimport { HealthModule } from './health';\nimport './detailed';\nconst app = express();\nHealthModule.boot(app);\nexport default app;\n";
    const result = run({ "health.ts": HEALTH, "detailed.ts": DETAILED, "server.ts": server }, EXPRESS);
    expect(endpoints(result)).toEqual(["GET /boot"]);
  });
});

describe("goal 2: a require binding that is written again", () => {
  const V1 = "module.exports = function v1(app) { app.get('/users', function a(req, res) { res.end(); }); };\n";
  const V2 = "module.exports = function v2(app) { app.get('/users', function b(req, res) { res.end(); }); };\n";
  const head = "const express = require('express');\nconst app = express();\n";

  it("does not prove the call of a let that a branch reassigns", () => {
    const server = `${head}let reg = require('./v2');\nif (process.env.V === '1') { reg = require('./v1'); }\nreg(app);\nmodule.exports = app;\n`;
    expect(endpoints(run({ "v1.js": V1, "v2.js": V2, "server.js": server }, EXPRESS))).toEqual([]);
  });

  it("does not prove the call of a var that a function reassigns", () => {
    const server = `${head}var reg = require('./v2');\nfunction pick() { if (process.env.V) reg = require('./v1'); }\npick();\nreg(app);\nmodule.exports = app;\n`;
    expect(endpoints(run({ "v1.js": V1, "v2.js": V2, "server.js": server }, EXPRESS))).toEqual([]);
  });

  it("does not prove the call of a destructured let that a destructuring assignment writes", () => {
    const server = `${head}let { register } = require('./v2');\nif (process.env.V) ({ register } = require('./v1'));\nregister(app);\nmodule.exports = app;\n`;
    const files = { "v1.js": V1.replace("module.exports =", "exports.register ="), "v2.js": V2.replace("module.exports =", "exports.register ="), "server.js": server };
    expect(endpoints(run(files, EXPRESS))).toEqual([]);
  });

  it("keeps a let that nothing reassigns, and a const", () => {
    const let1 = `${head}let reg = require('./v2');\nreg(app);\nmodule.exports = app;\n`;
    expect(endpoints(run({ "v2.js": V2, "server.js": let1 }, EXPRESS))).toEqual(["GET /users"]);
    expect(endpoints(run({ "v2.js": V2, "server.js": let1.replace("let ", "const ") }, EXPRESS))).toEqual(["GET /users"]);
  });

  it("keeps an exports.name registrar (a write that declares the property)", () => {
    const reg = "function h(req, res) { res.end(); }\nexports.debug = function (a) { a.get('/debug', h); };\n";
    const server = `${head}const m = require('./reg');\nm.debug(app);\nmodule.exports = app;\n`;
    expect(endpoints(run({ "reg.js": reg, "server.js": server }, EXPRESS))).toEqual(["GET /debug"]);
  });
});

describe("goals 3 and 4: test files are no proof", () => {
  const APP = "const express = require('express');\nconst app = express();\napp.use('/api/users', require('./routes/users'));\nmodule.exports = app;\n";
  const USERS = "const router = require('express').Router();\nrouter.get('/', function list(req, res) { res.end(); });\nmodule.exports = router;\n";

  it("does not verify the routes a test mounts on its own app", () => {
    const test = "const express = require('express');\nconst router = require('../routes/users');\nconst app = express();\napp.use('/v2', router);\ndescribe('x', () => { it('y', () => {}); });\n";
    expect(endpoints(run({ "app.js": APP, "routes/users.js": USERS, "test/users.test.js": test }, JEST))).toEqual(["GET /api/users"]);
  });

  it("does not verify a registrar that a test calls", () => {
    const admin = "module.exports = function (app) { app.get('/admin', function s(req, res) { res.end(); }); };\n";
    const test = "const app = require('../app');\nrequire('../routes/admin')(app);\ndescribe('x', () => { it('y', () => {}); });\n";
    expect(endpoints(run({ "app.js": APP, "server.js": "require('./app').listen(0);\n", "routes/users.js": USERS, "routes/admin.js": admin, "test/admin.test.js": test }, JEST))).toEqual(["GET /api/users"]);
  });

  it("does not verify the routes of a helper that only test files load", () => {
    const helper = "const express = require('express');\nconst router = require('../../routes/users');\nmodule.exports = () => { const app = express(); app.use('/h', router); return app; };\n";
    const test = "const make = require('./helpers/make-app');\ndescribe('x', () => { it('y', () => { make(); }); });\n";
    expect(endpoints(run({ "app.js": APP, "routes/users.js": USERS, "test/helpers/make-app.js": helper, "test/users.test.js": test }, JEST))).toEqual(["GET /api/users"]);
  });

  it("does not count a build in a test file as proof for an override", () => {
    const base = "import express from 'express';\nexport class Base {\n  app = express();\n  constructor() { this.r(); }\n  r() { this.app.get('/health', (req, res) => res.end()); }\n}\n";
    const api = "import { Base } from './base';\nexport class Api extends Base {\n  r() { this.app.get('/items', (req, res) => res.end()); }\n}\n";
    const test = "import { Api } from './api';\nnew Api();\ndescribe('x', () => { it('y', () => {}); });\n";
    expect(endpoints(run({ "base.ts": base, "api.ts": api, "api.test.ts": test }, JEST))).toEqual([]);
  });

  it("still proves a route that the application and a test both register", () => {
    const admin = "module.exports = function (app) { app.get('/admin', function s(req, res) { res.end(); }); };\n";
    const app = "const express = require('express');\nconst app = express();\nrequire('./routes/admin')(app);\nmodule.exports = app;\n";
    const test = "const app = require('../app');\nrequire('../routes/admin')(app);\ndescribe('x', () => { it('y', () => {}); });\n";
    expect(endpoints(run({ "app.js": app, "server.js": "require('./app').listen(0);\n", "routes/admin.js": admin, "test/admin.test.js": test }, JEST))).toEqual(["GET /admin"]);
  });

  it("keeps a route module that a test loads once the Jest configuration is not modelled (roots)", () => {
    const support = "const app = require('../app');\napp.post('/__reset', function r(req, res) { res.end(); });\n";
    const files = {
      "app.js": "const express = require('express');\nconst app = express();\nmodule.exports = app;\n",
      "routes/support.js": support,
      "jest.config.js": "module.exports = { roots: ['<rootDir>/test'] };\n",
      "test/a.test.js": "require('../routes/support');\ndescribe('x', () => { it('y', () => {}); });\n",
    };
    expect(endpoints(run(files, JEST))).toEqual([]);
  });

  it("does the same for a preset, a Vitest projects list and a __tests__ spec", () => {
    const support = "const app = require('../app');\napp.post('/__reset', function r(req, res) { res.end(); });\n";
    const app = "const express = require('express');\nconst app = express();\nmodule.exports = app;\n";
    const spec = "require('../routes/support');\ndescribe('x', () => { it('y', () => {}); });\n";
    expect(endpoints(run({ "app.js": app, "routes/support.js": support, "jest.config.js": "module.exports = { preset: 'ts-jest' };\n", "__tests__/a.spec.js": spec }, JEST))).toEqual([]);
    const vitest = { ...EXPRESS, devDependencies: { vitest: "^5.0.0" } };
    expect(endpoints(run({ "app.js": app, "routes/support.js": support, "vitest.config.js": "export default { test: { projects: ['a'] } };\n", "test/a.test.js": spec }, vitest))).toEqual([]);
  });
});

describe("goal 6: an entry that a test also requires", () => {
  const files = (guard: string): Record<string, string> => ({
    "app.js": "const express = require('express');\nconst app = express();\nmodule.exports = app;\n",
    "routes/index.js": "module.exports = function (app) { app.use('/users', require('./users')); };\n",
    "routes/users.js": "const router = require('express').Router();\nrouter.get('/', function l(req, res) { res.end(); });\nmodule.exports = router;\n",
    "server.js": `const app = require('./app');\nrequire('./routes')(app);\n${guard}module.exports = app;\n`,
    "test/api.test.js": "const app = require('../server');\ndescribe('x', () => { it('y', () => { expect(app).toBeDefined(); }); });\n",
  });

  it("keeps the routes of an entry that tests require.main === module", () => {
    expect(endpoints(run(files("if (require.main === module) { app.listen(0); }\n"), JEST))).toEqual(["GET /users"]);
  });

  it("accepts the reversed operands", () => {
    expect(endpoints(run(files("if (module === require.main) { app.listen(0); }\n"), JEST))).toEqual(["GET /users"]);
  });

  it("does not take an unguarded file as an entry", () => {
    expect(endpoints(run(files("app.listen(0);\n"), JEST))).toEqual([]);
  });

  it("does not read a guard in a comment", () => {
    expect(endpoints(run(files("// if (require.main === module) app.listen(0);\n"), JEST))).toEqual([]);
  });

  it("does not verify a test-only support module next to a guarded entry", () => {
    const set = files("if (require.main === module) { app.listen(0); }\n");
    delete set["test/api.test.js"];
    set["routes/support.js"] = "const app = require('../app');\napp.post('/__reset', function r(req, res) { res.end(); });\n";
    set["test/s.test.js"] = "require('../routes/support');\ndescribe('x', () => { it('y', () => {}); });\n";
    expect(endpoints(run(set, JEST))).toEqual(["GET /users"]);
  });
});

describe("goal 7: loads that depend on the build tool", () => {
  const server = (imports: string, body: string): Record<string, string> => ({
    "src/app.ts": "import express from 'express';\nexport const app = express();\n",
    "src/routes/debug.ts":
      "import { app } from '../app';\nexport const enum Role { Admin = 'a' }\nexport interface Info { path: string }\nexport function helper(): string { return 'h'; }\napp.get('/debug', (req: any, res: any) => res.end());\n",
    "src/server.ts": `${imports}import { app } from './app';\napp.get('/health', (req: any, res: any) => res.end());\n${body}export default app;\n`,
  });

  it("gives no proof for an import whose only used binding is a const enum", () => {
    expect(endpoints(run(server("import { Role } from './routes/debug';\n", "console.log(Role.Admin);\n"), EXPRESS))).toEqual(["GET /health"]);
  });

  it("keeps the load when a function of the module is used too", () => {
    expect(endpoints(run(server("import { Role, helper } from './routes/debug';\n", "console.log(Role.Admin, helper());\n"), EXPRESS))).toEqual(["GET /debug", "GET /health"]);
  });

  it("gives no proof for a re-export that names only an interface", () => {
    const set = { ...server("import './routes';\n", ""), "src/routes/index.ts": "export { Info } from './debug';\n" };
    expect(endpoints(run(set, EXPRESS))).toEqual(["GET /health"]);
  });

  it("keeps a re-export that names a function and `export *`", () => {
    const mixed = { ...server("import './routes';\n", ""), "src/routes/index.ts": "export { Info, helper } from './debug';\n" };
    expect(endpoints(run(mixed, EXPRESS))).toEqual(["GET /debug", "GET /health"]);
    const star = { ...server("import './routes';\n", ""), "src/routes/index.ts": "export * from './debug';\n" };
    expect(endpoints(run(star, EXPRESS))).toEqual(["GET /debug", "GET /health"]);
  });
});

describe("goal 8: a Jest testMatch glob that starts with ./", () => {
  const sources = { "src/a.test.js": "test('a', () => {});\n", "test/b.test.js": "test('b', () => {});\n", "src/skip.test.js": "test('skip', () => {});\n" };

  it("keeps `./**/*.test.js` (picomatch drops the ./)", () => {
    const result = run({ "jest.config.js": "module.exports = { testMatch: ['./**/*.test.js'] };\n", ...sources }, JEST);
    expect(tests(result)).toEqual(["src/a.test.js:a", "src/skip.test.js:skip", "test/b.test.js:b"]);
  });

  it("still drops a relative glob after the strip", () => {
    const result = run({ "jest.config.js": "module.exports = { testMatch: ['./src/**/*.test.js'] };\n", ...sources }, JEST);
    expect(tests(result)).toEqual([]);
  });

  it("works in package.json and jest.config.json", () => {
    const viaPackage = run({ ...sources }, { ...JEST, jest: { testMatch: ["./**/*.test.js"] } });
    expect(tests(viaPackage)).toHaveLength(3);
  });
});
