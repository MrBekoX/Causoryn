import { afterEach, describe, expect, it } from "vitest";

import type { SnapshotGraph } from "@causoryn/domain";
import type { ContractIndexingPort } from "@causoryn/domain/ports";
import { InMemoryGraphRepository, traceBusinessFlow, type FlowTrace } from "@causoryn/graph";

import { createEmptyWorkspace, type ContractWorkspace } from "./helpers/contract-workspace.js";
import {
  GO,
  OPENAPI,
  createStubs,
  declaration,
  fileNode,
  goFacts,
  lineOf,
  ref,
  routesTo,
  serviceFor,
  sidecar,
  span,
  type FactsOf,
} from "./helpers/adapter-route-stubs.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * End to end through `traceBusinessFlow`: a route the C# or Go adapter registered is a
 * flow seed (`Endpoint`), reaches its handler over `ROUTES_TO`, and, since the contract layer now
 * links that handler to the spec operation, crosses into the `ApiContract` over `PRODUCES_CONTRACT`
 * with its own certainty. Without the adapter registrations the same chain stopped at the handler for every language the
 * line scanner cannot read.
 *
 * The control run strips the adapter registrations from what the layer hands to the port, which is
 * exactly what the layer did before it read them.
 */

const CHAIN_CSHARP = [
  "namespace Shop;",
  "public class OrdersController {",
  '  [HttpPut("/api/orders/{id}")]',
  "  public void Update(int id) { _svc.Save(id); }",
  "}",
  "public class OrderService {",
  "  public void Save(int id) { }",
  "}",
  "",
].join("\n");

/** Controller method that calls a service method: the C# half of the chain. */
const chainFacts: FactsOf = (path, content, hash) => {
  const endpoint = ref("Endpoint", "PUT /api/orders/{id}", path);
  const update = declaration("Method", "Shop.OrdersController.Update", path, "csharp", hash, lineOf(content, "void Update"));
  const save = declaration("Method", "Shop.OrderService.Save", path, "csharp", hash, lineOf(content, "void Save"));
  const putLine = lineOf(content, "HttpPut");
  return {
    nodes: [
      fileNode(path, "csharp"),
      update,
      save,
      {
        kind: "Endpoint",
        qualifiedName: endpoint.qualifiedName,
        language: "csharp",
        relativePath: path,
        attributes: { method: "PUT", path: "/api/orders/{id}" },
        location: span(path, putLine, hash),
      },
    ],
    edges: [
      routesTo(endpoint, ref("Method", update.qualifiedName, path), "route-attribute", span(path, putLine, hash)),
      {
        kind: "CALLS",
        from: ref("Method", update.qualifiedName, path),
        to: ref("Method", save.qualifiedName, path),
        resolution: "verified",
        evidence: [
          {
            kind: "call-site",
            span: span(path, lineOf(content, "_svc.Save"), hash),
            analyzerId: "stub-adapter",
            analyzerVersion: "0.0.1",
            rationale: "CALLS: the controller calls the service method.",
          },
        ],
      },
    ],
  };
};

const workspaces: ContractWorkspace[] = [];
afterEach(() => {
  for (const workspace of workspaces.splice(0)) workspace.dispose();
});

function chainWorkspace(): ContractWorkspace {
  const workspace = createEmptyWorkspace("causoryn-endpoint-flow-");
  workspaces.push(workspace);
  workspace.write("openapi.yaml", OPENAPI);
  workspace.write("src/Orders.cs", CHAIN_CSHARP);
  workspace.write("src/server.go", GO);
  return workspace;
}

/** What the layer handed to the port before it read the adapter registrations: the line scanner's anchors only. */
function withoutAdapterEndpoints(): ContractIndexingPort {
  const real = createTestIndexingAdapters().contracts;
  return {
    analyzerId: real.analyzerId,
    version: real.version,
    indexContracts: (input) => real.indexContracts({ ...input, endpoints: [] }),
  };
}

async function indexChain(contracts?: ContractIndexingPort): Promise<SnapshotGraph> {
  const workspace = chainWorkspace();
  const stubs = { ...createStubs(), csharp: sidecar(chainFacts), go: sidecar(goFacts) };
  const result = await serviceFor(workspace.root, stubs, new InMemoryGraphRepository(), contracts).runIndexAsync(workspace.root);
  expect(result.published).toBe(true);
  return result.snapshot;
}

function edgeKindsOf(flow: FlowTrace): string[] {
  return flow.segments.flatMap((segment) => (segment.edge === null ? [] : [segment.edge.kind]));
}

function flowTo(flows: readonly FlowTrace[], reached: string): FlowTrace | undefined {
  return flows.find((flow) => flow.segments.some((segment) => segment.to?.qualifiedName === reached));
}

describe("business flow across an adapter-registered route", () => {
  it("a C# route reaches its handler, the service it calls and the spec operation it implements", async () => {
    const snapshot = await indexChain();
    const trace = traceBusinessFlow(snapshot, { flowSeed: "PUT /api/orders/{id}" });
    expect(trace.unresolvedSeed).toBeNull();
    expect(trace.seed?.kind).toBe("Endpoint");

    const toContract = flowTo(trace.flows, "updateOrder");
    expect(toContract, "a flow that reaches the updateOrder contract").toBeDefined();
    const flow = toContract as FlowTrace;
    expect(edgeKindsOf(flow).slice(0, 2)).toEqual(["ROUTES_TO", "PRODUCES_CONTRACT"]);
    const [route, produce] = flow.segments as [FlowTrace["segments"][number], FlowTrace["segments"][number]];
    expect(route.to?.qualifiedName).toBe("Shop.OrdersController.Update");
    expect(route.certainty).toBe("verified");
    expect(produce.from.qualifiedName).toBe("Shop.OrdersController.Update");
    expect(produce.to?.kind).toBe("ApiContract");
    expect(produce.certainty).toBe("verified");
    expect(produce.resolution).toBe("verified");
    // The contract edge brings its own evidence into the flow: the registration and the spec span.
    expect(produce.edge?.evidenceIds.length).toBe(2);

    // The service half of the same handler is still on its own flow.
    const toService = flowTo(trace.flows, "Shop.OrderService.Save");
    expect(toService).toBeDefined();
    expect(edgeKindsOf(toService as FlowTrace)).toEqual(["ROUTES_TO", "CALLS"]);
  });

  it("a Go route without a method crosses into the spec operation only as a heuristic link", async () => {
    const snapshot = await indexChain();
    const trace = traceBusinessFlow(snapshot, { flowSeed: "* /health" });
    expect(trace.unresolvedSeed).toBeNull();
    const flow = flowTo(trace.flows, "getHealth");
    expect(flow, "a flow that reaches the getHealth contract").toBeDefined();
    const [route, produce] = (flow as FlowTrace).segments as [FlowTrace["segments"][number], FlowTrace["segments"][number]];
    expect(route.edge?.kind).toBe("ROUTES_TO");
    expect(route.certainty).toBe("verified");
    expect(produce.edge?.kind).toBe("PRODUCES_CONTRACT");
    expect(produce.resolution).toBe("heuristic");
    expect(produce.certainty).toBe("heuristic");
    // The weakest segment decides the flow: it is never claimed verified end to end.
    expect((flow as FlowTrace).certainty).not.toBe("verified");
  });

  it("control: without the adapter registrations (the layer before it read them) the same flow ends at the handler", async () => {
    const snapshot = await indexChain(withoutAdapterEndpoints());
    const trace = traceBusinessFlow(snapshot, { flowSeed: "PUT /api/orders/{id}" });
    expect(trace.seed?.kind).toBe("Endpoint");
    expect(flowTo(trace.flows, "updateOrder")).toBeUndefined();
    expect(trace.flows.flatMap(edgeKindsOf)).not.toContain("PRODUCES_CONTRACT");
    // The ROUTES_TO and CALLS part of the chain is unchanged by the layer.
    expect(edgeKindsOf(flowTo(trace.flows, "Shop.OrderService.Save") as FlowTrace)).toEqual(["ROUTES_TO", "CALLS"]);
  });
});
