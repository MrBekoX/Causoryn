import { describe, expect, it } from "vitest";

import {
  analyzeTypeScriptProgram,
  type TsAdapterSourceFile,
  type TypeScriptAdapterResult,
} from "../src/index.js";

/**
 * Rules for run-time dispatch, conditional or pattern route registrations,
 * the Next.js base path, test configuration spreads, setup-file mocks,
 * Vitest `%%` titles and same-named object-literal members. Every case
 * builds its input in memory; nothing is read from or written to the disk.
 */

const ROOT = "/virtual/project";

function run(
  sources: Record<string, string>,
  packageJson?: Record<string, unknown>,
): TypeScriptAdapterResult {
  const files: TsAdapterSourceFile[] = Object.entries(sources).map(([relativePath, content]) => ({ relativePath, content }));
  return analyzeTypeScriptProgram({
    workspaceId: "w_rules",
    rootDir: ROOT,
    sources: files,
    packageFiles: [{ relativePath: "package.json", content: JSON.stringify(packageJson ?? { name: "p", private: true }) }],
  });
}

const endpoints = (result: TypeScriptAdapterResult): string[] =>
  result.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName).sort();

const edgesOf = (result: TypeScriptAdapterResult, kind: string) => result.edges.filter((edge) => edge.kind === kind);

const sites = (result: TypeScriptAdapterResult, relativePath: string): string[] => {
  const file = result.nodes.find((node) => node.kind === "File" && node.qualifiedName === relativePath);
  const kept = (file?.attributes?.["unprovenRoutes"] ?? []) as Array<Record<string, unknown>>;
  return kept.map((site) => `${String(site["method"])} ${String(site["path"])}`);
};

const EXPRESS_PACKAGE = { name: "p", private: true, dependencies: { express: "^4.19.0" } };

describe("this-call to a method a subclass overrides", () => {
  const source = [
    "export class Base {",
    "  run(): string { return this.step(); }",
    "  step(): string { return 'base'; }",
    "}",
    "export class Child extends Base {",
    "  step(): string { return 'child'; }",
    "}",
    "export class Plain {",
    "  run(): string { return this.step(); }",
    "  step(): string { return 'plain'; }",
    "}",
    "",
  ].join("\n");

  it("is heuristic with the overriding method among the candidates", () => {
    const result = run({ "src/a.ts": source });
    const call = edgesOf(result, "CALLS").find((edge) => edge.from.qualifiedName === "Base.run" && edge.to.qualifiedName === "Base.step");
    expect(call?.resolution).toBe("heuristic");
    expect(JSON.stringify(call)).toContain("Child.step");
  });

  it("stays verified when no subclass overrides the method", () => {
    const result = run({ "src/a.ts": source });
    const call = edgesOf(result, "CALLS").find((edge) => edge.from.qualifiedName === "Plain.run" && edge.to.qualifiedName === "Plain.step");
    expect(call?.resolution).toBe("verified");
  });
});

describe("app.all() and registration order", () => {
  const app = (body: string[]): Record<string, string> => ({
    "src/app.ts": ['import express from "express";', "const app = express();", "function h(): void {}", ...body, ""].join("\n"),
  });

  it("creates no Endpoint for an all() pattern path", () => {
    const result = run(app(["app.all('/api/:rest', h);"]), EXPRESS_PACKAGE);
    expect(endpoints(result)).toEqual([]);
  });

  it("keeps an all() Endpoint for a plain path that nothing else registers", () => {
    const result = run(app(["app.all('/ping', h);"]), EXPRESS_PACKAGE);
    expect(endpoints(result).length).toBeGreaterThan(0);
  });

  it("drops an all() Endpoint when another registration shares its path", () => {
    const result = run(app(["app.all('/ping', h);", "app.get('/ping', h);"]), EXPRESS_PACKAGE);
    expect(endpoints(result)).toEqual(["GET /ping"]);
  });

  it("marks a literal route registered after a matching param route as heuristic", () => {
    const result = run(app(["app.get('/users/:id', h);", "app.get('/users/me', h);"]), EXPRESS_PACKAGE);
    const routed = edgesOf(result, "ROUTES_TO");
    expect(routed.find((edge) => edge.from.qualifiedName === "GET /users/me")?.resolution).toBe("heuristic");
    expect(routed.find((edge) => edge.from.qualifiedName === "GET /users/:id")?.resolution).toBe("verified");
  });

  it("keeps the literal route verified when it is registered first", () => {
    const result = run(app(["app.get('/users/me', h);", "app.get('/users/:id', h);"]), EXPRESS_PACKAGE);
    const routed = edgesOf(result, "ROUTES_TO");
    expect(routed.find((edge) => edge.from.qualifiedName === "GET /users/me")?.resolution).toBe("verified");
  });
});

describe("routes registered under a condition", () => {
  it("creates no Endpoint and keeps a site on the File node", () => {
    const result = run(
      {
        "src/app.ts": [
          'import express from "express";',
          "const app = express();",
          "function h(): void {}",
          "if (process.env.DEBUG) {",
          "  app.get('/debug', h);",
          "}",
          "app.get('/health', h);",
          "",
        ].join("\n"),
      },
      EXPRESS_PACKAGE,
    );
    expect(endpoints(result)).toEqual(["GET /health"]);
    expect(sites(result, "src/app.ts")).toContain("GET /debug");
  });

  it("treats a route after an early return as conditional", () => {
    const result = run(
      {
        "src/app.ts": [
          'import express from "express";',
          "export function mount(app: ReturnType<typeof express>, off: boolean): void {",
          "  if (off) return;",
          "  app.get('/late', () => undefined);",
          "}",
          "",
        ].join("\n"),
      },
      EXPRESS_PACKAGE,
    );
    expect(endpoints(result)).not.toContain("GET /late");
  });
});

describe("Next.js base path", () => {
  const route = "export async function GET() { return new Response('x'); }\n";
  const NEXT = { name: "p", private: true, dependencies: { next: "^16.0.0" } };

  it("prefixes App Router Endpoints with a literal base path", () => {
    const result = run({ "app/api/health/route.ts": route, "next.config.js": 'module.exports = { basePath: "/docs" };\n' }, NEXT);
    expect(endpoints(result)).toEqual(["GET /docs/api/health"]);
  });

  it("creates no Endpoint when the base path cannot be read", () => {
    const result = run({ "app/api/health/route.ts": route, "next.config.js": "module.exports = { basePath: process.env.BASE };\n" }, NEXT);
    expect(endpoints(result)).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes("base path"))).toBe(true);
  });

  it("keeps the plain path when the config has no base path", () => {
    const result = run({ "app/api/health/route.ts": route, "next.config.js": "module.exports = {};\n" }, NEXT);
    expect(endpoints(result)).toEqual(["GET /api/health"]);
  });
});

describe("test configuration and setup files", () => {
  const JEST = { name: "p", private: true, scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } };
  const VITEST = { name: "p", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^5.1.0" } };
  const lib = "function work() { return 1; }\nmodule.exports = { work };\n";
  const spec = "const { work } = require('./lib');\ndescribe('work', () => { it('runs', () => { expect(work()).toBe(1); }); });\n";

  it("keeps a Test node from a readable Jest config", () => {
    const result = run({ "jest.config.js": "module.exports = { testMatch: ['**/*.spec.js'] };\n", "src/lib.js": lib, "src/lib.spec.js": spec }, JEST);
    expect(result.nodes.filter((node) => node.kind === "Test")).toHaveLength(1);
  });

  it("creates no Test node when the Jest config spreads an unreadable object", () => {
    const result = run(
      { "jest.config.js": "const base = require('./base');\nmodule.exports = { ...base };\n", "base.js": "module.exports = {};\n", "src/lib.js": lib, "src/lib.spec.js": spec },
      JEST,
    );
    expect(result.nodes.filter((node) => node.kind === "Test")).toHaveLength(0);
  });

  it("reads a spread of an object literal declared in the same file", () => {
    const result = run(
      { "jest.config.js": "const base = { testMatch: ['**/*.spec.js'] };\nmodule.exports = { ...base };\n", "src/lib.js": lib, "src/lib.spec.js": spec },
      JEST,
    );
    expect(result.nodes.filter((node) => node.kind === "Test")).toHaveLength(1);
  });

  it("makes the edge heuristic when a setup file mocks the target", () => {
    const withSetup = run(
      {
        "jest.config.js": "module.exports = { setupFilesAfterEnv: ['<rootDir>/setup.js'] };\n",
        "setup.js": "jest.mock('./src/lib');\n",
        "src/lib.js": lib,
        "src/lib.test.js": spec.replace("./lib", "./lib"),
      },
      JEST,
    );
    const without = run({ "src/lib.js": lib, "src/lib.test.js": spec }, JEST);
    const resolutions = (result: TypeScriptAdapterResult): string[] => edgesOf(result, "TESTS").map((edge) => edge.resolution);
    expect(resolutions(without)).toContain("verified");
    expect(resolutions(withSetup)).not.toContain("verified");
  });

  it("creates no Vitest Test node for a each-title with a doubled percent sign", () => {
    const source = [
      "import { describe, it, expect } from 'vitest';",
      "import { discount } from './price.js';",
      "describe('discount', () => {",
      "  it.each([[10, 90]])('applies %i%% off and gives %i', (p, e) => { expect(discount(100, p)).toBe(e); });",
      "});",
      "",
    ].join("\n");
    const result = run({ "src/price.js": "export function discount(a, b) { return a - b; }\n", "src/price.test.js": source }, VITEST);
    expect(result.nodes.filter((node) => node.kind === "Test" && node.qualifiedName.includes("%%"))).toHaveLength(0);
    expect(result.nodes.filter((node) => node.kind === "Test" && node.qualifiedName.includes("applies"))).toHaveLength(0);
  });
});

describe("same-named members of different object literals", () => {
  const source = [
    "export const users = { init(): number { return 1; } };",
    "export const orders = { init(): number { return 2; } };",
    "export function boot(): number { return users.init() + orders.init(); }",
    "export const solo = { start(): number { return 1; } };",
    "export function go(): number { return solo.start(); }",
    "",
  ].join("\n");

  it("emits no verified CALLS edge to a merged member", () => {
    const result = run({ "src/a.ts": source });
    const toInit = edgesOf(result, "CALLS").filter((edge) => edge.to.qualifiedName.endsWith("init"));
    expect(toInit.filter((edge) => edge.resolution === "verified")).toHaveLength(0);
  });

  it("keeps a verified edge to a uniquely named member", () => {
    const result = run({ "src/a.ts": source });
    const toStart = edgesOf(result, "CALLS").filter((edge) => edge.to.qualifiedName.endsWith("start"));
    expect(toStart.some((edge) => edge.resolution === "verified")).toBe(true);
  });
});
