import { afterEach, describe, expect, it } from "vitest";

import {
  createEdge,
  nodeId,
  snapshotCanonicalJson,
  type EdgeKind,
  type GraphEdge,
  type GraphNode,
  type NodeKind,
  type Resolution,
  type SnapshotGraph,
} from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";

import { ModuleLayerCollector } from "../src/module-layer.js";
import {
  createContractIndexService,
  createContractWorkspace,
  type ContractWorkspace,
} from "./helpers/contract-workspace.js";
import { moduleLayerOf } from "./helpers/module-layer-view.js";

/**
 * The contract layer and the Package/Module layer in the same run (WP7 integration).
 *
 * The order is fixed: the language adapters, then the contract layer, and the Package/Module layer
 * LAST, because it derives from the final graph. A module dependency is folded from code edges
 * only (IMPORTS, CALLS); a contract is never a module member and never an end of a module
 * dependency, so the layer reads the same with and without the contract layer next to it.
 */

const CONTRACT_KINDS: ReadonlySet<string> = new Set(["ApiContract", "EventContract", "SchemaContract"]);
const LAYER_KINDS: ReadonlySet<string> = new Set(["Package", "Module"]);

const workspaces: ContractWorkspace[] = [];
function track(workspace: ContractWorkspace): ContractWorkspace {
  workspaces.push(workspace);
  return workspace;
}
afterEach(() => {
  for (const workspace of workspaces.splice(0)) workspace.dispose();
});

/** The contract-drift workspace plus a root file, so the directory of its OpenAPI specs is a module. */
function createLayeredWorkspace(): ContractWorkspace {
  const workspace = track(createContractWorkspace("causoryn-layers-"));
  workspace.write("package.json", '{"name":"layers-demo"}\n');
  workspace.write("index.ts", "export const rootMarker = 1;\n");
  return workspace;
}

/** The node kinds in the order a run writes them to the repository. */
class RecordingRepository extends InMemoryGraphRepository {
  readonly writes: string[] = [];

  override addNode(buildId: string, node: GraphNode): void {
    this.writes.push(node.kind);
    super.addNode(buildId, node);
  }
}

function nodesOfKinds(snapshot: SnapshotGraph, kinds: ReadonlySet<string>): GraphNode[] {
  return snapshot.nodes.filter((node) => kinds.has(node.kind));
}

function lastIndexWhere(values: readonly string[], predicate: (value: string) => boolean): number {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (predicate(values[index] as string)) return index;
  }
  return -1;
}

function expectContractBeforeModule(writes: readonly string[]): void {
  const lastContract = lastIndexWhere(writes, (kind) => CONTRACT_KINDS.has(kind));
  const firstLayer = writes.findIndex((kind) => LAYER_KINDS.has(kind));
  expect(lastContract, "the run writes contract nodes").toBeGreaterThanOrEqual(0);
  expect(firstLayer, "the run writes layer nodes").toBeGreaterThanOrEqual(0);
  expect(lastContract).toBeLessThan(firstLayer);
  // The adapters' own nodes (File, Function, ...) all precede the layer too.
  const lastOther = lastIndexWhere(writes, (kind) => !LAYER_KINDS.has(kind));
  expect(lastOther).toBeLessThan(firstLayer);
}

describe("run order: language adapters, then contract layer, then Package/Module layer", () => {
  it("full asynchronous run", async () => {
    const workspace = createLayeredWorkspace();
    const repository = new RecordingRepository();
    await createContractIndexService(workspace.root, repository).runIndexAsync(workspace.root);
    expectContractBeforeModule(repository.writes);
  });

  it("full synchronous run", () => {
    const workspace = createLayeredWorkspace();
    const repository = new RecordingRepository();
    createContractIndexService(workspace.root, repository).runIndex(workspace.root);
    expectContractBeforeModule(repository.writes);
  });

  it("asynchronous incremental run", async () => {
    const workspace = createLayeredWorkspace();
    const repository = new RecordingRepository();
    const service = createContractIndexService(workspace.root, repository);
    await service.runIndexAsync(workspace.root);
    repository.writes.length = 0;
    workspace.write("db/003_add_invoices.sql", "CREATE TABLE invoices (id INTEGER NOT NULL);\n");
    const next = await service.runIncrementalIndexAsync(workspace.root, ["db/003_add_invoices.sql"]);
    expect(next.outcome).toBe("published");
    expectContractBeforeModule(repository.writes);
  });

  it("synchronous (TypeScript) incremental run", () => {
    const workspace = createLayeredWorkspace();
    const repository = new RecordingRepository();
    const service = createContractIndexService(workspace.root, repository);
    service.runIndex(workspace.root);
    repository.writes.length = 0;
    workspace.write("db/003_add_invoices.sql", "CREATE TABLE invoices (id INTEGER NOT NULL);\n");
    const next = service.runIncrementalIndex(workspace.root, ["db/003_add_invoices.sql"]);
    expect(next.published).toBe(true);
    expectContractBeforeModule(repository.writes);
  });
});

describe("a workspace with no language source: contracts, no module layer", () => {
  it("publishes the contracts of its specs and no Package/Module node (full asynchronous run)", async () => {
    const workspace = track(createContractWorkspace("causoryn-layers-specs-"));
    for (const relativePath of ["src/repositories/order-repository.ts", "src/services/billing-service.ts", "src/services/orders-service.ts"]) {
      workspace.remove(relativePath);
    }
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(result.published).toBe(true);
    expect(nodesOfKinds(result.snapshot, CONTRACT_KINDS).length).toBeGreaterThan(0);
    expect(nodesOfKinds(result.snapshot, LAYER_KINDS)).toEqual([]);
  });
});

describe("module dependencies fold code edges only", () => {
  it("two modules linked only by a matched contract pair get no DEPENDS_ON (end to end)", async () => {
    const workspace = createLayeredWorkspace();
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const snapshot = result.snapshot;
    const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));

    // The fixture links `src/services` (the routes it registers produce the OpenAPI contracts) and
    // `src/repositories` (it consumes the SQL table contract) to the same contracts, and no
    // source file imports or calls a file of the other module.
    const contractEdges = snapshot.edges.filter(
      (edge) => edge.kind === "PRODUCES_CONTRACT" || edge.kind === "CONSUMES_CONTRACT",
    );
    const touchedModules = new Set<string>();
    for (const edge of contractEdges) {
      const path = byId.get(edge.from)?.location?.relativePath;
      if (path !== undefined) touchedModules.add(path.slice(0, path.lastIndexOf("/")));
    }
    expect([...touchedModules].sort()).toEqual(["src/repositories", "src/services"]);
    const layer = moduleLayerOf(snapshot);
    expect(layer.modules).toEqual([".", "src/repositories", "src/services"]);
    // The OpenAPI specs sit in the workspace root, which IS a module here: a contract edge folded
    // as a code edge would create `src/services -> .`.
    expect(layer.dependsOn).toEqual([]);
    expect(snapshot.edges.some((edge) => edge.kind === "DEPENDS_ON")).toBe(false);
  });

  it("no edge of the layer touches a contract node, and no module contains one", async () => {
    const workspace = createLayeredWorkspace();
    const { snapshot } = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
    const contracts = nodesOfKinds(snapshot, CONTRACT_KINDS);
    expect(contracts.length).toBeGreaterThan(0);
    const contractIds = new Set(contracts.map((node) => node.id));

    for (const edge of snapshot.edges) {
      const from = byId.get(edge.from) as GraphNode;
      const to = byId.get(edge.to) as GraphNode;
      const isLayerEdge = LAYER_KINDS.has(from.kind) || LAYER_KINDS.has(to.kind);
      if (isLayerEdge) {
        expect(contractIds.has(edge.from) || contractIds.has(edge.to), `${edge.kind} ${from.kind} -> ${to.kind}`).toBe(false);
      }
      if (edge.kind === "CONTAINS" && from.kind === "Module") {
        expect(to.kind).toBe("File");
      }
      if (edge.kind === "CONTAINS" && from.kind === "Package") {
        expect(to.kind).toBe("Module");
      }
    }
    // A directory that holds only specs is no module (modules are directories of source files).
    const modules = moduleLayerOf(snapshot).modules;
    for (const specOnly of ["contracts", "db", "schemas", "api"]) expect(modules).not.toContain(specOnly);
    // Contract nodes stay in the graph, visible to every consumer.
    expect(contracts.every((node) => node.location !== undefined)).toBe(true);
  });

  it("the layer is the same with and without the contract layer next to it", async () => {
    const workspace = createLayeredWorkspace();
    const withContracts = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    for (const relativePath of [
      "openapi.yaml",
      "openapi-v2.yaml",
      "asyncapi.yaml",
      "contracts/order-created.proto",
      "db/001_create_orders.sql",
      "db/002_alter_orders.sql",
      "schemas/order-created.schema.json",
      "api/schema.graphql",
    ]) {
      workspace.remove(relativePath);
    }
    const withoutContracts = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(nodesOfKinds(withoutContracts.snapshot, CONTRACT_KINDS)).toEqual([]);
    expect(moduleLayerOf(withContracts.snapshot)).toEqual(moduleLayerOf(withoutContracts.snapshot));
  });
});

describe("ModuleLayerCollector ignores an edge that touches a contract node", () => {
  const WS = "ws-collector-contract";

  function node(kind: NodeKind, qualifiedName: string, relativePath: string): GraphNode {
    return {
      id: nodeId({ workspaceId: WS, kind, qualifiedName, relativePath }),
      kind,
      qualifiedName,
      location: { relativePath, startLine: 1, endLine: 1, sourceHash: `h:${relativePath}` },
      attributes: { relativePath },
    };
  }

  function edgeOf(kind: EdgeKind, from: GraphNode, to: GraphNode, resolution: Resolution = "verified"): GraphEdge {
    return createEdge({ workspaceId: WS, kind, from: from.id, to: to.id, resolution, evidenceIds: ["evidence:e"] });
  }

  const caller = node("File", "src/app/a.ts", "src/app/a.ts");
  const callee = node("File", "src/lib/b.ts", "src/lib/b.ts");
  /** A contract node sits at its spec file, here in a directory that is also a module. */
  const contract = node("ApiContract", "createOrder", "src/lib/openapi.yaml");

  function collectorWith(...edges: Array<[GraphEdge, GraphNode, GraphNode]>): ModuleLayerCollector {
    const collector = new ModuleLayerCollector();
    for (const file of [caller, callee]) {
      collector.observeNode(file);
      collector.observeInventoryEvidence(file.id, `inventory:${file.id}`);
    }
    collector.observeNode(contract);
    for (const [edge, from, to] of edges) collector.observeEdge(edge, from, to);
    return collector;
  }

  const dependencies = (collector: ModuleLayerCollector): string[] =>
    collector.derive([]).dependencies.map((dependency) => `${dependency.from} -> ${dependency.to}`);

  it("still folds an ordinary CALLS edge between two modules (the guard is not over-broad)", () => {
    expect(dependencies(collectorWith([edgeOf("CALLS", caller, callee), caller, callee]))).toEqual([
      "src/app -> src/lib",
    ]);
  });

  it.each(["CALLS", "IMPORTS"] as const)("%s into a contract node adds no dependency", (kind) => {
    expect(dependencies(collectorWith([edgeOf(kind, caller, contract), caller, contract]))).toEqual([]);
  });

  it.each(["CALLS", "IMPORTS"] as const)("%s out of a contract node adds no dependency", (kind) => {
    expect(dependencies(collectorWith([edgeOf(kind, contract, caller), contract, caller]))).toEqual([]);
  });

  it.each(["PRODUCES_CONTRACT", "CONSUMES_CONTRACT"] as const)(
    "%s is never a module dependency",
    (kind) => {
      expect(dependencies(collectorWith([edgeOf(kind, caller, contract), caller, contract]))).toEqual([]);
      // Even when both ends are source files (a producer and a consumer of the same contract).
      expect(dependencies(collectorWith([edgeOf(kind, caller, callee), caller, callee]))).toEqual([]);
    },
  );
});

describe("determinism of the combined layers", () => {
  it("two full runs of a workspace with specs and several packages publish byte-identical snapshots", async () => {
    const workspace = createLayeredWorkspace();
    workspace.write("packages/alpha/package.json", '{"name":"alpha"}\n');
    workspace.write("packages/alpha/src/a.ts", 'import { b } from "../../beta/src/b";\nexport const a = b + 1;\n');
    workspace.write("packages/beta/package.json", '{"name":"beta"}\n');
    workspace.write("packages/beta/src/b.ts", "export const b = 1;\n");
    workspace.write("packages/beta/openapi.yaml", "openapi: 3.1.0\ninfo:\n  title: beta\n  version: 1.0.0\npaths:\n  /beta:\n    get:\n      operationId: betaPing\n      responses:\n        \"200\": { description: ok }\n");

    const first = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const second = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(nodesOfKinds(first.snapshot, CONTRACT_KINDS).length).toBeGreaterThan(0);
    expect(moduleLayerOf(first.snapshot).packages).toEqual([".", "packages/alpha", "packages/beta"]);
    expect(moduleLayerOf(first.snapshot).dependsOn).toEqual(["packages/alpha/src -> packages/beta/src verified"]);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(snapshotCanonicalJson(second.snapshot)).toBe(snapshotCanonicalJson(first.snapshot));

    // The synchronous run publishes the same graph (its snapshot id may differ by revision).
    const sync = createContractIndexService(workspace.root).runIndex(workspace.root);
    expect(JSON.stringify({ n: sync.snapshot.nodes, e: sync.snapshot.edges, v: sync.snapshot.evidence })).toBe(
      JSON.stringify({ n: first.snapshot.nodes, e: first.snapshot.edges, v: first.snapshot.evidence }),
    );
  });
});
