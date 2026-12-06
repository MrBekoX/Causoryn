import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createEdge, evidenceId, nodeId } from "@causoryn/domain";
import type { Evidence, GraphEdge, GraphNode } from "@causoryn/domain";
import { DEFAULT_CONTRACT_INDEX_LIMITS, type ServiceAnchor } from "@causoryn/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  EnvelopeSchema,
  createCausorynContext,
  createCausorynMcpServer,
} from "../src/index.js";
import type { CausorynContext } from "../src/index.js";
import { snapshotEndpointAnchors } from "../src/tools/contracts/snapshot-anchors.js";

/**
 * Drift detection without `anchorFiles`: the route registrations the language adapters
 * resolved into the indexed snapshot (`Endpoint` node + verified `ROUTES_TO` handler) become
 * producer anchors next to the regex scan of `anchorFiles`. Evidence: TŞ v2.1 §11 (verified only
 * for an exact route; a method-less registration stays heuristic), §8 (evidence on every edge).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CONTRACT_FIXTURE = path.join(REPO_ROOT, "examples", "fixture-contract-drift");
const FIXED_NOW = "2026-12-06T12:00:00.000Z";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function connect(context: CausorynContext): Promise<Client> {
  const server = createCausorynMcpServer(context, { toolProfile: "full", outputSchemaProfile: "full" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-drift-anchors", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    context.close();
  });
  return client;
}

function makeContext(root: string, autoIndex: boolean): CausorynContext {
  return createCausorynContext(
    { workspaceId: "default", allowRoots: [root], results: { maxNodes: 250, maxSymbols: 100 }, autoIndex },
    { clock: () => FIXED_NOW },
  );
}

async function drift(client: Client, args: Record<string, unknown>): Promise<{
  readonly data: Record<string, unknown>;
  readonly warnings: readonly string[];
}> {
  const result = (await client.callTool({ name: "causoryn_detect_contract_drift", arguments: args })) as CallToolResult;
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
  const parsed = EnvelopeSchema.safeParse(result.structuredContent);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  const envelope = (parsed as { success: true; data: Record<string, unknown> }).data;
  return { data: envelope["data"] as Record<string, unknown>, warnings: (envelope["warnings"] ?? []) as string[] };
}

interface ImpactedEdge {
  readonly fromSymbol: string;
  readonly edgeKind: string;
  readonly resolution: string;
  readonly matchBasis: string;
  readonly side: string;
  readonly matchKey: string;
  readonly evidence: ReadonlyArray<{ readonly relativePath: string; readonly startLine: number }>;
}

describe("detect_contract_drift — indexed endpoint anchors", { timeout: 60_000 }, () => {
  it("links the indexed route handlers to the changed operations without anchorFiles", async () => {
    const client = await connect(makeContext(CONTRACT_FIXTURE, true));
    const { data, warnings } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    expect(impacted.length).toBeGreaterThan(0);
    const producers = impacted.filter((edge) => edge.edgeKind === "PRODUCES_CONTRACT");
    expect(producers.length).toBeGreaterThan(0);
    // The fixture registers its routes on a `router` parameter no framework linker identifies, so the
    // snapshot cannot prove they are server routes: heuristic, from the registering function.
    // (With anchorFiles the line scanner reads the same lines and the edges are verified: see below.)
    for (const edge of producers) {
      expect(edge.resolution).toBe("heuristic");
      expect(edge.matchBasis).toBe("route");
      expect(edge.fromSymbol).toContain("registerOrdersApi");
      expect(edge.evidence.length).toBeGreaterThanOrEqual(2);
    }
    const create = producers.find((edge) => edge.matchKey === "POST /orders");
    expect(create?.fromSymbol).toContain("src/services/orders-service.ts");
    expect(create?.evidence[0]).toMatchObject({ relativePath: "src/services/orders-service.ts", startLine: 23 });
    // Impact exists, so the change is no longer an "unresolved consumer" and the old warning is gone.
    expect(warnings.some((warning) => warning.startsWith("anchorFiles not provided"))).toBe(false);
    expect(warnings.filter((warning) => warning.startsWith("anchors:"))).toHaveLength(1);
    const note = warnings.find((warning) => warning.startsWith("anchors:")) as string;
    expect(note).toMatch(/\d+ indexed endpoint\(s\), 0 from anchorFiles/u);
    // Producers come from the index, consumers (publish/subscribe, table access) still need anchorFiles: say so.
    expect(note).toContain("consumers are read only from anchorFiles");
    // The anchors are the index's, not the working tree's: say which snapshot, when, and how to refresh.
    expect(note).toMatch(/snapshot \S+ \(indexed at 2026-12-06T12:00:00\.000Z\)/u);
    expect(note).toContain("may predate edits in the working tree");
    expect(note).toContain('causoryn_status action: "refresh"');
  });

  it("adds nothing when anchorFiles already carries the same registrations (the scanner's edges stay)", async () => {
    const client = await connect(makeContext(CONTRACT_FIXTURE, true));
    const { data, warnings } = await drift(client, {
      base: ["openapi.yaml"],
      target: ["openapi-v2.yaml"],
      anchorFiles: ["src/services/orders-service.ts"],
    });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    expect(impacted.length).toBeGreaterThan(0);
    expect(new Set(impacted.map((edge) => edge.fromSymbol))).toEqual(new Set(["orders-service"]));
    // The line scanner reads `router.post(...)`, so these edges are verified (the snapshot alone gives heuristic ones).
    expect(impacted.every((edge) => edge.resolution === "verified")).toBe(true);
    expect(warnings.some((warning) => warning.startsWith("anchors:"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Method-less registration (Go) through a published graph             */
/* ------------------------------------------------------------------ */

interface PublishedRegistration {
  readonly resolution: "verified" | "heuristic";
  /** Method the Endpoint carries; Go `Handle` has none (`*`). */
  readonly method: string;
  /** What the ROUTES_TO leads to: a declared handler, an external name (a variable, a client library), or nothing. */
  readonly target: "handler" | "external" | "none";
  /** Route of the registration; `/orders` when left out. */
  readonly route?: string;
  /** `language` of the Endpoint node (the TypeScript adapter's generic route phase takes any receiver). */
  readonly language?: string;
  /** `framework` attribute a framework linker sets on the Endpoint node. */
  readonly framework?: string;
}

const GO_HANDLE: PublishedRegistration = { resolution: "verified", method: "*", target: "handler" };

function publishGoRegistration(context: CausorynContext, root: string, registration: PublishedRegistration | "verified" | "heuristic"): void {
  const { resolution, method, target, route = "/orders", language, framework } =
    typeof registration === "string" ? { ...GO_HANDLE, resolution: registration } : registration;
  const ws = "default";
  const hash = "sha256:main-go";
  const file = { kind: "File", qualifiedName: "main.go", relativePath: "main.go" } as const;
  const handler =
    target === "external"
      ? ({ kind: "UnknownExternal", qualifiedName: "payload" } as const)
      : ({ kind: "Function", qualifiedName: "main.ordersHandler", relativePath: "main.go" } as const);
  const endpoint = { kind: "Endpoint", qualifiedName: `${method} ${route}`, relativePath: "main.go" } as const;
  const idOf = (ref: { kind: GraphNode["kind"]; qualifiedName: string; relativePath?: string }): string =>
    nodeId({ workspaceId: ws, ...ref });
  const repo = context.repository;
  repo.registerWorkspace({ id: ws, rootPath: root, createdAt: FIXED_NOW });
  const build = repo.beginBuild({
    workspaceId: ws,
    revision: { id: "rev-go-routes", sequence: 1 },
    configHash: "cfg-go",
    analyzerFingerprint: "fp-go",
    createdAt: FIXED_NOW,
  });
  const span = (startLine: number, endLine: number) => ({ relativePath: "main.go", startLine, endLine, sourceHash: hash });
  repo.addNode(build.buildId, { id: idOf(file), ...file, location: span(1, 1), attributes: { relativePath: "main.go" } });
  if (target === "external") {
    repo.addNode(build.buildId, { id: idOf(handler), ...handler, attributes: {} });
  } else {
    repo.addNode(build.buildId, { id: idOf(handler), ...handler, location: span(10, 20), attributes: { relativePath: "main.go" } });
  }
  repo.addNode(build.buildId, {
    id: idOf(endpoint),
    ...endpoint,
    ...(language === undefined ? {} : { language }),
    location: span(target === "none" ? 60 : 1, target === "none" ? 60 : 1),
    attributes: { method, path: route, relativePath: "main.go", ...(framework === undefined ? {} : { framework }) },
  });
  const evidence: Evidence = {
    id: evidenceId({
      workspaceId: ws,
      kind: "route-registration",
      analyzerId: "go",
      analyzerVersion: "0",
      rationale: "route",
      span: span(60, 60),
    }),
    kind: "route-registration",
    span: span(60, 60),
    analyzerId: "go",
    analyzerVersion: "0",
    rationale: "route",
  };
  if (target !== "none") {
    repo.addEvidence(build.buildId, evidence);
    repo.addEdge(
      build.buildId,
      createEdge({ workspaceId: ws, kind: "ROUTES_TO", from: idOf(endpoint), to: idOf(handler), resolution, evidenceIds: [evidence.id] }),
    );
  }
  repo.publish(build.buildId, "ready", FIXED_NOW);
}

function goWorkspace(): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-drift-anchors-")));
  cpSync(path.join(CONTRACT_FIXTURE, "openapi.yaml"), path.join(root, "openapi.yaml"));
  cpSync(path.join(CONTRACT_FIXTURE, "openapi-v2.yaml"), path.join(root, "openapi-v2.yaml"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("detect_contract_drift — method-less registration", { timeout: 60_000 }, () => {
  it("reports a Go Handle registration as a heuristic route-any-method edge, never verified", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    publishGoRegistration(context, root, "verified");
    const client = await connect(context);
    const { data } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    expect(impacted.length).toBeGreaterThan(0);
    for (const edge of impacted) {
      expect(edge.edgeKind).toBe("PRODUCES_CONTRACT");
      expect(edge.resolution).toBe("heuristic");
      expect(edge.matchBasis).toBe("route-any-method");
      expect(edge.fromSymbol).toContain("main.ordersHandler");
      expect(edge.evidence[0]).toMatchObject({ relativePath: "main.go", startLine: 60 });
    }
    expect(new Set(impacted.map((edge) => edge.matchKey))).toEqual(new Set(["POST /orders", "GET /orders"]));
  });

  it("does not trust a handler link that is only heuristic: the registration site is the producer", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    publishGoRegistration(context, root, "heuristic");
    const client = await connect(context);
    const { data } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    expect(impacted.length).toBeGreaterThan(0);
    // Line 60 lies in no declaration of main.go, so the file node stands for the registering code.
    for (const edge of impacted) {
      expect(edge.fromSymbol).toBe("main.go");
      expect(edge.fromSymbol).not.toContain("ordersHandler");
      expect(edge.resolution).toBe("heuristic");
    }
  });

  it("a client-style registration (ROUTES_TO to an external name) is never verified: heuristic, from the registering code", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "POST", target: "external" });
    const client = await connect(context);
    const { data } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    expect(impacted.length).toBeGreaterThan(0);
    for (const edge of impacted) {
      expect(edge.resolution).toBe("heuristic");
      expect(edge.fromSymbol).toBe("main.go");
      expect(edge.evidence[0]).toMatchObject({ relativePath: "main.go", startLine: 60 });
    }
    expect(impacted.some((edge) => edge.matchKey === "POST /orders")).toBe(true);
  });

  it("an Endpoint without any ROUTES_TO sits at its own location: a heuristic edge", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "POST", target: "none" });
    const client = await connect(context);
    const { data } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    expect(impacted.length).toBeGreaterThan(0);
    for (const edge of impacted) {
      expect(edge.resolution).toBe("heuristic");
      expect(edge.fromSymbol).toBe("main.go");
      expect(edge.evidence[0]).toMatchObject({ relativePath: "main.go", startLine: 60 });
    }
  });

  it("skips an absurd route in the snapshot, says so in a warning, and stays quick", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "POST", target: "handler", route: `/orders/{${"a".repeat(1_000_000)}}` });
    const client = await connect(context);
    const started = Date.now();
    const { data, warnings } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(data["impactedEdges"]).toEqual([]);
    const note = warnings.find((warning) => warning.startsWith("skipped ")) as string;
    expect(note).toContain("skipped 1 route(s) over the 2048-character limit");
    expect(note).not.toContain("aaaa");
  });

  it("skips an operation whose spec route is over the cap, counts it once, and stays quick", async () => {
    const root = goWorkspace();
    const huge = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Huge", version: "1.0.0" },
      paths: { [`/orders${"/".repeat(100_000)}{id}`]: { get: { operationId: "hugeOne", responses: { "200": { description: "ok" } } } } },
    });
    writeFileSync(path.join(root, "huge-v1.json"), huge, "utf8");
    writeFileSync(path.join(root, "huge-v2.json"), huge.replace("hugeOne", "hugeTwo"), "utf8");
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "GET", target: "handler" });
    const client = await connect(context);
    const started = Date.now();
    const { warnings } = await drift(client, { base: ["huge-v1.json"], target: ["huge-v2.json"] });
    expect(Date.now() - started).toBeLessThan(20_000);
    const note = warnings.find((warning) => warning.startsWith("skipped ")) as string;
    expect(note).toContain("skipped 1 route(s) over the 2048-character limit");
  });

  it("a TypeScript registration no framework linker identified is heuristic even with a verified handler link", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "POST", target: "handler", language: "typescript" });
    const client = await connect(context);
    const { data } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    expect(impacted.some((edge) => edge.matchKey === "POST /orders")).toBe(true);
    for (const edge of impacted) {
      expect(edge.resolution).toBe("heuristic");
      expect(edge.fromSymbol).toBe("main.go");
    }
  });

  it("a TypeScript registration a framework linker identified keeps its verified handler", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "POST", target: "handler", language: "typescript", framework: "express" });
    const client = await connect(context);
    const { data } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    const impacted = data["impactedEdges"] as ImpactedEdge[];
    const create = impacted.find((edge) => edge.matchKey === "POST /orders");
    expect(create).toMatchObject({ resolution: "verified", matchBasis: "route" });
    expect(create?.fromSymbol).toContain("main.ordersHandler");
  });

  it("counts one over-long route line once when anchorFiles and the snapshot both carry it", async () => {
    const root = goWorkspace();
    const route = `/orders/{${"a".repeat(3_000)}}`;
    const lines = Array.from({ length: 59 }, () => "");
    writeFileSync(path.join(root, "main.go"), [...lines, `router.post("${route}", ordersHandler)`, ""].join(String.fromCharCode(10)), "utf8");
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "POST", target: "handler", route });
    const client = await connect(context);
    const { warnings } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"], anchorFiles: ["main.go"] });
    const note = warnings.find((warning) => warning.startsWith("skipped ")) as string;
    expect(note).toContain("skipped 1 route(s) over the 2048-character limit");
  });

  it("says so when anchorFiles already filled the anchor cap and the indexed registrations were left out", async () => {
    const root = goWorkspace();
    const lines = Array.from({ length: DEFAULT_CONTRACT_INDEX_LIMITS.maxAnchors }, () => 'router.get("/p", h);');
    writeFileSync(path.join(root, "scanned.ts"), lines.join(String.fromCharCode(10)), "utf8");
    const context = makeContext(root, false);
    publishGoRegistration(context, root, { resolution: "verified", method: "POST", target: "handler" });
    const client = await connect(context);
    const { warnings } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"], anchorFiles: ["scanned.ts"] });
    const note = warnings.find((warning) => warning.startsWith("anchors:")) as string;
    expect(note).toMatch(/^anchors: 0 indexed endpoint\(s\), \d+ from anchorFiles/u);
    expect(note).toContain(`the indexed list was cut at ${String(DEFAULT_CONTRACT_INDEX_LIMITS.maxAnchors)} anchors: anchorFiles already reached the cap`);
  });

  it("keeps the unresolved-consumers warning when no registration links to the changed contracts", async () => {
    const root = goWorkspace();
    const context = makeContext(root, false);
    // Nothing published with routes: an empty graph.
    context.repository.registerWorkspace({ id: "default", rootPath: root, createdAt: FIXED_NOW });
    const build = context.repository.beginBuild({
      workspaceId: "default",
      revision: { id: "rev-empty", sequence: 1 },
      configHash: "cfg-empty",
      analyzerFingerprint: "fp-empty",
      createdAt: FIXED_NOW,
    });
    context.repository.publish(build.buildId, "ready", FIXED_NOW);
    const client = await connect(context);
    const { data, warnings } = await drift(client, { base: ["openapi.yaml"], target: ["openapi-v2.yaml"] });
    expect(data["impactedEdges"]).toEqual([]);
    expect(warnings.some((warning) => warning.startsWith("anchorFiles not provided"))).toBe(true);
    expect(warnings.some((warning) => warning.startsWith("anchors:"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Hostile snapshot: thousands of registrations of one route shape      */
/* ------------------------------------------------------------------ */

/** More than `DEFAULT_CONTRACT_INDEX_LIMITS.maxAnchors` (20,000): the indexed list itself is cut too. */
const HOSTILE_ENDPOINTS = 20_500;
/** Operations of one route shape in the specs: every registration matches every one of them. */
const HOSTILE_OPERATIONS = 40;

/** The target spec of the hostile pair drops a required response property from every operation (breaking). */
function hostileSpec(version: string, dropCurrency: boolean): string {
  const paths = Array.from({ length: HOSTILE_OPERATIONS }, (_, index) => {
    const name = `op${String(index)}`;
    return [
      `  /bulk/{${name}}:`,
      "    get:",
      `      operationId: get${name}`,
      "      responses:",
      '        "200":',
      "          description: ok",
      "          content:",
      "            application/json:",
      "              schema:",
      "                type: object",
      `                required: [id${dropCurrency ? "" : ", currency"}]`,
      "                properties:",
      "                  id: { type: string }",
      ...(dropCurrency ? [] : ["                  currency: { type: string }"]),
    ].join("\n");
  });
  return ["openapi: 3.1.0", `info: { title: Bulk, version: '${version}.0.0' }`, "paths:", ...paths, ""].join("\n");
}

/**
 * Publishes `HOSTILE_ENDPOINTS` registrations of one route shape, all in `main.go`. `proven` gives each a
 * verified `ROUTES_TO` edge to one declared handler (the strong group); without it they are bare
 * `Endpoint` nodes (the unproven group).
 */
function publishHostileRegistrations(context: CausorynContext, root: string, proven: boolean): void {
  const ws = "default";
  const repo = context.repository;
  repo.registerWorkspace({ id: ws, rootPath: root, createdAt: FIXED_NOW });
  const build = repo.beginBuild({
    workspaceId: ws,
    revision: { id: "rev-hostile", sequence: 1 },
    configHash: "cfg-hostile",
    analyzerFingerprint: "fp-hostile",
    createdAt: FIXED_NOW,
  });
  const span = (line: number) => ({ relativePath: "main.go", startLine: line, endLine: line, sourceHash: "sha256:main-go" });
  const file = { kind: "File", qualifiedName: "main.go", relativePath: "main.go" } as const;
  const handler = { kind: "Function", qualifiedName: "main.bulkHandler", relativePath: "main.go" } as const;
  repo.addNode(build.buildId, { id: nodeId({ workspaceId: ws, ...file }), ...file, location: span(1), attributes: { relativePath: "main.go" } });
  if (proven) {
    repo.addNode(build.buildId, {
      id: nodeId({ workspaceId: ws, ...handler }),
      ...handler,
      location: { relativePath: "main.go", startLine: 3, endLine: 8, sourceHash: "sha256:main-go" },
      attributes: { relativePath: "main.go" },
    });
  }
  for (let index = 0; index < HOSTILE_ENDPOINTS; index += 1) {
    const route = `/bulk/{p${String(index)}}`;
    const endpoint = { kind: "Endpoint", qualifiedName: `GET ${route}`, relativePath: "main.go" } as const;
    const endpointId = nodeId({ workspaceId: ws, ...endpoint });
    repo.addNode(build.buildId, {
      id: endpointId,
      ...endpoint,
      location: span(10 + index),
      attributes: { method: "GET", path: route, relativePath: "main.go" },
    });
    if (!proven) continue;
    const evidence: Evidence = {
      id: evidenceId({
        workspaceId: ws,
        kind: "route-registration",
        analyzerId: "go",
        analyzerVersion: "0",
        rationale: "route",
        span: span(10 + index),
      }),
      kind: "route-registration",
      span: span(10 + index),
      analyzerId: "go",
      analyzerVersion: "0",
      rationale: "route",
    };
    repo.addEvidence(build.buildId, evidence);
    repo.addEdge(
      build.buildId,
      createEdge({
        workspaceId: ws,
        kind: "ROUTES_TO",
        from: endpointId,
        to: nodeId({ workspaceId: ws, ...handler }),
        resolution: "verified",
        evidenceIds: [evidence.id],
      }),
    );
  }
  repo.publish(build.buildId, "ready", FIXED_NOW);
}

describe("detect_contract_drift — a hostile snapshot stays bounded", { timeout: 180_000 }, () => {
  for (const proven of [false, true]) {
    it(`20,000+ ${proven ? "proven" : "unproven"} registrations in one file against many operations: cut, reported, quick, and small`, async () => {
      const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-drift-hostile-")));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      writeFileSync(path.join(root, "base.yaml"), hostileSpec("v1", false));
      writeFileSync(path.join(root, "target.yaml"), hostileSpec("v2", true));
      const context = makeContext(root, false);
      publishHostileRegistrations(context, root, proven);
      const client = await connect(context);

      const started = Date.now();
      const { data, warnings } = await drift(client, { base: ["base.yaml"], target: ["target.yaml"] });
      const elapsedMs = Date.now() - started;

      const impacted = data["impactedEdges"] as ImpactedEdge[];
      expect(impacted.length).toBeGreaterThan(0);
      // Each side keeps at most DEFAULT_CONTRACT_INDEX_LIMITS.maxEdges edges; unbounded it would be
      // 20,500 registrations x 40 operations = 820,000 edges per side.
      expect(impacted.length).toBeLessThanOrEqual(2 * DEFAULT_CONTRACT_INDEX_LIMITS.maxEdges);
      // Every registration sits in one symbol, so one edge would carry ~20,000 spans: it keeps at most
      // 5 code spans plus the spec span, and the response stays small whatever the fan-in.
      expect(Math.max(...impacted.map((edge) => edge.evidence.length))).toBeLessThanOrEqual(6);
      expect(JSON.stringify(data).length).toBeLessThan(300_000);
      expect(warnings.some((warning) => warning.startsWith("anchor matching was cut at"))).toBe(true);
      const note = warnings.find((warning) => warning.startsWith("anchors:")) as string;
      expect(note).toContain("the indexed list was cut at 20000 anchors");
      expect(elapsedMs).toBeLessThan(60_000);
    });
  }
});

/* ------------------------------------------------------------------ */
/* snapshotEndpointAnchors — the pure part                              */
/* ------------------------------------------------------------------ */

const SPAN_HASH = "sha256:file";
/** What the drift tool passes when `anchorFiles` found nothing: the whole anchor cap. */
const BUDGET = DEFAULT_CONTRACT_INDEX_LIMITS.maxAnchors;

function node(kind: GraphNode["kind"], qualifiedName: string, relativePath: string, attributes: Record<string, unknown> = {}, lines = [1, 1]): GraphNode {
  return {
    id: `${kind}|${qualifiedName}|${relativePath}`,
    kind,
    qualifiedName,
    location: { relativePath, startLine: lines[0] as number, endLine: lines[1] as number, sourceHash: SPAN_HASH },
    attributes: { ...attributes, relativePath },
  };
}

function routesTo(from: GraphNode, to: GraphNode, line: number, resolution: GraphEdge["resolution"] = "verified"): { edge: GraphEdge; evidence: Evidence } {
  const evidence: Evidence = {
    id: `ev|${from.id}|${to.id}`,
    kind: "route-attribute",
    span: { relativePath: from.location?.relativePath ?? "", startLine: line, endLine: line, sourceHash: SPAN_HASH },
    analyzerId: "test",
    analyzerVersion: "0",
    rationale: "route",
  };
  return {
    edge: { id: `edge|${from.id}|${to.id}`, from: from.id, to: to.id, kind: "ROUTES_TO", resolution, evidenceIds: [evidence.id] },
    evidence,
  };
}

function graphOf(parts: ReadonlyArray<GraphNode | { edge: GraphEdge; evidence: Evidence }>) {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const evidence: Evidence[] = [];
  for (const part of parts) {
    if ("edge" in part) {
      edges.push(part.edge);
      evidence.push(part.evidence);
    } else {
      nodes.push(part);
    }
  }
  return { nodes, edges, evidence };
}

describe("snapshotEndpointAnchors", () => {
  const file = node("File", "src/Orders.cs", "src/Orders.cs");
  const handler = node("Method", "Orders.Controller.Update", "src/Orders.cs", {}, [10, 20]);
  const endpoint = node("Endpoint", "POST /api/orders/{id}", "src/Orders.cs", { method: "POST", path: "/api/orders/{id}" });

  it("turns an Endpoint with a verified ROUTES_TO handler into an endpoint anchor at the registration line", () => {
    const result = snapshotEndpointAnchors(graphOf([file, handler, endpoint, routesTo(endpoint, handler, 11)]), [], BUDGET);
    expect(result.truncated).toBe(false);
    expect(result.anchors).toEqual([
      {
        anchorKind: "endpoint",
        symbol: "Orders.Controller.Update (src/Orders.cs)",
        method: "POST",
        route: "/api/orders/{id}",
        evidence: { relativePath: "src/Orders.cs", startLine: 11, endLine: 11 },
      },
    ]);
  });

  it("skips registrations in test files", () => {
    const testFile = node("File", "src/Orders.Tests.cs", "src/Orders.Tests.cs");
    const testHandler = node("Method", "Orders.Tests.Update", "src/Orders.Tests.cs", {}, [10, 20]);
    const testEndpoint = node("Endpoint", "POST /t", "src/Orders.Tests.cs", { method: "POST", path: "/t" });
    const result = snapshotEndpointAnchors(
      graphOf([file, handler, testFile, testHandler, testEndpoint, routesTo(testEndpoint, testHandler, 11)]),
      [],
      BUDGET,
    );
    expect(result.anchors).toEqual([]);
    expect(result.unproven).toEqual([]);
  });

  it("a TypeScript Endpoint no framework linker identified is unproven, even with a verified Function link", () => {
    const tsFile = node("File", "src/client.ts", "src/client.ts");
    const tsHandler = node("Function", "renderOrders", "src/client.ts", {}, [2, 2]);
    const call = { ...node("Endpoint", "GET /api/orders", "src/client.ts", { method: "GET", path: "/api/orders" }, [4, 4]), language: "typescript" };
    const result = snapshotEndpointAnchors(graphOf([tsFile, tsHandler, call, routesTo(call, tsHandler, 4)]), [], BUDGET);
    expect(result.anchors).toEqual([]);
    expect(result.unproven.map((anchor) => `${anchor.method} ${anchor.route} ${anchor.symbol}`)).toEqual(["GET /api/orders src/client.ts"]);
  });

  it.each(["express", "nextjs"])("a TypeScript Endpoint the %s linker identified keeps its proven handler", (framework) => {
    const tsFile = node("File", "src/users.ts", "src/users.ts");
    const tsHandler = node("Function", "listUsersHandler", "src/users.ts", {}, [2, 2]);
    const route = { ...node("Endpoint", "GET /api/users", "src/users.ts", { method: "GET", path: "/api/users", framework }, [4, 4]), language: "typescript" };
    const result = snapshotEndpointAnchors(graphOf([tsFile, tsHandler, route, routesTo(route, tsHandler, 4)]), [], BUDGET);
    expect(result.unproven).toEqual([]);
    expect(result.anchors.map((anchor) => anchor.symbol)).toEqual(["listUsersHandler (src/users.ts)"]);
  });

  it("does not count an over-long registration the line scanner already read; counts it once otherwise", () => {
    const route = `/bulk/{${"a".repeat(3_000)}}`;
    const long = node("Endpoint", "GET /long", "src/Orders.cs", { method: "GET", path: route });
    const graph = graphOf([file, handler, long, routesTo(long, handler, 12)]);
    const scannedLine: ServiceAnchor = { anchorKind: "endpoint", symbol: "Orders", method: "GET", route, evidence: { relativePath: "src/Orders.cs", startLine: 12, endLine: 12 } };
    expect(snapshotEndpointAnchors(graph, [scannedLine], BUDGET).skippedRoutes).toBe(0);
    expect(snapshotEndpointAnchors(graph, [], BUDGET).skippedRoutes).toBe(1);
  });

  it("an Endpoint without a ROUTES_TO link sits at its own location, as an unproven registration", () => {
    const loose = node("Endpoint", "GET /loose", "src/Orders.cs", { method: "GET", path: "/loose" }, [12, 12]);
    const result = snapshotEndpointAnchors(graphOf([file, handler, loose]), [], BUDGET);
    expect(result.anchors).toEqual([]);
    expect(result.unproven).toEqual([
      {
        anchorKind: "endpoint",
        symbol: "Orders.Controller.Update (src/Orders.cs)",
        method: "GET",
        route: "/loose",
        evidence: { relativePath: "src/Orders.cs", startLine: 12, endLine: 12 },
      },
    ]);
  });

  it("a registration whose ROUTES_TO leads to an external name is unproven (a client call looks like this)", () => {
    // An external name has no file: no location and no relativePath.
    const external: GraphNode = { id: "UnknownExternal|payload", kind: "UnknownExternal", qualifiedName: "payload", attributes: {} };
    const call = node("Endpoint", "POST /api/orders/{id}", "src/Orders.cs", { method: "POST", path: "/api/orders/{id}" });
    const result = snapshotEndpointAnchors(graphOf([file, handler, external, call, routesTo(call, external, 11)]), [], BUDGET);
    expect(result.anchors).toEqual([]);
    expect(result.unproven.map((anchor) => `${anchor.method} ${anchor.route} ${anchor.symbol}`)).toEqual([
      "POST /api/orders/{id} Orders.Controller.Update (src/Orders.cs)",
    ]);
  });

  it("does not trust a handler that is only heuristic: the symbol around the registration line is used", () => {
    const guessed = node("Method", "Orders.Controller.Get", "src/Orders.cs", {}, [22, 28]);
    const guess = node("Endpoint", "PUT /h", "src/Orders.cs", { method: "PUT", path: "/h" });
    const result = snapshotEndpointAnchors(
      graphOf([file, handler, guessed, guess, routesTo(guess, guessed, 12, "heuristic")]),
      [],
      BUDGET,
    );
    expect(result.anchors).toEqual([]);
    expect(result.unproven.map((anchor) => anchor.symbol)).toEqual(["Orders.Controller.Update (src/Orders.cs)"]);
  });

  it("does not repeat a registration the regex scan already found on the same line", () => {
    const scanned: ServiceAnchor[] = [
      {
        anchorKind: "endpoint",
        symbol: "orders",
        method: "POST",
        route: "/api/orders/{id}",
        evidence: { relativePath: "src/Orders.cs", startLine: 11, endLine: 11 },
      },
    ];
    const result = snapshotEndpointAnchors(graphOf([file, handler, endpoint, routesTo(endpoint, handler, 11)]), scanned, BUDGET);
    expect(result.anchors).toEqual([]);
    expect(result.unproven).toEqual([]);
  });

  it("bounds hostile snapshots: anchors are capped, the rest is reported as truncated", () => {
    const parts: Array<GraphNode | { edge: GraphEdge; evidence: Evidence }> = [file, handler];
    for (let index = 0; index < 30; index += 1) {
      const route = `/bulk/${String(index).padStart(2, "0")}`;
      const bulk = node("Endpoint", `GET ${route}`, "src/Orders.cs", { method: "GET", path: route });
      parts.push(bulk, routesTo(bulk, handler, 11 + index));
    }
    const first = snapshotEndpointAnchors(graphOf(parts), [], 10);
    expect(first.anchors).toHaveLength(10);
    expect(first.truncated).toBe(true);
    const reversed = snapshotEndpointAnchors(graphOf([...parts].reverse()), [], 10);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(first));
  });

  it("keeps the proven registrations first when the budget bites, like the index layer", () => {
    const parts: Array<GraphNode | { edge: GraphEdge; evidence: Evidence }> = [file, handler];
    // Unproven ones sit on earlier lines (canonical order puts them first), proven ones later.
    for (let index = 0; index < 3; index += 1) {
      parts.push(node("Endpoint", `GET /u/${String(index)}`, "src/Orders.cs", { method: "GET", path: `/u/${String(index)}` }, [2 + index, 2 + index]));
    }
    for (let index = 0; index < 3; index += 1) {
      const proven = node("Endpoint", `GET /p/${String(index)}`, "src/Orders.cs", { method: "GET", path: `/p/${String(index)}` });
      parts.push(proven, routesTo(proven, handler, 11 + index));
    }
    const found = snapshotEndpointAnchors(graphOf(parts), [], 4);
    expect(found.anchors.map((anchor) => anchor.route)).toEqual(["/p/0", "/p/1", "/p/2"]);
    expect(found.unproven.map((anchor) => anchor.route)).toEqual(["/u/0"]);
    expect(found.truncated).toBe(true);
  });

  it("skips a registration with an absurd route, counts it, and still reads the others", () => {
    const huge = `/bulk/{${"a".repeat(1_000_000)}}`;
    const long = node("Endpoint", "GET /long", "src/Orders.cs", { method: "GET", path: huge });
    const found = snapshotEndpointAnchors(graphOf([file, handler, long, routesTo(long, handler, 12), endpoint, routesTo(endpoint, handler, 11)]), [], BUDGET);
    expect(found.skippedRoutes).toBe(1);
    expect(found.anchors.map((anchor) => anchor.route)).toEqual(["/api/orders/{id}"]);
  });

  it("reads nothing but the nodes when the snapshot has no Endpoint", () => {
    let edgeReads = 0;
    let evidenceReads = 0;
    let nodeReads = 0;
    const counted = <T>(items: T[], bump: () => void): T[] =>
      new Proxy(items, {
        get(target, key, receiver) {
          if (key === Symbol.iterator) bump();
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
    const quiet = graphOf([file, handler, routesTo(node("Function", "x", "src/Orders.cs"), handler, 3)]);
    const found = snapshotEndpointAnchors(
      {
        nodes: counted(quiet.nodes, () => (nodeReads += 1)),
        edges: counted(quiet.edges, () => (edgeReads += 1)),
        evidence: counted(quiet.evidence, () => (evidenceReads += 1)),
      },
      [],
      BUDGET,
    );
    expect(found).toEqual({ anchors: [], unproven: [], truncated: false, skippedRoutes: 0 });
    expect(nodeReads).toBe(1);
    expect(edgeReads).toBe(0);
    expect(evidenceReads).toBe(0);
  });

  it("indexes only what the registrations need, and the result does not change with unrelated graph content", () => {
    const wanted = graphOf([file, handler, endpoint, routesTo(endpoint, handler, 11)]);
    const noise: Array<GraphNode | { edge: GraphEdge; evidence: Evidence }> = [];
    for (let index = 0; index < 200; index += 1) {
      const other = node("Function", `Other.Fn${String(index)}`, `src/Other${String(index)}.cs`, {}, [1, 9]);
      noise.push(node("File", `src/Other${String(index)}.cs`, `src/Other${String(index)}.cs`), other, routesTo(node("Function", `Caller${String(index)}`, "src/Orders.cs"), other, 3));
    }
    const noisy = graphOf([...noise, file, handler, endpoint, routesTo(endpoint, handler, 11)]);
    expect(JSON.stringify(snapshotEndpointAnchors(noisy, [], BUDGET))).toBe(JSON.stringify(snapshotEndpointAnchors(wanted, [], BUDGET)));
    // A ROUTES_TO edge whose source is not an Endpoint is not read as a registration.
    expect(snapshotEndpointAnchors(noisy, [], BUDGET).anchors).toHaveLength(1);
  });
});
