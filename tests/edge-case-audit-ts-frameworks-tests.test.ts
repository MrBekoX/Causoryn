/**
 * Spec-grounded edge-case audit tests for TypeScript / JavaScript frameworks & tests:
 * Next.js App Router (intercepting routes, route groups, parallel/private folders,
 * ESM re-exported handlers, monorepo subpackages, basePath), Express 4/5 routing,
 * and BDD test discovery (Vitest/Jest/Mocha, it.each, named handlers, mocks/.only).
 *
 * Matrix cases covered: TS-02, TS-03 (+ extra TS-11..TS-14).
 */
import { describe, expect, it } from "vitest";
import { indexTsWorkspace } from "./fixtures/edge-case-audit/ts/harness.js";

describe("TS/JS Edge-Case Audit — Next.js, Express & BDD Tests", { timeout: 30_000 }, () => {
  // Spec: Next.js App Router Intercepting Routes
  //   https://nextjs.org/docs/app/api-reference/file-conventions/intercepting-routes
  //   `(.)seg`, `(..)seg`, `(..)(..)seg`, `(...)seg` intercept soft navigation;
  //   the prefix token is NEVER a literal URL path segment.
  it("GAP: TS-02 — Next.js App Router intercepting routes (.)/(..)/(...) must not emit false verified literal Endpoint paths", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "next-intercept",
          dependencies: { next: "16.5.1" },
        }),
        "app/feed/(..)photo/[id]/page.tsx": [
          "export default function PhotoModal() { return null; }",
          "",
        ].join("\n"),
        "app/gallery/(.)item/page.tsx": [
          "export default function ItemModal() { return null; }",
          "",
        ].join("\n"),
        "app/shop/(...)login/page.tsx": [
          "export default function LoginModal() { return null; }",
          "",
        ].join("\n"),
      },
      "audit-ts-02",
    );

    const endpoints = ws.findNodes("Endpoint").map((n) => n.qualifiedName);
    const literalInterceptEndpoints = endpoints.filter((name) =>
      /\(\.\.\)|\(\.\)|\(\.\.\.\)/.test(name),
    );
    expect(
      literalInterceptEndpoints,
      `Next.js intercepting route markers must NEVER appear verbatim in Endpoint paths; got: ${literalInterceptEndpoints.join(", ")}`,
    ).toEqual([]);
  });

  // Spec: Next.js App Router Route Handlers
  //   https://nextjs.org/docs/app/api-reference/file-conventions/route
  //   Any named export of GET/POST/... (including ESM re-exports `export { fn as GET } from ...`)
  //   is a valid route handler.
  it("GAP: TS-03a — Next.js route.ts ESM re-export (export { getOrders as GET } from ...) emits Endpoint and ROUTES_TO without FRAMEWORK_PATTERN_UNKNOWN", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "next-reexport",
          type: "module",
          dependencies: { next: "16.5.1" },
        }),
        "handlers/orders.ts": [
          'export async function getOrders(): Promise<string> { return "ok"; }',
          'export async function POST(): Promise<string> { return "created"; }',
          "",
        ].join("\n"),
        "app/api/orders/route.ts": [
          'export { getOrders as GET, POST } from "../../../handlers/orders.js";',
          "",
        ].join("\n"),
      },
      "audit-ts-03a",
    );

    expect(ws.findNode("Endpoint", "GET /api/orders")).toBeDefined();
    expect(ws.findEdge("ROUTES_TO", "GET /api/orders", "getOrders")?.resolution).toBe("verified");
    expect(ws.findEdge("ROUTES_TO", "POST /api/orders", "POST")?.resolution).toBe("verified");
    expect(ws.diagnostics.filter((d) => d.code === "FRAMEWORK_PATTERN_UNKNOWN")).toEqual([]);
  });

  // Spec: Next.js App Router in monorepos — each sub-package has its own Next.js root (`apps/web/app/`)
  //   https://nextjs.org/docs/app/api-reference/file-conventions/route
  it("GAP: TS-03b — Next.js App Router under monorepo subpackage apps/web/app/ discovers routes (or warns rather than silent drop)", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "mono-root",
          private: true,
          workspaces: ["apps/*"],
        }),
        "apps/web/package.json": JSON.stringify({
          name: "@mono/web",
          type: "module",
          dependencies: { next: "16.5.1" },
        }),
        "apps/web/app/api/health/route.ts": [
          'export function GET(): string { return "healthy"; }',
          "",
        ].join("\n"),
      },
      "audit-ts-03b",
    );

    const hasEndpoint = ws.findNode("Endpoint", "GET /api/health") !== undefined;
    const hasNestedWarning = ws.warnings.some((w) => /next\.?js|apps\/web\/app/i.test(w));
    expect(
      hasEndpoint || hasNestedWarning,
      "Monorepo Next.js route apps/web/app/api/health/route.ts was silently dropped with zero Endpoint and zero warning",
    ).toBe(true);
  });

  // Spec: Next.js App Router page.tsx default export via ESM re-export (`export { X as default } from ...`)
  //   https://nextjs.org/docs/app/api-reference/file-conventions/page
  it("GAP: TS-11 — Next.js page.tsx ESM default re-export (export { HomePage as default } from ...) resolves Endpoint and ROUTES_TO", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "next-page-reexport",
          type: "module",
          dependencies: { next: "16.5.1" },
        }),
        "components/HomePage.tsx": [
          "export function HomePage() { return null; }",
          "",
        ].join("\n"),
        "app/page.tsx": [
          'export { HomePage as default } from "../components/HomePage.js";',
          "",
        ].join("\n"),
      },
      "audit-ts-11",
    );

    expect(ws.findNode("Endpoint", "GET /")).toBeDefined();
    expect(ws.findEdge("ROUTES_TO", "GET /", "HomePage")?.resolution).toBe("verified");
    expect(ws.diagnostics.filter((d) => d.code === "FRAMEWORK_PATTERN_UNKNOWN")).toEqual([]);
  });

  // Spec: Next.js App Router Route Groups `(group)`, Parallel Routes `@slot`, Private `_folder`, `basePath`
  it("TS-12 — regression: Next.js route groups strip (group), skip @slot and _private, and apply literal basePath", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "next-conventions",
          type: "module",
          dependencies: { next: "16.5.1" },
        }),
        "next.config.mjs": 'export default { basePath: "/portal" };\n',
        "app/(marketing)/about/page.tsx": "export default function AboutPage() { return null; }\n",
        "app/@modal/login/page.tsx": "export default function LoginSlot() { return null; }\n",
        "app/_internal/secret/page.tsx": "export default function HiddenPage() { return null; }\n",
      },
      "audit-ts-12",
    );

    expect(ws.findEdge("ROUTES_TO", "GET /portal/about", "AboutPage")?.resolution).toBe("verified");
    const endpoints = ws.findNodes("Endpoint").map((n) => n.qualifiedName);
    expect(endpoints.some((e) => e.includes("modal") || e.includes("login"))).toBe(false);
    expect(endpoints.some((e) => e.includes("_internal") || e.includes("secret"))).toBe(false);
  });

  // Spec: Express 4/5 Routing (`use`, `route`, shadowing, conditional registrations, Express 5 optional `{/:id}`)
  //   https://expressjs.com/en/guide/routing.html · https://expressjs.com/en/guide/migrating-5.html
  it("TS-13 — regression: Express router mounts, route() chains, pattern shadowing (incl. Express 5 {/:id}), and conditional guard", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "express-app",
          type: "module",
          dependencies: { express: "5.3.0" },
        }),
        "src/handlers.ts": [
          "export function listOrders(): void {}",
          "export function createOrder(): void {}",
          "export function getUser(): void {}",
          "export function getCurrentUser(): void {}",
          "export function getProfile(): void {}",
          "export function betaEndpoint(): void {}",
          "",
        ].join("\n"),
        "src/router.ts": [
          'import { Router } from "express";',
          'import { listOrders, createOrder } from "./handlers.js";',
          "export const ordersRouter = Router();",
          'ordersRouter.route("/orders").get(listOrders).post(createOrder);',
          "",
        ].join("\n"),
        "src/server.ts": [
          'import express from "express";',
          'import { ordersRouter } from "./router.js";',
          'import { getUser, getCurrentUser, getProfile, betaEndpoint } from "./handlers.js";',
          "const app = express();",
          'app.use("/api", ordersRouter);',
          'app.get("/users/:id", getUser);',
          'app.get("/users/me", getCurrentUser);',
          'app.get("/profile{/:section}", getProfile);',
          'app.get("/profile/settings", getProfile);',
          'if (process.env["BETA"] === "1") { app.get("/beta", betaEndpoint); }',
          "",
        ].join("\n"),
      },
      "audit-ts-13",
    );

    expect(ws.findEdge("ROUTES_TO", "GET /api/orders", "listOrders")?.resolution).toBe("verified");
    expect(ws.findEdge("ROUTES_TO", "POST /api/orders", "createOrder")?.resolution).toBe("verified");
    // Literal route shadowed by earlier `:id` pattern -> heuristic
    expect(ws.findEdge("ROUTES_TO", "GET /users/me", "getCurrentUser")?.resolution).toBe("heuristic");
    // Literal route shadowed by Express 5 optional group `{/:section}` -> heuristic
    expect(ws.findEdge("ROUTES_TO", "GET /profile/settings", "getProfile")?.resolution).toBe(
      "heuristic",
    );
    // Conditional registration under `if` -> no Endpoint emitted
    expect(ws.findNode("Endpoint", "GET /beta")).toBeUndefined();
  });

  // Spec: Vitest 5 / Jest 30 `it.each` parameterized test expansion
  //   https://vitest.dev/api/#test-each · https://jestjs.io/docs/api#testeachtablename-fn-timeout
  it("GAP: TS-14a — it.each() expanded Test nodes must ALL emit TESTS edges to workspace callees, not only the first row", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "bdd-each",
          type: "module",
          devDependencies: { vitest: "5.1.2" },
        }),
        "src/math.ts": "export function double(n: number): number { return n * 2; }\n",
        "src/math.test.ts": [
          'import { describe, it } from "vitest";',
          'import { double } from "./math.js";',
          'describe("math", () => {',
          '  it.each([1, 2])("doubles %i", (n) => {',
          "    double(n);",
          "  });",
          "});",
          "",
        ].join("\n"),
      },
      "audit-ts-14a",
    );

    expect(ws.findNode("Test", "math > doubles 1")).toBeDefined();
    expect(ws.findNode("Test", "math > doubles 2")).toBeDefined();
    expect(ws.findEdge("TESTS", "math > doubles 1", "double")?.resolution).toBe("verified");
    expect(
      ws.findEdge("TESTS", "math > doubles 2", "double")?.resolution,
      'Second expanded it.each row "math > doubles 2" also executes double(n) and must emit a TESTS edge',
    ).toBe("verified");
  });

  // Spec: Vitest 5 / Jest 30 named function reference test body `it("title", handler)`
  //   docs/en/language-analyzers.md:141 ("a test whose body is a named function reference (`it("x", handler)`) is one")
  it('GAP: TS-14b — BDD test with named function reference `it("title", handler)` must link Test -> handler via TESTS edge', async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "bdd-named",
          type: "module",
          devDependencies: { vitest: "5.1.2" },
        }),
        "src/orders.ts": "export function placeOrder(): string { return 'placed'; }\n",
        "src/orders.test.ts": [
          'import { it } from "vitest";',
          'import { placeOrder } from "./orders.js";',
          "function verifyPlaceOrder(): void { placeOrder(); }",
          'it("places order via named handler", verifyPlaceOrder);',
          "",
        ].join("\n"),
      },
      "audit-ts-14b",
    );

    expect(ws.findNode("Test", "places order via named handler")).toBeDefined();
    const testsEdges = ws.findEdges("TESTS", "places order via named handler");
    expect(
      testsEdges.length,
      'Test node with named handler `it("places order via named handler", verifyPlaceOrder)` must emit a TESTS edge to verifyPlaceOrder (or its callee), not zero edges',
    ).toBeGreaterThan(0);
  });

  // Spec: Vitest/Jest mock/spy/.only downgrade to heuristic TESTS edges (regression)
  it("TS-14c — regression: clean Vitest test gets verified TESTS edge; mocked/spied/.only files downgrade TESTS edges to heuristic", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({
          name: "bdd-caveats",
          type: "module",
          devDependencies: { vitest: "5.1.2" },
        }),
        "src/calc.ts": "export function sum(a: number, b: number): number { return a + b; }\n",
        "src/clean.test.ts": [
          'import { describe, it } from "vitest";',
          'import { sum } from "./calc.js";',
          'describe("clean", () => { it("adds", () => { sum(1, 2); }); });',
          "",
        ].join("\n"),
        "src/mocked.test.ts": [
          'import { describe, it, vi } from "vitest";',
          'import { sum } from "./calc.js";',
          'vi.mock("./calc.js");',
          'describe("mocked", () => { it("adds mocked", () => { sum(1, 2); }); });',
          "",
        ].join("\n"),
      },
      "audit-ts-14c",
    );

    expect(ws.findEdge("TESTS", "clean > adds", "sum")?.resolution).toBe("verified");
    expect(ws.findEdge("TESTS", "mocked > adds mocked", "sum")?.resolution).toBe("heuristic");
  });
});
