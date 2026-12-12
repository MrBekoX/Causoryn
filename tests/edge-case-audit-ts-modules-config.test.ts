/**
 * Spec-grounded edge-case audit tests for TypeScript / JavaScript:
 * module resolution, ESM/CJS interop, package.json imports/exports, tsconfig
 * paths/extends/${configDir}, import type, dynamic import(), and re-exports.
 *
 * Matrix cases covered: TS-04, TS-05 (+ extra spec edge cases TS-07..TS-09).
 */
import { describe, expect, it } from "vitest";
import { indexTsWorkspace } from "./fixtures/edge-case-audit/ts/harness.js";

describe("TS/JS Edge-Case Audit — Modules, tsconfig & package.json", { timeout: 30_000 }, () => {
  // Spec: TypeScript 5.5 `${configDir}` template variable
  //   https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-5.html
  // Spec: TypeScript 5.9 `--module node20`
  //   https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-9.html
  it("GAP: TS-04a — tsconfig ${configDir} in extended base config and module: node20 resolve workspace paths as verified", async () => {
    const ws = await indexTsWorkspace(
      {
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: {
            module: "node20",
            moduleResolution: "nodenext",
            paths: {
              "@/*": ["${configDir}/src/*"],
            },
          },
        }),
        "packages/app/tsconfig.json": JSON.stringify({
          extends: "../../tsconfig.base.json",
        }),
        "packages/app/package.json": JSON.stringify({
          name: "app",
          type: "module",
        }),
        "packages/app/src/util.ts": "export function util(): number { return 42; }\n",
        "packages/app/src/index.ts": [
          'import { util } from "@/util";',
          "export function start(): number { return util(); }",
          "",
        ].join("\n"),
      },
      "audit-ts-04a",
    );

    const imp = ws.findEdge("IMPORTS", "packages/app/src/index.ts", "packages/app/src/util.ts");
    expect(
      imp?.resolution,
      "Expected ${configDir}/src/* in extended tsconfig.base.json to resolve @/util to packages/app/src/util.ts (verified)",
    ).toBe("verified");
    expect(ws.findEdge("CALLS", "start", "util")?.resolution).toBe("verified");
  });

  // Spec: TypeScript Modules Reference — package.json `"imports"` (#subpath)
  //   https://www.typescriptlang.org/docs/handbook/modules/reference.html
  // Spec: Node.js Packages — Subpath imports
  //   https://nodejs.org/api/packages.html#subpath-imports
  it('GAP: TS-04b — package.json "imports" (#subpath) resolves workspace modules as verified under nodenext', async () => {
    const ws = await indexTsWorkspace(
      {
        "packages/app/tsconfig.json": JSON.stringify({
          compilerOptions: {
            module: "nodenext",
            moduleResolution: "nodenext",
          },
        }),
        "packages/app/package.json": JSON.stringify({
          name: "app",
          type: "module",
          imports: {
            "#db": "./src/db.js",
            "#internal/*": "./src/internal/*.js",
          },
        }),
        "packages/app/src/db.ts": "export function connect(): string { return 'ok'; }\n",
        "packages/app/src/internal/cache.ts": "export function warm(): boolean { return true; }\n",
        "packages/app/src/index.ts": [
          'import { connect } from "#db";',
          'import { warm } from "#internal/cache";',
          "export function boot(): string { warm(); return connect(); }",
          "",
        ].join("\n"),
      },
      "audit-ts-04b",
    );

    const dbImp = ws.findEdge("IMPORTS", "packages/app/src/index.ts", "packages/app/src/db.ts");
    expect(
      dbImp?.resolution,
      'Expected package.json "imports" "#db" to resolve to packages/app/src/db.ts (verified), not UnknownExternal',
    ).toBe("verified");
    const cacheImp = ws.findEdge(
      "IMPORTS",
      "packages/app/src/index.ts",
      "packages/app/src/internal/cache.ts",
    );
    expect(cacheImp?.resolution).toBe("verified");
    expect(ws.findEdge("CALLS", "boot", "connect")?.resolution).toBe("verified");
    expect(ws.findEdge("CALLS", "boot", "warm")?.resolution).toBe("verified");
  });

  // Spec: TypeScript `verbatimModuleSyntax` / Type-Only Imports
  //   https://www.typescriptlang.org/tsconfig#verbatimModuleSyntax
  it("GAP: TS-05a — erased `import type` marks compile-time dependency rather than indistinguishable runtime verified IMPORTS", async () => {
    const ws = await indexTsWorkspace(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            module: "nodenext",
            moduleResolution: "nodenext",
            verbatimModuleSyntax: true,
          },
        }),
        "package.json": JSON.stringify({ name: "app", type: "module" }),
        "src/types.ts": "export interface Order { readonly id: string; }\n",
        "src/service.ts": [
          'import type { Order } from "./types.js";',
          "export function formatOrder(order: Order): string { return order.id; }",
          "",
        ].join("\n"),
      },
      "audit-ts-05a",
    );

    const typeImport = ws.findEdge("IMPORTS", "src/service.ts", "src/types.ts");
    expect(typeImport).toBeDefined();
    // An erased type-only import creates zero runtime module load. Honest graph facts must
    // distinguish it via an explicit marker (e.g. ambiguity/evidence/typeOnly metadata) rather
    // than emitting an identical unmarked verified runtime IMPORTS edge.
    const evidenceText = ws.run.snapshot.evidence
      .filter((ev) => typeImport?.evidenceIds.includes(ev.id))
      .map((ev) => ev.rationale)
      .join(" ");
    const markedTypeOnly =
      typeImport?.resolution !== "verified" ||
      /type-only|typeOnly|erased/i.test(evidenceText) ||
      /type-only|typeOnly|erased/i.test(typeImport?.ambiguity?.reason ?? "");
    expect(
      markedTypeOnly,
      "Expected `import type` IMPORTS edge to be distinguished from runtime module loads (typeOnly/erased metadata or non-verified runtime edge)",
    ).toBe(true);
  });

  // Spec: ECMA-262 §13.3.10 Import Calls — dynamic `import()` executes only when its branch runs;
  //   Causoryn cross-language honesty invariant (cf. python-worker/imports.py:119-132).
  it('GAP: TS-05b — branch-conditional dynamic import("./lazy.js") must be heuristic, not unconditional verified IMPORTS', async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "app", type: "module" }),
        "src/lazy.ts": "export function make(): number { return 7; }\n",
        "src/loader.ts": [
          "export async function load(flag: boolean): Promise<number> {",
          '  if (flag) { const m = await import("./lazy.js"); return m.make(); }',
          "  return 0;",
          "}",
          "",
        ].join("\n"),
      },
      "audit-ts-05b",
    );

    const lazyImp = ws.findEdge("IMPORTS", "src/loader.ts", "src/lazy.ts");
    expect(lazyImp).toBeDefined();
    expect(
      lazyImp?.resolution,
      'Expected branch-guarded `if (flag) { await import("./lazy.js"); }` to emit heuristic IMPORTS with ambiguity, not unconditional verified',
    ).toBe("heuristic");
    expect(lazyImp?.ambiguity?.reason.length ?? 0).toBeGreaterThan(0);
  });

  // Spec: TypeScript Modules Reference — conditional `package.json` `"exports"`
  //   https://www.typescriptlang.org/docs/handbook/modules/reference.html
  // Spec: Node.js Conditional Exports ("import" vs "require")
  //   https://nodejs.org/api/packages.html#conditional-exports
  it('GAP: TS-08b — CommonJS require() of dual-format workspace package selects "require" export branch, not "import"', async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "dual-mono",
          private: true,
          workspaces: ["packages/*"],
        }),
        "packages/dual/package.json": JSON.stringify({
          name: "@acme/dual",
          version: "1.0.0",
          exports: {
            ".": {
              import: "./src/esm.ts",
              require: "./src/cjs.ts",
            },
          },
        }),
        "packages/dual/src/esm.ts": "export function mode(): string { return 'esm'; }\n",
        "packages/dual/src/cjs.ts": "export function mode(): string { return 'cjs'; }\n",
        "packages/consumer/package.json": JSON.stringify({
          name: "@acme/consumer",
          version: "1.0.0",
          type: "commonjs",
        }),
        "packages/consumer/src/index.cts": [
          'const dual = require("@acme/dual");',
          "export function run(): string { return dual.mode(); }",
          "",
        ].join("\n"),
      },
      "audit-ts-08b",
    );

    const cjsTarget = ws.findEdge(
      "IMPORTS",
      "packages/consumer/src/index.cts",
      "packages/dual/src/cjs.ts",
    );
    const esmTarget = ws.findEdge(
      "IMPORTS",
      "packages/consumer/src/index.cts",
      "packages/dual/src/esm.ts",
    );
    expect(
      esmTarget,
      'CommonJS require("@acme/dual") must NOT resolve to the "import" (ESM) export branch',
    ).toBeUndefined();
    expect(
      cjsTarget?.resolution,
      'CommonJS require("@acme/dual") must resolve to the "require" export branch packages/dual/src/cjs.ts',
    ).toBe("verified");
  });

  // Spec: TypeScript Modules Reference — ESM/CJS per-file format (.mts/.cts/type:"module")
  //   and re-export barrels (`export { a as b } from`, `export * from`)
  it("TS-07 — ESM/CJS interop, import.meta in type:module, and re-export barrels resolve as verified", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "interop", type: "module" }),
        "src/core.ts": "export function compute(x: number): number { return x * 2; }\n",
        "src/barrel.ts": 'export { compute as doubleValue } from "./core.js";\n',
        "src/star-barrel.ts": 'export * from "./barrel.js";\n',
        "src/esm-entry.mts": [
          'import { doubleValue } from "./star-barrel.js";',
          "export function runEsm(): string { return `${import.meta.url}:${String(doubleValue(3))}`; }",
          "",
        ].join("\n"),
        "src/cjs-helper.cjs": [
          "exports.addOne = function addOne(n) { return n + 1; };",
          "",
        ].join("\n"),
        "src/cjs-entry.cts": [
          'const helper = require("./cjs-helper.cjs");',
          "export function runCjs(n: number): number { return helper.addOne(n); }",
          "",
        ].join("\n"),
      },
      "audit-ts-07",
    );

    // No false TS1470 for import.meta in ESM
    expect(ws.diagnostics.filter((d) => d.code === "TS1470")).toEqual([]);
    expect(ws.findEdge("IMPORTS", "src/esm-entry.mts", "src/star-barrel.ts")?.resolution).toBe(
      "verified",
    );
    expect(ws.findEdge("IMPORTS", "src/star-barrel.ts", "src/barrel.ts")?.resolution).toBe(
      "verified",
    );
    expect(ws.findEdge("IMPORTS", "src/barrel.ts", "src/core.ts")?.resolution).toBe("verified");
    expect(ws.findEdge("CALLS", "runEsm", "compute")?.resolution).toBe("verified");
    expect(ws.findEdge("IMPORTS", "src/cjs-entry.cts", "src/cjs-helper.cjs")?.resolution).toBe(
      "verified",
    );
  });

  // Spec: TypeScript 5.0+ `tsconfig.json` array `extends`
  //   https://www.typescriptlang.org/tsconfig#extends
  it("TS-08a — tsconfig.json array extends merges path aliases in order (later overrides earlier)", async () => {
    const ws = await indexTsWorkspace(
      {
        "tsconfig.a.json": JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@alpha/*": ["src/alpha/*"],
              "@shared/*": ["src/from-a/*"],
            },
          },
        }),
        "tsconfig.b.json": JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@shared/*": ["src/from-b/*"],
            },
          },
        }),
        "tsconfig.json": JSON.stringify({
          extends: ["./tsconfig.a.json", "./tsconfig.b.json"],
        }),
        "src/from-a/mod.ts": "export function tag(): string { return 'a'; }\n",
        "src/from-b/mod.ts": "export function tag(): string { return 'b'; }\n",
        "src/index.ts": [
          'import { tag } from "@shared/mod";',
          "export function main(): string { return tag(); }",
          "",
        ].join("\n"),
      },
      "audit-ts-08a",
    );

    expect(ws.findEdge("IMPORTS", "src/index.ts", "src/from-b/mod.ts")?.resolution).toBe("verified");
    expect(ws.findEdge("IMPORTS", "src/index.ts", "src/from-a/mod.ts")).toBeUndefined();
    expect(ws.findEdge("CALLS", "main", "tag")?.resolution).toBe("verified");
  });

  // Spec: Documented non-goal (`dynamic-import-with-computed-specifier`)
  //   docs/en/language-analyzers.md:205, 213
  it("NON-GOAL: TS-09 — computed dynamic import(modPath) emits no fabricated workspace IMPORTS and reports unsupportedConstructs", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "dyn", type: "module" }),
        "src/plugin-a.ts": "export function run(): void {}\n",
        "src/loader.ts": [
          "export async function loadPlugin(name: string): Promise<unknown> {",
          "  return await import(`./plugin-${name}.js`);",
          "}",
          "",
        ].join("\n"),
      },
      "audit-ts-09",
    );

    expect(ws.unsupportedConstructs).toContain("dynamic-import-with-computed-specifier");
    expect(ws.findEdge("IMPORTS", "src/loader.ts", "src/plugin-a.ts")).toBeUndefined();
  });
});
