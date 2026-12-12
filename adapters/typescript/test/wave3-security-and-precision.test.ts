import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { sanitizeWorkspacePaths } from "../src/analyzer-primitives.js";
import { globToRegExp } from "../src/glob-match.js";
import { analyzeTypeScriptProgramWithFrameworks } from "../src/index.js";
import { createProjectJsonReader } from "../src/test-collection.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 3 TS/JS security, isolation, and precision regression tests", () => {
  describe("A-01: globToRegExp ReDoS hardening", () => {
    it("rejects nested repeating extglobs, overlapping/branching blowups, consecutive **/**, and polynomial repeaters", () => {
      const dangerous = [
        "*(*)b",
        "+(+(a))b",
        "*(*(a))b",
        "*(a*)b",
        "*(a|aa)b",
        "+(ab|a)c",
        "*(|a)b",
        "**/**/a.test.ts",
        "a*a*a*a*a*a*a*a*a*b",
        // Round-1 verifier bypass cases:
        `${"{a,a}".repeat(22)}b`,
        `${"{a,b}".repeat(6)}c`,
        `${"?(a|a)".repeat(14)}b`,
        `${"?(a|b)".repeat(4)}c`,
        `${"*(a)".repeat(8)}b`,
        `${"a*".repeat(8)}b`,
        "a*a*a*b",
        `${"a*/".repeat(5)}b`,
        "**/a/**/b/**/*.test.ts",
      ];
      for (const glob of dangerous) {
        expect(globToRegExp(glob), `Expected dangerous glob "${glob}" to be rejected`).toBeUndefined();
      }
    });

    it("preserves standard Jest, Vitest, and Node test runner globs", () => {
      const jestDefault = globToRegExp("**/?(*.)+(spec|test).?([mc])[jt]s?(x)");
      expect(jestDefault).toBeDefined();
      expect(jestDefault?.test("src/math.test.ts")).toBe(true);
      expect(jestDefault?.test("spec.mjs")).toBe(true);
      expect(jestDefault?.test("src/math.ts")).toBe(false);

      const vitestDefault = globToRegExp("**/*.{test,spec}.?(c|m)[jt]s?(x)");
      expect(vitestDefault).toBeDefined();
      expect(vitestDefault?.test("packages/a/foo.spec.mts")).toBe(true);

      const nodeDefault = globToRegExp("**/*_test.?(c|m)[jt]s");
      expect(nodeDefault).toBeDefined();
      expect(nodeDefault?.test("lib/util_test.cjs")).toBe(true);
    });
  });

  describe("A-06(2): createProjectJsonReader history isolation", () => {
    it("never falls through to disk runner configs when in-memory packageFiles are provided", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "causoryn-ts-a06-"));
      tempDirs.push(dir);
      writeFileSync(path.join(dir, "jest.config.json"), JSON.stringify({ testMatch: ["**/leaked.ts"] }));
      writeFileSync(path.join(dir, ".mocharc.json"), JSON.stringify({ spec: "leaked/*.js" }));
      writeFileSync(path.join(dir, ".mocharc.yml"), "spec: leaked/*.js\n");

      const isolated = createProjectJsonReader(
        [{ relativePath: "package.json", content: JSON.stringify({ name: "hist" }) }],
        dir,
      );
      expect(isolated("package.json")).toContain("hist");
      expect(isolated("jest.config.json")).toBeUndefined();
      expect(isolated(".mocharc.json")).toBeUndefined();
      expect(isolated(".mocharc.yml")).toBeUndefined();

      const live = createProjectJsonReader(undefined, dir);
      expect(live("jest.config.json")).toContain("leaked");
      expect(live(".mocharc.json")).toContain("leaked");
    });
  });

  describe("R-03: workspace root path sanitization in diagnostics", () => {
    it("strips POSIX, Windows backslash, escaped backslash, and case-variant root prefixes", () => {
      const msg =
        'Type \'typeof import("D:/SampleMonorepo/src/frontend/node_modules/@uiw/editor/index")\' ' +
        "at D:\\SampleMonorepo\\src\\app.ts and d:/samplemonorepo/src/other.ts (root: D:/SampleMonorepo)";
      const clean = sanitizeWorkspacePaths(msg, "D:/SampleMonorepo");
      expect(clean).not.toMatch(/SampleMonorepo/i);
      expect(clean).toContain('typeof import("src/frontend/node_modules/@uiw/editor/index")');
      expect(clean).toContain("src\\app.ts");
      expect(clean).toContain("src/other.ts");
      expect(clean).toContain("(root: <workspace>)");
    });

    it("sanitizes real TS semantic diagnostics referencing workspace paths", () => {
      const rootDir = "D:/SensitiveUserRoot/SecretProject";
      const { result } = analyzeTypeScriptProgramWithFrameworks({
        workspaceId: "w_r03",
        rootDir,
        packageFiles: [{ relativePath: "package.json", content: JSON.stringify({ name: "p", type: "module" }) }],
        sources: [
          { relativePath: "src/a.ts", content: "export const marker = 42;\nexport interface Alpha { readonly id: number; }\n" },
          {
            relativePath: "src/b.ts",
            content: [
              'export const wrong: typeof import("./a.js") = { notMarker: true };',
              "",
            ].join("\n"),
          },
        ],
      });
      expect(result.diagnostics.length).toBeGreaterThan(0);
      for (const diag of result.diagnostics) {
        expect(diag.message).not.toMatch(/SensitiveUserRoot|SecretProject/i);
      }
      for (const warn of result.warnings) {
        expect(warn).not.toMatch(/SensitiveUserRoot|SecretProject/i);
      }
    });
  });

  describe("R-19: Node builtin subpaths and Axios HTTP client precision", () => {
    it("classifies node:fs/promises, fs/promises, node:assert/strict, and node:test as builtins (not unresolved)", () => {
      const { result } = analyzeTypeScriptProgramWithFrameworks({
        workspaceId: "w_r19_builtins",
        rootDir: "/virtual/r19",
        packageFiles: [{ relativePath: "package.json", content: JSON.stringify({ name: "p", type: "module" }) }],
        sources: [
          {
            relativePath: "src/io.ts",
            content: [
              'import { readFile } from "node:fs/promises";',
              'import { stat } from "fs/promises";',
              'import assert from "node:assert/strict";',
              'import { setTimeout } from "timers/promises";',
              "export async function run(): Promise<void> { void readFile; void stat; void assert; void setTimeout; }",
              "",
            ].join("\n"),
          },
        ],
      });
      const unresolvedImports = result.edges.filter(
        (edge) => edge.kind === "IMPORTS" && edge.resolution === "unresolved",
      );
      expect(unresolvedImports).toEqual([]);
      expect(result.warnings.some((w) => w.includes("IMPORTS unresolved"))).toBe(false);
      for (const builtin of ["node:fs/promises", "fs/promises", "node:assert/strict", "timers/promises"]) {
        const edge = result.edges.find(
          (e) => e.kind === "IMPORTS" && e.to.qualifiedName === builtin,
        );
        expect(edge?.resolution, `Expected builtin ${builtin} to be heuristic`).toBe("heuristic");
      }
    });

    it("does not emit route-registration warnings for Axios HTTP client calls or non-callable body arguments", () => {
      const { result } = analyzeTypeScriptProgramWithFrameworks({
        workspaceId: "w_r19_axios",
        rootDir: "/virtual/r19-axios",
        packageFiles: [
          {
            relativePath: "package.json",
            content: JSON.stringify({ name: "web", type: "module", dependencies: { axios: "^1.7.0" } }),
          },
        ],
        sources: [
          {
            relativePath: "src/lib/api.ts",
            content: [
              'import axios from "axios";',
              'const apiClient = axios.create({ baseURL: "/api" });',
              "interface CreateTagDto { name: string; }",
              "export function fetchPosts(page: number) {",
              '  return apiClient.get("/posts", { params: { page } });',
              "}",
              "export function createTag(payload: CreateTagDto) {",
              '  return apiClient.post("/tags", payload);',
              "}",
              "export function deletePost(id: string) {",
              '  return apiClient.delete("/posts/1", { headers: { "x-id": id } });',
              "}",
              "export function customClient(http: { post(url: string, data: CreateTagDto): void }, dto: CreateTagDto) {",
              '  http.post("/items", dto);',
              "}",
              "",
            ].join("\n"),
          },
        ],
      });
      expect(result.nodes.filter((n) => n.kind === "Endpoint")).toEqual([]);
      expect(result.warnings.filter((w) => w.includes("Route registration not modeled"))).toEqual([]);
    });
  });

  describe("R-09: Monorepo Next.js App Router discovery under nested subpackages", () => {
    it("discovers routes and pages under src/frontend/blogapp-web/src/app with subpackage next.config basePath", () => {
      const { result, framework } = analyzeTypeScriptProgramWithFrameworks({
        workspaceId: "w_r09",
        rootDir: "/virtual/blog",
        packageFiles: [
          { relativePath: "package.json", content: JSON.stringify({ name: "blog-mono", private: true }) },
          {
            relativePath: "src/frontend/blogapp-web/package.json",
            content: JSON.stringify({ name: "blogapp-web", type: "module", dependencies: { next: "16.4.6" } }),
          },
        ],
        sources: [
          {
            relativePath: "src/frontend/blogapp-web/next.config.mjs",
            content: 'export default { basePath: "/blog" };\n',
          },
          {
            relativePath: "src/frontend/blogapp-web/src/app/mermaid-renderer/route.ts",
            content: 'export async function GET(): Promise<string> { return "<svg/>"; }\n',
          },
          {
            relativePath: "src/frontend/blogapp-web/src/app/about/page.tsx",
            content: "export default function AboutPage() { return null; }\n",
          },
        ],
      });

      expect(framework.detections.some((d) => d.framework === "nextjs")).toBe(true);
      const endpointNames = result.nodes
        .filter((n) => n.kind === "Endpoint")
        .map((n) => `${n.qualifiedName}|${String(n.attributes?.["framework"])}`)
        .sort();
      expect(endpointNames).toEqual([
        "GET /blog/about|nextjs",
        "GET /blog/mermaid-renderer|nextjs",
      ]);
      const routeEdge = result.edges.find(
        (e) => e.kind === "ROUTES_TO" && e.from.qualifiedName === "GET /blog/mermaid-renderer",
      );
      expect(routeEdge?.resolution).toBe("verified");
      expect(routeEdge?.to.qualifiedName).toBe("GET");
    });
  });

  describe("TS-01a/b: monomorphic vs polymorphic non-this call precision", () => {
    it("keeps direct new Concrete().run() and leaf subclass calls verified while downgrading base and interface calls", () => {
      const { result } = analyzeTypeScriptProgramWithFrameworks({
        workspaceId: "w_ts01_precision",
        rootDir: "/virtual/ts01",
        packageFiles: [{ relativePath: "package.json", content: JSON.stringify({ name: "p", type: "module" }) }],
        sources: [
          {
            relativePath: "src/classes.ts",
            content: [
              "export interface Store { put(k: string): void; }",
              "export interface ExtendedStore extends Store { del(k: string): void; }",
              "export abstract class BaseStore implements ExtendedStore {",
              "  put(_k: string): void {}",
              "  abstract del(k: string): void;",
              "}",
              "export class RedisStore extends BaseStore { del(_k: string): void {} }",
              "export class BaseSvc { run(): void {} }",
              "export class LeafSvc extends BaseSvc { override run(): void {} }",
              "export function callDirect(): void { new BaseSvc().run(); }",
              "export function callLeaf(leaf: LeafSvc): void { leaf.run(); }",
              "export function callBase(base: BaseSvc): void { base.run(); }",
              'export function callIface(store: Store): void { store.put("x"); }',
              "",
            ].join("\n"),
          },
        ],
      });

      const callEdge = (from: string, to: string) =>
        result.edges.find(
          (e) => e.kind === "CALLS" && e.from.qualifiedName === from && e.to.qualifiedName === to,
        );

      expect(callEdge("callDirect", "BaseSvc.run")?.resolution).toBe("verified");
      expect(callEdge("callLeaf", "LeafSvc.run")?.resolution).toBe("verified");

      const baseCall = callEdge("callBase", "BaseSvc.run");
      expect(baseCall?.resolution).toBe("heuristic");
      expect(baseCall?.ambiguity?.candidates).toEqual(expect.arrayContaining(["BaseSvc.run", "LeafSvc.run"]));

      const ifaceCall = callEdge("callIface", "Store.put");
      expect(ifaceCall?.resolution).toBe("heuristic");
      expect(ifaceCall?.ambiguity?.candidates).toEqual(expect.arrayContaining(["BaseStore.put"]));
    });
  });
});
