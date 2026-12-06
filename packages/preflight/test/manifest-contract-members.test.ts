import { describe, expect, it } from "vitest";

import type { EdgeKind, NodeKind, SnapshotEdgeInput, SnapshotNodeInput } from "@causoryn/domain";

import { expandOwned } from "../src/contract-links.js";
import { buildPreflightManifest } from "../src/manifest.js";
import { edge, idOf, node, ref, snapshotFor } from "./helpers/contract-graph.js";

/**
 * Which members a Class/Interface/Type/Namespace target owns, per language.
 *
 * Each case is a synthetic snapshot modeled on what that language's analyzer REALLY emits
 * (read from the analyzers' sources, 2026-12-06): the containment edges, the node kinds and the
 * qualified-name shapes. The rule under test is the one the preflight core applies to all of
 * them: members through CONTAINS/DECLARES, at most four levels deep, wherever the member lives
 * (a Go method or a Rust impl block can sit in another file than its type).
 * No analyzer emits DECLARES today and none emits a Namespace node (C# folds the namespace into
 * the qualified name); both stay in the rule for a graph that does.
 */

const WS = "ws_preflight_members";
const SPEC = "api/openapi.yaml";

type Shape = readonly [kind: NodeKind, qualifiedName: string, relativePath: string];

function refOf([kind, qualifiedName, relativePath]: Shape) {
  return ref(kind, qualifiedName, relativePath);
}

function shapeId([kind, qualifiedName, relativePath]: Shape): string {
  return idOf(WS, kind, qualifiedName, relativePath);
}

function edgeOf(kind: EdgeKind, from: Shape, to: Shape): SnapshotEdgeInput {
  return edge(kind, refOf(from), refOf(to));
}

interface Scenario {
  /** Every code node of the language's shape. */
  readonly code: readonly Shape[];
  /** CONTAINS edges exactly as the analyzer emits them. */
  readonly contains: readonly (readonly [Shape, Shape])[];
  /** code node -> the contract it PRODUCES (contract name = the key). */
  readonly produces: Readonly<Record<string, Shape>>;
  readonly target: Shape;
}

/** Contract names the preflight lists for `scenario.target`. */
function contractsListed(scenario: Scenario): string[] {
  const names = Object.keys(scenario.produces);
  const nodes: SnapshotNodeInput[] = [
    ...names.map((name) => node("ApiContract", name, SPEC)),
    ...scenario.code.map(([kind, qualifiedName, relativePath]) => node(kind, qualifiedName, relativePath)),
  ];
  const edges: SnapshotEdgeInput[] = [
    ...scenario.contains.map(([from, to]) => edgeOf("CONTAINS", from, to)),
    ...Object.entries(scenario.produces).map(([name, from]) => ({
      ...edgeOf("PRODUCES_CONTRACT", from, from),
      to: { kind: "ApiContract" as const, qualifiedName: name, relativePath: SPEC },
    })),
  ];
  const snapshot = snapshotFor(WS, "members", { nodes, edges });
  const manifest = buildPreflightManifest(snapshot, {
    intent: "change the owner",
    targetSymbols: [shapeId(scenario.target)],
  });
  return manifest.contractChecks.map((check) => check.contractName ?? "").sort();
}

describe("owned members per analyzer shape", () => {
  it("TypeScript: File -> Class -> Method, File -> Interface -> Method (kind Method, name Owner.member)", () => {
    const file: Shape = ["File", "src/orders.ts", "src/orders.ts"];
    const cls: Shape = ["Class", "OrdersService", "src/orders.ts"];
    const create: Shape = ["Method", "OrdersService.create", "src/orders.ts"];
    const iface: Shape = ["Interface", "IOrders", "src/orders.ts"];
    const sig: Shape = ["Method", "IOrders.create", "src/orders.ts"];
    const free: Shape = ["Function", "helper", "src/orders.ts"];
    const base = {
      code: [file, cls, create, iface, sig, free],
      contains: [
        [file, cls],
        [cls, create],
        [file, iface],
        [iface, sig],
        [file, free],
      ] as const,
      produces: { createOrder: create, listOrders: sig, helperOp: free },
    };
    expect(contractsListed({ ...base, target: cls })).toEqual(["createOrder"]);
    expect(contractsListed({ ...base, target: iface })).toEqual(["listOrders"]);
    // A File target owns everything located in the file.
    expect(contractsListed({ ...base, target: file })).toEqual(["createOrder", "helperOp", "listOrders"]);
  });

  it("C#: namespaces are folded into the name; File -> Class/Type -> Method; a nested type hangs from the File", () => {
    const file: Shape = ["File", "Orders/OrdersController.cs", "Orders/OrdersController.cs"];
    const ctrl: Shape = ["Class", "Orders.Api.OrdersController", "Orders/OrdersController.cs"];
    const post: Shape = ["Method", "Orders.Api.OrdersController.Create", "Orders/OrdersController.cs"];
    const prop: Shape = ["Method", "Orders.Api.OrdersController.Total", "Orders/OrdersController.cs"];
    const inner: Shape = ["Class", "Orders.Api.Inner", "Orders/OrdersController.cs"];
    const innerM: Shape = ["Method", "Orders.Api.Inner.Run", "Orders/OrdersController.cs"];
    const record: Shape = ["Type", "Orders.Api.OrderRecord", "Orders/OrdersController.cs"];
    const recordM: Shape = ["Method", "Orders.Api.OrderRecord.Validate", "Orders/OrdersController.cs"];
    const base = {
      code: [file, ctrl, post, prop, inner, innerM, record, recordM],
      contains: [
        [file, ctrl],
        [ctrl, post],
        [ctrl, prop],
        [file, inner], // a nested type is registered under the File, not under its owner
        [inner, innerM],
        [file, record],
        [record, recordM],
      ] as const,
      produces: { createOrder: post, getTotal: prop, innerOp: innerM, validateOp: recordM },
    };
    // The members of the controller (method + property accessor), NOT the nested type's.
    expect(contractsListed({ ...base, target: ctrl })).toEqual(["createOrder", "getTotal"]);
    // A struct/record is kind Type and owns its methods like a class does.
    expect(contractsListed({ ...base, target: record })).toEqual(["validateOp"]);
    // The nested type, as a target of its own, owns its method.
    expect(contractsListed({ ...base, target: inner })).toEqual(["innerOp"]);
  });

  it("Python: File -> Class -> Method, nested Class -> Method; a Function owns no nested definition", () => {
    const file: Shape = ["File", "orders/service.py", "orders/service.py"];
    const cls: Shape = ["Class", "orders.service.OrdersService", "orders/service.py"];
    const method: Shape = ["Method", "orders.service.OrdersService.create", "orders/service.py"];
    const nested: Shape = ["Class", "orders.service.OrdersService.Meta", "orders/service.py"];
    const nestedM: Shape = ["Method", "orders.service.OrdersService.Meta.label", "orders/service.py"];
    const fn: Shape = ["Function", "orders.service.register", "orders/service.py"];
    const inner: Shape = ["Function", "orders.service.register.handler", "orders/service.py"];
    const base = {
      code: [file, cls, method, nested, nestedM, fn, inner],
      contains: [
        [file, cls],
        [cls, method],
        [cls, nested],
        [nested, nestedM],
        [file, fn],
        [fn, inner], // nested defs are declared under the function, not the class
      ] as const,
      produces: { createOrder: method, labelOp: nestedM, handlerOp: inner },
    };
    expect(contractsListed({ ...base, target: cls })).toEqual(["createOrder", "labelOp"]);
    // Function is not an owner kind: its nested function belongs to nobody but itself.
    expect(contractsListed({ ...base, target: fn })).toEqual([]);
    expect(contractsListed({ ...base, target: inner })).toEqual(["handlerOp"]);
  });

  it("Go: File -> Class/Interface/Type; Type -> Method by receiver, also when the method is in another file of the package", () => {
    const file: Shape = ["File", "orders/service.go", "orders/service.go"];
    const other: Shape = ["File", "orders/service_ext.go", "orders/service_ext.go"];
    const type: Shape = ["Class", "orders.Service", "orders/service.go"];
    const here: Shape = ["Method", "orders.Service.Create", "orders/service.go"];
    const there: Shape = ["Method", "orders.Service.Cancel", "orders/service_ext.go"];
    const iface: Shape = ["Interface", "orders.Store", "orders/service.go"];
    const base = {
      code: [file, other, type, here, there, iface],
      contains: [
        [file, type],
        [file, iface],
        [file, here], // every function / method is also contained by its file
        [type, here], // receiver match
        [other, there],
        [type, there], // receiver match across the package's files
      ] as const,
      produces: { createOrder: here, cancelOrder: there },
    };
    // The receiver edge reaches the method in the other file: the type owns it too.
    expect(contractsListed({ ...base, target: type })).toEqual(["cancelOrder", "createOrder"]);
    // Targeting the other file lists the method that lives there.
    expect(contractsListed({ ...base, target: other })).toEqual(["cancelOrder"]);
  });

  it("Rust: File -> Class (struct/enum) / Interface (trait) / Function; owner -> Method (Type::method)", () => {
    const file: Shape = ["File", "src/orders.rs", "src/orders.rs"];
    const strukt: Shape = ["Class", "orders::Order", "src/orders.rs"];
    const method: Shape = ["Method", "orders::Order::create", "src/orders.rs"];
    const farMethod: Shape = ["Method", "orders::Order::archive", "src/orders_ext.rs"];
    const trait: Shape = ["Interface", "orders::Repo", "src/orders.rs"];
    const traitM: Shape = ["Method", "orders::Repo::find", "src/orders.rs"];
    const free: Shape = ["Function", "orders::route_all", "src/orders.rs"];
    const base = {
      code: [file, strukt, method, farMethod, trait, traitM, free],
      contains: [
        [file, strukt],
        [strukt, method],
        [strukt, farMethod], // an impl block in another file is declared under the type's key
        [file, trait],
        [trait, traitM],
        [file, free],
      ] as const,
      produces: { createOrder: method, archiveOrder: farMethod, findOrder: traitM, routeOp: free },
    };
    // The impl block in orders_ext.rs hangs under the struct: its method is the struct's member.
    expect(contractsListed({ ...base, target: strukt })).toEqual(["archiveOrder", "createOrder"]);
    expect(contractsListed({ ...base, target: trait })).toEqual(["findOrder"]);
  });

  it("Rust: an impl block in a sibling module file is owned by the type declared in another file", () => {
    const typeFile: Shape = ["File", "src/model.rs", "src/model.rs"];
    const implFile: Shape = ["File", "src/handlers.rs", "src/handlers.rs"];
    const strukt: Shape = ["Class", "model::Order", "src/model.rs"];
    const implMethod: Shape = ["Method", "handlers::Order::create", "src/handlers.rs"];
    const base = {
      code: [typeFile, implFile, strukt, implMethod],
      contains: [
        [typeFile, strukt],
        [implFile, implMethod],
        [strukt, implMethod], // declare_method attaches the impl method to the owner type
      ] as const,
      produces: { createOrder: implMethod },
    };
    expect(contractsListed({ ...base, target: strukt })).toEqual(["createOrder"]);
  });
});

/** A children map that counts how often the expansion looks a parent up. */
class CountingChildren extends Map<string, string[]> {
  lookups = 0;
  override get(key: string): string[] | undefined {
    this.lookups += 1;
    return super.get(key);
  }
}

/** The per-owner walk the multi-source expansion must equal: one BFS per owner, depth <= 4. */
function perOwnerUnion(
  owners: readonly string[],
  childrenOf: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const union = new Set<string>(owners);
  for (const owner of owners) {
    const seen = new Set<string>([owner]);
    let frontier = [owner];
    for (let depth = 1; depth <= 4; depth += 1) {
      const next: string[] = [];
      for (const parent of frontier) {
        for (const child of childrenOf.get(parent) ?? []) {
          if (seen.has(child)) continue;
          seen.add(child);
          union.add(child);
          next.push(child);
        }
      }
      frontier = next;
    }
  }
  return union;
}

describe("owned members of many owner targets", () => {
  it("equals the union of the per-owner walks and costs one lookup per reachable node", () => {
    // 150 owner classes all contain one hub class; the hub holds 400 methods and a 5-deep chain
    // (hub -> c1 -> c2 -> c3 -> c4 -> c5). `near` contains c3 directly, so for it c4/c5 are
    // closer: the union keeps the shortest distance. Two owners also contain each other (cycle).
    const nodes: SnapshotNodeInput[] = [node("Class", "Hub", "src/hub.ts"), node("Class", "Near", "src/near.ts")];
    const edges: SnapshotEdgeInput[] = [];
    const hub = ref("Class", "Hub", "src/hub.ts");
    for (let index = 0; index < 150; index += 1) {
      const name = `Owner${String(index).padStart(3, "0")}`;
      nodes.push(node("Class", name, "src/owners.ts"));
      edges.push(edge("CONTAINS", ref("Class", name, "src/owners.ts"), hub));
    }
    for (let index = 0; index < 400; index += 1) {
      const name = `Hub.m${String(index).padStart(3, "0")}`;
      nodes.push(node("Method", name, "src/hub.ts"));
      edges.push(edge("CONTAINS", hub, ref("Method", name, "src/hub.ts")));
    }
    let parent = hub;
    for (let level = 1; level <= 5; level += 1) {
      const chain = ref("Class", `Hub.c${String(level)}`, "src/hub.ts");
      nodes.push(node("Class", `Hub.c${String(level)}`, "src/hub.ts"));
      edges.push(edge("CONTAINS", parent, chain));
      parent = chain;
    }
    edges.push(edge("CONTAINS", ref("Class", "Near", "src/near.ts"), ref("Class", "Hub.c3", "src/hub.ts")));
    edges.push(edge("CONTAINS", ref("Class", "Owner000", "src/owners.ts"), ref("Class", "Owner001", "src/owners.ts")));
    edges.push(edge("CONTAINS", ref("Class", "Owner001", "src/owners.ts"), ref("Class", "Owner000", "src/owners.ts")));
    const snapshot = snapshotFor(WS, "members-many", { nodes, edges });

    const nodeById = new Map(snapshot.nodes.map((entry) => [entry.id, entry]));
    const childrenOf = new CountingChildren();
    for (const entry of snapshot.edges) {
      const from = nodeById.get(entry.from);
      if (from === undefined || from.kind !== "Class") continue;
      const list = childrenOf.get(entry.from);
      if (list === undefined) childrenOf.set(entry.from, [entry.to]);
      else list.push(entry.to);
    }
    childrenOf.lookups = 0;
    const owners = snapshot.nodes.filter((entry) => entry.qualifiedName.startsWith("Owner") || entry.qualifiedName === "Near");

    const owned = new Set<string>(owners.map((owner) => owner.id));
    expandOwned(owners, childrenOf, nodeById, owned);
    const lookups = childrenOf.lookups;

    expect(owned).toEqual(perOwnerUnion(owners.map((owner) => owner.id), childrenOf));
    // Near reaches c4 and c5 within depth 4 while no other owner reaches c4 (Owner -> Hub -> c1 ->
    // c2 -> c3 is depth 4, c4 is depth 5): the shortest distance wins.
    const names = new Set(snapshot.nodes.filter((entry) => owned.has(entry.id)).map((entry) => entry.qualifiedName));
    expect(names.has("Hub.c4")).toBe(true);
    expect(names.has("Hub.c5")).toBe(true);
    expect(names.has("Hub.m399")).toBe(true);
    // Work: every reachable node is looked up once, however many owners share the subgraph.
    expect(lookups).toBeLessThanOrEqual(owned.size);
  });
});
