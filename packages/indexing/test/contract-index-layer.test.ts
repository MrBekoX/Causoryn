import { afterEach, describe, expect, it, vi } from "vitest";

import { snapshotCanonicalJson, type GraphEdge, type GraphNode, type SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";

import {
  GRAPHQL_SDL,
  MALFORMED_OPENAPI,
  createContractIndexService,
  createContractWorkspace,
  createEmptyWorkspace,
  type ContractWorkspace,
} from "./helpers/contract-workspace.js";

/**
 * WP7b / CD3: contract discovery runs inside every index run. These tests index real
 * workspaces (a copy of examples/fixture-contract-drift) through IndexService and read the
 * published snapshot: contract nodes, PRODUCES/CONSUMES edges with their labels, diagnostics,
 * determinism, incremental behaviour. Evidence: TŞ v2.1 §8 (invariants), §11, K-036 pattern.
 */

const CONTRACT_KINDS = new Set(["ApiContract", "EventContract", "SchemaContract"]);

const workspaces: ContractWorkspace[] = [];
function track(workspace: ContractWorkspace): ContractWorkspace {
  workspaces.push(workspace);
  return workspace;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const workspace of workspaces.splice(0)) workspace.dispose();
});

function graphOf(snapshot: SnapshotGraph): string {
  return JSON.stringify({ nodes: snapshot.nodes, edges: snapshot.edges, evidence: snapshot.evidence });
}

function contractNodes(snapshot: SnapshotGraph): GraphNode[] {
  return snapshot.nodes.filter((node) => CONTRACT_KINDS.has(node.kind));
}

function contractEdges(snapshot: SnapshotGraph): GraphEdge[] {
  return snapshot.edges.filter((edge) => edge.kind === "PRODUCES_CONTRACT" || edge.kind === "CONSUMES_CONTRACT");
}

function nodeNamed(snapshot: SnapshotGraph, qualifiedName: string, kind?: string): GraphNode {
  const node = snapshot.nodes.find(
    (entry) => entry.qualifiedName === qualifiedName && (kind === undefined || entry.kind === kind),
  );
  expect(node, `node ${qualifiedName}`).toBeDefined();
  return node as GraphNode;
}

function edgeBetween(snapshot: SnapshotGraph, fromName: string, toName: string): GraphEdge {
  const edge = contractEdges(snapshot).find((entry) => {
    const from = snapshot.nodes.find((node) => node.id === entry.from);
    const to = snapshot.nodes.find((node) => node.id === entry.to);
    return from?.qualifiedName === fromName && to?.qualifiedName === toName;
  });
  expect(edge, `edge ${fromName} -> ${toName}`).toBeDefined();
  return edge as GraphEdge;
}

describe("index-time contract discovery — full runs", () => {
  it("publishes contract nodes and labelled PRODUCES/CONSUMES edges for every spec format", async () => {
    const workspace = track(createContractWorkspace());
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(result.published).toBe(true);
    const snapshot = result.snapshot;

    const bySource = new Map<string, number>();
    for (const node of contractNodes(snapshot)) {
      const sourceKind = String(node.attributes["sourceKind"]);
      bySource.set(sourceKind, (bySource.get(sourceKind) ?? 0) + 1);
      // A contract node is anchored on its spec file with the inventory hash.
      expect(node.location?.relativePath).toBe(node.attributes["relativePath"]);
      expect(node.location?.sourceHash).toMatch(/^[0-9a-f]{64}$/u);
    }
    for (const sourceKind of ["openapi", "asyncapi", "sql", "json-schema", "protobuf", "graphql"]) {
      expect(bySource.get(sourceKind) ?? 0, sourceKind).toBeGreaterThan(0);
    }

    const route = edgeBetween(snapshot, "registerOrdersApi", "createOrder");
    expect(route.kind).toBe("PRODUCES_CONTRACT");
    expect(route.resolution).toBe("verified");
    expect(route.evidenceIds.length).toBe(2);
    expect(edgeBetween(snapshot, "registerOrdersApi", "order-created-v1#publish").resolution).toBe("verified");
    expect(edgeBetween(snapshot, "registerOrdersApi", "billing.invoice-created#subscribe").kind).toBe(
      "CONSUMES_CONTRACT",
    );
    const insert = edgeBetween(snapshot, "OrderRepository.insert", "table:orders");
    expect(insert.kind).toBe("CONSUMES_CONTRACT");
    expect(insert.resolution).toBe("verified");
    expect(edgeBetween(snapshot, "BillingService.totalFor", "table:orders").resolution).toBe("heuristic");

    // Evidence ids resolve to snapshot evidence with relative spans only.
    const evidenceById = new Map(snapshot.evidence.map((entry) => [entry.id, entry]));
    for (const edge of contractEdges(snapshot)) {
      for (const id of edge.evidenceIds) {
        const evidence = evidenceById.get(id);
        expect(evidence?.kind).toBe("contract-match");
        expect(evidence?.span?.relativePath).not.toMatch(/^([A-Za-z]:|\/)/u);
      }
    }
    // Every edge endpoint is a node of the snapshot (no dangling edge).
    const ids = new Set(snapshot.nodes.map((node) => node.id));
    for (const edge of contractEdges(snapshot)) {
      expect(ids.has(edge.from) && ids.has(edge.to)).toBe(true);
    }
  });

  it("records the contract layer in the analyzer fingerprint", async () => {
    const workspace = track(createContractWorkspace());
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(result.snapshot.meta.analyzerFingerprint).toMatch(/\|derive=[a-z0-9+]*contracts1[a-z0-9+]*$/u);
    expect(result.snapshot.meta.analyzerFingerprint.startsWith("fp4|")).toBe(true);
  });

  it("the synchronous run publishes the same contract facts as the asynchronous run", async () => {
    const workspace = track(createContractWorkspace());
    const asyncResult = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const syncResult = createContractIndexService(workspace.root).runIndex(workspace.root);
    const facts = (snapshot: SnapshotGraph): string =>
      JSON.stringify({
        nodes: contractNodes(snapshot).map((node) => node.id),
        edges: contractEdges(snapshot).map((edge) => [edge.id, edge.resolution]),
      });
    expect(contractNodes(syncResult.snapshot).length).toBeGreaterThan(0);
    expect(facts(syncResult.snapshot)).toBe(facts(asyncResult.snapshot));
  });

  it("is deterministic: the same workspace indexed twice, and two copies of it, publish the same graph", async () => {
    const first = track(createContractWorkspace());
    const second = track(createContractWorkspace());
    const a = await createContractIndexService(first.root).runIndexAsync(first.root);
    const again = await createContractIndexService(first.root).runIndexAsync(first.root);
    const b = await createContractIndexService(second.root).runIndexAsync(second.root);
    // Same root, fresh store: the whole snapshot (including its id) is identical.
    expect(again.snapshotId).toBe(a.snapshotId);
    expect(snapshotCanonicalJson(again.snapshot)).toBe(snapshotCanonicalJson(a.snapshot));
    // Another root: the snapshot id differs (the config hash covers the root), the graph does not.
    expect(contractNodes(b.snapshot).length).toBeGreaterThan(0);
    expect(graphOf(b.snapshot)).toBe(graphOf(a.snapshot));
  });

  it("puts no absolute path into the snapshot, warnings or diagnostics", async () => {
    const workspace = track(createContractWorkspace());
    workspace.write("broken/openapi.yaml", MALFORMED_OPENAPI);
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const serialized = JSON.stringify({
      snapshot: snapshotCanonicalJson(result.snapshot),
      warnings: result.warnings,
      diagnostics: result.diagnostics,
    });
    const rootVariants = [workspace.root, workspace.root.replaceAll("\\", "/"), workspace.root.replaceAll("\\", "\\\\")];
    for (const variant of rootVariants) expect(serialized).not.toContain(variant);
  });

  it("does not index package.json, tsconfig or unrelated YAML as contract specs", async () => {
    const workspace = track(createEmptyWorkspace());
    workspace.write("package.json", '{ "name": "demo", "type": "module" }\n');
    workspace.write("tsconfig.json", '{ "compilerOptions": { "strict": true } }\n');
    workspace.write("ci/workflow.yml", "name: ci\non: push\n");
    workspace.write("src/a.ts", "export function a(): number { return 1; }\n");
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(contractNodes(result.snapshot)).toEqual([]);
    expect(result.diagnostics.filter((entry) => entry.code.startsWith("contracts/"))).toEqual([]);
  });
});

describe("index-time contract discovery — malformed specs", () => {
  it("turns a malformed spec into a diagnostic, keeps the other contracts and still publishes", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const workspace = track(createContractWorkspace());
    workspace.write("broken/openapi.yaml", MALFORMED_OPENAPI);

    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);

    expect(result.published).toBe(true);
    expect(result.state).toBe("partial");
    const broken = result.diagnostics.filter((entry) => entry.relativePath === "broken/openapi.yaml");
    expect(broken.map((entry) => entry.code)).toEqual(["contracts/spec-yaml-invalid"]);
    expect(broken[0]?.message).toMatch(/^The spec file could not be parsed/u);
    expect(nodeNamed(result.snapshot, "createOrder", "ApiContract")).toBeDefined();
    // Raw detail goes to stderr only, never to stdout (stdout is the MCP channel).
    expect(stderr.mock.calls.some((call) => String(call[0]).includes("broken/openapi.yaml"))).toBe(true);
    expect(stdout).not.toHaveBeenCalled();
  });
});

describe("index-time contract discovery — workspaces without language sources", () => {
  it("indexes the contracts of a spec-only workspace (no language file) as a partial snapshot", async () => {
    const workspace = track(createEmptyWorkspace());
    workspace.write("openapi.yaml", "openapi: 3.1.0\ninfo:\n  title: t\n  version: 1.0.0\npaths:\n  /ping:\n    get:\n      operationId: ping\n      responses:\n        \"200\": { description: ok }\n");
    workspace.write("db/001.sql", "CREATE TABLE ping (id INTEGER NOT NULL);\n");
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(result.published).toBe(true);
    expect(result.state).toBe("partial");
    expect(contractNodes(result.snapshot).map((node) => node.qualifiedName).sort()).toEqual(["ping", "table:ping"]);
    expect(contractEdges(result.snapshot)).toEqual([]);
  });
});

describe("index-time contract discovery — incremental runs", () => {
  it("republishes when only a spec file changes, and equals a fresh full run of the same content", async () => {
    const workspace = track(createContractWorkspace());
    const repository = new InMemoryGraphRepository();
    const service = createContractIndexService(workspace.root, repository);
    const first = await service.runIndexAsync(workspace.root);
    const unchanged = await service.runIncrementalIndexAsync(workspace.root);
    expect(unchanged.outcome).toBe("unchanged");
    expect(unchanged.snapshotId).toBe(first.snapshotId);

    workspace.write("db/003_add_invoices.sql", "CREATE TABLE invoices (id INTEGER NOT NULL);\n");
    const incremental = await service.runIncrementalIndexAsync(workspace.root, ["db/003_add_invoices.sql"]);
    expect(incremental.outcome).toBe("published");
    expect(incremental.snapshotId).not.toBe(first.snapshotId);
    expect(nodeNamed(incremental.snapshot, "table:invoices", "SchemaContract")).toBeDefined();

    const fresh = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    // The incremental graph is the graph a fresh full run publishes (the snapshot ids differ
    // only by the revision sequence of the store).
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
  });

  it("drops a contract when its spec file is deleted", async () => {
    const workspace = track(createContractWorkspace());
    const repository = new InMemoryGraphRepository();
    const service = createContractIndexService(workspace.root, repository);
    const first = await service.runIndexAsync(workspace.root);
    expect(contractNodes(first.snapshot).some((node) => node.qualifiedName === "order-created-v1#publish")).toBe(true);

    workspace.remove("asyncapi.yaml");
    const next = await service.runIncrementalIndexAsync(workspace.root, ["asyncapi.yaml"]);
    expect(next.outcome).toBe("published");
    expect(contractNodes(next.snapshot).some((node) => node.qualifiedName === "order-created-v1#publish")).toBe(false);
  });

  it("the synchronous incremental run also republishes after a spec-only change", () => {
    const workspace = track(createContractWorkspace());
    const repository = new InMemoryGraphRepository();
    const service = createContractIndexService(workspace.root, repository);
    service.runIndex(workspace.root);
    workspace.write("api/schema.graphql", `${GRAPHQL_SDL}\ntype Invoice {\n  id: ID!\n}\n`);
    const next = service.runIncrementalIndex(workspace.root, ["api/schema.graphql"]);
    expect(next.published).toBe(true);
    expect(nodeNamed(next.snapshot, "Invoice", "SchemaContract")).toBeDefined();
  });

  it("keeps the contract edges when an unrelated TypeScript file changes", async () => {
    const workspace = track(createContractWorkspace());
    const repository = new InMemoryGraphRepository();
    const service = createContractIndexService(workspace.root, repository);
    await service.runIndexAsync(workspace.root);
    workspace.write("src/extra.ts", "export function extra(): number { return 2; }\n");
    const next = await service.runIncrementalIndexAsync(workspace.root, ["src/extra.ts"]);
    expect(edgeBetween(next.snapshot, "registerOrdersApi", "createOrder").resolution).toBe("verified");
    const fresh = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(graphOf(next.snapshot)).toBe(graphOf(fresh.snapshot));
  });
});
