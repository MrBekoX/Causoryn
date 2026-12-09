import { describe, expect, it } from "vitest";

import {
  ATTACH_POINT_NODE_KINDS,
  HANDLER_NODE_KINDS,
  MAX_CARRIED_ROUTES_PER_FILE,
  MAX_CARRIED_ROUTE_CHARS,
  UNPROVEN_ROUTES_ATTRIBUTE,
  carriedRegistrationsOf,
  registrationsOf,
  symbolKey,
  type ContractRouteEndpoint,
  type ContractRouteLink,
  type ContractRouteSpan,
} from "../src/ports/index.js";

/**
 * One definition of "route registration" : the index-time layer and the
 * drift tool both turn `Endpoint` nodes and their `ROUTES_TO` edges into `ContractIndexEndpoint`s
 * with this function. The hash check of a span is the caller's decision (a parameter).
 */

const HASH = "hash-routes";
const span = (line: number, relativePath = "src/routes.ts", sourceHash: string | undefined = HASH): ContractRouteSpan => ({
  relativePath,
  startLine: line,
  endLine: line,
  ...(sourceHash === undefined ? {} : { sourceHash }),
});
const acceptHash = (candidate: ContractRouteSpan): boolean => candidate.sourceHash === HASH;
const acceptAll = (): boolean => true;

const endpoint = (
  id: string,
  method: unknown = "GET",
  path: unknown = "/orders",
  location?: ContractRouteSpan,
): ContractRouteEndpoint => ({
  id,
  attributes: { method, path },
  ...(location === undefined ? {} : { location }),
});

const link = (
  endpointId: string,
  target: ContractRouteLink["target"],
  resolution = "verified",
  spans: readonly ContractRouteSpan[] = [span(5)],
): ContractRouteLink => ({ endpointId, resolution, target, spans });

const HANDLER = { kind: "Function", qualifiedName: "listOrders", relativePath: "src/orders.ts" } as const;

describe("registrationsOf — the handler is trusted only when the adapter proved it", () => {
  it("takes a verified Function, Method or Handler of a file as the handler", () => {
    for (const kind of ["Function", "Method", "Handler"]) {
      const found = registrationsOf([endpoint("e")], [link("e", { ...HANDLER, kind })], acceptHash);
      expect(found).toEqual([{ method: "GET", route: "/orders", handler: { ...HANDLER, kind }, span: { relativePath: "src/routes.ts", startLine: 5, endLine: 5 } }]);
    }
  });

  it.each([
    ["heuristic", { ...HANDLER }],
    ["unresolved", { ...HANDLER }],
    ["verified", { kind: "UnknownExternal", qualifiedName: "order" }],
    ["verified", { kind: "Class", qualifiedName: "Orders", relativePath: "src/orders.ts" }],
    ["verified", { kind: "Function", qualifiedName: "noFile" }],
  ] as const)("gives no handler for a %s link to %j (the registration is kept, the handler is not proven)", (resolution, target) => {
    const found = registrationsOf([endpoint("e")], [link("e", target, resolution)], acceptHash);
    expect(found).toHaveLength(1);
    expect(found[0]?.handler).toBeUndefined();
    expect(found[0]?.span).toEqual({ relativePath: "src/routes.ts", startLine: 5, endLine: 5 });
  });

  it("exposes the handler kinds and the symbol key the callers share", () => {
    expect([...HANDLER_NODE_KINDS].sort()).toEqual(["Function", "Handler", "Method"]);
    expect(symbolKey(HANDLER)).toBe("Function|listOrders|src/orders.ts");
  });
});

describe("registrationsOf — where the registration sits", () => {
  it("uses the first evidence span the caller accepts", () => {
    const spans = [span(3, "src/other.ts", "stale"), span(7), span(9)];
    const found = registrationsOf([endpoint("e")], [link("e", HANDLER, "verified", spans)], acceptHash);
    expect(found[0]?.span).toEqual({ relativePath: "src/routes.ts", startLine: 7, endLine: 7 });
  });

  it("skips a link whose spans are all refused, and does not fall back to the node location", () => {
    const stale = span(4, "src/routes.ts", "stale");
    const found = registrationsOf([endpoint("e", "GET", "/orders", span(2))], [link("e", HANDLER, "verified", [stale])], acceptHash);
    expect(found).toEqual([]);
  });

  it("an Endpoint without any ROUTES_TO link sits at its own location when the caller accepts it", () => {
    const found = registrationsOf([endpoint("e", "GET", "/orders", span(11))], [], acceptHash);
    expect(found).toEqual([{ method: "GET", route: "/orders", span: { relativePath: "src/routes.ts", startLine: 11, endLine: 11 } }]);
    expect(found[0]?.handler).toBeUndefined();
  });

  it("gives nothing for an Endpoint without a link whose location is refused or missing", () => {
    expect(registrationsOf([endpoint("e", "GET", "/orders", span(11, "src/routes.ts", "stale"))], [], acceptHash)).toEqual([]);
    expect(registrationsOf([endpoint("e")], [], acceptHash)).toEqual([]);
  });

  it("the caller decides the hash rule: a drift-style caller accepts every span", () => {
    const noHash: ContractRouteSpan = { relativePath: "src/routes.ts", startLine: 6, endLine: 6 };
    const found = registrationsOf([endpoint("e", "GET", "/orders", noHash)], [], acceptAll);
    expect(found).toHaveLength(1);
    expect(registrationsOf([endpoint("e", "GET", "/orders", noHash)], [], acceptHash)).toEqual([]);
  });

  it("keeps every ROUTES_TO link of one Endpoint as its own registration", () => {
    const other = { ...HANDLER, qualifiedName: "other" };
    const found = registrationsOf([endpoint("e")], [link("e", HANDLER, "verified", [span(5)]), link("e", other, "verified", [span(6)])], acceptHash);
    expect(found.map((item) => `${item.handler?.qualifiedName}@${String(item.span.startLine)}`)).toEqual(["listOrders@5", "other@6"]);
  });
});

describe("registrationsOf — what is not a registration", () => {
  it("ignores an Endpoint whose method or path is not a non-empty string", () => {
    for (const bad of [3, "", null]) {
      expect(registrationsOf([endpoint("e", bad)], [link("e", HANDLER)], acceptHash)).toEqual([]);
      expect(registrationsOf([endpoint("e", "GET", bad, span(2))], [], acceptHash)).toEqual([]);
    }
    // A missing attribute (not just a wrong one) is no registration either.
    expect(registrationsOf([{ id: "e" }], [link("e", HANDLER)], acceptHash)).toEqual([]);
    expect(registrationsOf([{ id: "e", attributes: { path: "/orders" } }], [link("e", HANDLER)], acceptHash)).toEqual([]);
    expect(registrationsOf([{ id: "e", attributes: { method: "GET" }, location: span(2) }], [], acceptHash)).toEqual([]);
  });

  it("ignores a link to an Endpoint the caller did not list", () => {
    expect(registrationsOf([endpoint("e")], [link("other", HANDLER)], acceptHash)).toEqual([]);
  });

  it("does not depend on whether the same Endpoint is listed twice", () => {
    const once = registrationsOf([endpoint("e")], [link("e", HANDLER)], acceptHash);
    const twice = registrationsOf([endpoint("e"), endpoint("e")], [link("e", HANDLER)], acceptHash);
    expect(twice).toEqual(once);
  });
});

describe("registrationsOf — a TypeScript registration needs a framework linker to prove its handler", () => {
  const tsEndpoint = (id: string, language: string, framework?: unknown): ContractRouteEndpoint => ({
    id,
    language,
    attributes: framework === undefined ? { method: "GET", path: "/orders" } : { method: "GET", path: "/orders", framework },
  });

  it.each(["typescript", "javascript"])("a %s Endpoint without a framework marker has no proven handler (it may be a client call)", (language) => {
    const found = registrationsOf([tsEndpoint("e", language)], [link("e", HANDLER)], acceptHash);
    expect(found).toEqual([{ method: "GET", route: "/orders", span: { relativePath: "src/routes.ts", startLine: 5, endLine: 5 } }]);
  });

  it.each(["express", "nextjs"])("a TypeScript Endpoint a %s linker identified keeps its proven handler", (framework) => {
    const found = registrationsOf([tsEndpoint("e", "typescript", framework)], [link("e", HANDLER)], acceptHash);
    expect(found[0]?.handler).toEqual(HANDLER);
  });

  it.each([3, "", null, ["express"]])("a framework marker that is not a non-empty string (%j) does not count", (framework) => {
    const found = registrationsOf([tsEndpoint("e", "typescript", framework)], [link("e", HANDLER)], acceptHash);
    expect(found[0]?.handler).toBeUndefined();
  });

  it.each(["csharp", "go", "python", "rust"])("a %s Endpoint keeps the plain rule: a verified declared handler is proven", (language) => {
    const found = registrationsOf([tsEndpoint("e", language)], [link("e", HANDLER)], acceptHash);
    expect(found[0]?.handler).toEqual(HANDLER);
  });

  it("an Endpoint that names no language keeps the plain rule", () => {
    expect(registrationsOf([endpoint("e")], [link("e", HANDLER)], acceptHash)[0]?.handler).toEqual(HANDLER);
  });

  it("decides per Endpoint, so a framework route and a generic one in the same list do not mix", () => {
    const framework = { ...tsEndpoint("a", "typescript", "express"), attributes: { method: "GET", path: "/a", framework: "express" } };
    const generic = { ...tsEndpoint("b", "typescript"), attributes: { method: "GET", path: "/b" } };
    const found = registrationsOf([framework, generic], [link("a", HANDLER), link("b", HANDLER)], acceptHash);
    expect(found.map((item) => `${item.route}:${item.handler === undefined ? "unproven" : "proven"}`)).toEqual(["/a:proven", "/b:unproven"]);
  });
});

describe("ATTACH_POINT_NODE_KINDS", () => {
  it("is the file plus every handler kind: the symbols a registration can attach to", () => {
    expect([...ATTACH_POINT_NODE_KINDS].sort()).toEqual(["File", ...[...HANDLER_NODE_KINDS].sort()]);
  });
});

describe("carriedRegistrationsOf (unproven sites carried on File nodes)", () => {
  const site = (line: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    method: "GET",
    path: "/orders",
    startLine: line,
    endLine: line,
    sourceHash: HASH,
    ...extra,
  });
  const file = (sites: unknown, relativePath = "src/routes.ts") => ({
    relativePath,
    attributes: { [UNPROVEN_ROUTES_ATTRIBUTE]: sites },
  });

  it("reads each site as a registration without a handler, even when the site names one", () => {
    const handler = { kind: "Function", qualifiedName: "listOrders", relativePath: "src/routes.ts" };
    const found = carriedRegistrationsOf([file([site(3, { handler })])], acceptHash);
    expect(found).toEqual([{ method: "GET", route: "/orders", span: { relativePath: "src/routes.ts", startLine: 3, endLine: 3 } }]);
  });

  it("applies the caller's span rule", () => {
    expect(carriedRegistrationsOf([file([site(3, { sourceHash: "stale" })])], acceptHash)).toEqual([]);
    expect(carriedRegistrationsOf([file([site(3, { sourceHash: "stale" })])], acceptAll)).toHaveLength(1);
  });

  it("skips malformed entries, over-long routes and files without the attribute", () => {
    const bad = [
      null,
      "x",
      site(1, { method: "" }),
      site(2, { path: 7 }),
      site(3, { path: "/".repeat(MAX_CARRIED_ROUTE_CHARS + 1) }),
      site(0),
      site(4, { endLine: "9" }),
      site(5),
    ];
    expect(carriedRegistrationsOf([file(bad), { relativePath: "a.ts" }, file("not-a-list")], acceptAll).map((item) => item.span.startLine)).toEqual([5]);
  });

  it("reads at most MAX_CARRIED_ROUTES_PER_FILE sites of one file", () => {
    const many = Array.from({ length: MAX_CARRIED_ROUTES_PER_FILE + 50 }, (_, index) => site(index + 1));
    expect(carriedRegistrationsOf([file(many)], acceptAll)).toHaveLength(MAX_CARRIED_ROUTES_PER_FILE);
  });
});
