/**
 * Small deterministic workspace snapshot + host-LLM annotations used by the
 * real-browser acceptance test of the interactive architecture portal.
 *
 * The shape is chosen so that every offline interaction has something to act
 * on: two languages (language filter), a dependency cycle (cycles-only filter),
 * a test module (hide-tests filter), several modules with evidence (inspector,
 * connected-module navigation), and annotated flows and a guided tour (jump
 * buttons).
 *
 * Every workspace-derived value that the portal renders is hostile: a directory
 * name (so the module path and label), qualified names, evidence file paths and
 * rationales, and the annotation texts (title, summary, domain, module note,
 * flow, tour). The three payload kinds below must stay inert text in a real
 * browser: an `<img>` with an `onerror` handler, a `</script>` breakout and an
 * attribute-quote breaker.
 */
import { createSnapshot, type SnapshotGraph, type SnapshotNodeInput } from "@causoryn/domain";
import { projectArchitecture, type ArchitectureAnnotations } from "@causoryn/graph";

const WORKSPACE_ID = "ws_browser_acceptance";

/** The hostile payloads. Each one sets a distinct `window.__xN` if it were ever executed. */
export const HOSTILE = {
  img: "<img src=x onerror=window.__x1=1>",
  script: "</script><script>window.__x2=1</script>",
  quote: '" onmouseover="window.__x3=1',
} as const;

/** Directory names; the orders directory carries the image payload (a quote-free value, so it is usable in selectors). */
const ORDERS_DIR = `src/orders-${HOSTILE.img}`;
const ORDERS_FILE = `${ORDERS_DIR}/orders-service.ts`;
const API_FILE = "src/api/orders-controller.ts";
const PERSISTENCE_FILE = "src/persistence/orders-repo.ts";

/** Texts the tests look for in the rendered page. */
export const PORTAL_TEXTS = {
  ordersFile: ORDERS_FILE,
  ordersDir: ORDERS_DIR,
  ordersNote: `Core order orchestration ${HOSTILE.script}`,
  ordersResponsibility: `Order lifecycle ${HOSTILE.quote}`,
  evidenceRationale: `Persists order ${HOSTILE.img}`,
  symbolName: `OrdersService.create ${HOSTILE.quote}`,
  domainName: `Order Core ${HOSTILE.img}`,
  flowTitle: `Create Order ${HOSTILE.script}`,
  flowStepLabel: `OrdersService.create ${HOSTILE.quote}`,
  tourTitle: `Domain Logic ${HOSTILE.img}`,
  tourExplanation: `Inspect order creation ${HOSTILE.quote}`,
} as const;

/** The hostile document title (also covers the `<title>` element). */
export const HOSTILE_TITLE = `Orders System ${HOSTILE.script} https://evil.test/title`;

function node(
  kind: SnapshotNodeInput["kind"],
  qualifiedName: string,
  relativePath: string,
  language: string,
  startLine = 1,
  endLine = 20,
): SnapshotNodeInput {
  return {
    kind,
    qualifiedName,
    language,
    location: { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}:${String(startLine)}` },
    attributes: {},
  };
}

function evidence(relativePath: string, rationale: string) {
  return {
    kind: "static-analysis",
    span: { relativePath, startLine: 1, endLine: 10, sourceHash: `sha256:${relativePath}:1` },
    analyzerId: "ts-adapter",
    analyzerVersion: "0.2.2",
    rationale,
  };
}

export function buildPortalSnapshot(): SnapshotGraph {
  const endpoint = node("Endpoint", "POST /orders", API_FILE, "typescript", 12, 30);
  const handler = node("Handler", "OrdersController.create", API_FILE, "typescript", 14, 29);
  const service = node("Method", PORTAL_TEXTS.symbolName, ORDERS_FILE, "typescript", 8, 40);
  const repository = node("Method", "OrdersRepository.save", PERSISTENCE_FILE, "typescript", 5, 22);
  const table = node("Table", `orders ${HOSTILE.script}`, PERSISTENCE_FILE, "typescript", 1, 4);
  const report = node("Function", "build_report", "scripts/report.py", "python", 3, 18);
  const orderTest = node("Test", "creates an order", "tests/orders.test.ts", "typescript", 4, 16);

  return createSnapshot({
    workspaceId: WORKSPACE_ID,
    revision: { id: "rev-browser-1", sequence: 1 },
    configHash: "cfg-browser",
    analyzerFingerprint: "ts-adapter@0.2.2",
    state: "ready",
    createdAt: "2026-12-05T10:00:00.000Z",
    nodes: [endpoint, handler, service, repository, table, report, orderTest],
    edges: [
      {
        kind: "ROUTES_TO",
        from: endpoint,
        to: handler,
        resolution: "verified",
        evidence: [evidence(API_FILE, "Route binding")],
      },
      {
        kind: "CALLS",
        from: handler,
        to: service,
        resolution: "verified",
        evidence: [evidence(API_FILE, `Calls OrdersService.create ${HOSTILE.quote}`)],
      },
      {
        kind: "CALLS",
        from: service,
        to: repository,
        resolution: "verified",
        evidence: [evidence(ORDERS_FILE, PORTAL_TEXTS.evidenceRationale)],
      },
      // Back edge: orders <-> persistence form a cycle.
      { kind: "CALLS", from: repository, to: service, resolution: "heuristic" },
      {
        kind: "WRITES",
        from: repository,
        to: table,
        resolution: "verified",
        evidence: [evidence(PERSISTENCE_FILE, "Writes orders table")],
      },
      { kind: "CALLS", from: report, to: repository, resolution: "heuristic" },
      {
        kind: "CALLS",
        from: orderTest,
        to: service,
        resolution: "verified",
        evidence: [evidence("tests/orders.test.ts", "Exercises OrdersService.create")],
      },
    ],
  });
}

export interface PortalModules {
  readonly api: string;
  readonly orders: string;
  readonly persistence: string;
}

export function portalModuleIds(snapshot: SnapshotGraph): PortalModules {
  const modules = projectArchitecture(snapshot).modules;
  const find = (fragment: string): string => {
    const found = modules.find((m) => m.path.includes(fragment));
    if (found === undefined) throw new Error(`fixture module not found: ${fragment}`);
    return found.id;
  };
  return { api: find("api"), orders: find("orders-"), persistence: find("persistence") };
}

export function buildPortalAnnotations(snapshot: SnapshotGraph): ArchitectureAnnotations {
  const ids = portalModuleIds(snapshot);
  const endpointNode = snapshot.nodes.find((n) => n.kind === "Endpoint");
  if (endpointNode === undefined) throw new Error("fixture endpoint missing");
  return {
    title: HOSTILE_TITLE,
    architectureStyle: "Layered Modular Monolith",
    executiveSummary: `Processes orders via API -> Service -> Persistence. ![beacon](https://evil.test/beacon.png) ${HOSTILE.img}`,
    domains: [
      { id: "dom-edge", name: "API Edge", description: "HTTP entrypoints", layer: "presentation", moduleIds: [ids.api] },
      {
        id: "dom-core",
        name: PORTAL_TEXTS.domainName,
        description: `Domain and persistence ${HOSTILE.quote}`,
        layer: "core",
        moduleIds: [ids.orders, ids.persistence],
      },
    ],
    moduleNotes: [
      {
        moduleId: ids.orders,
        summary: PORTAL_TEXTS.ordersNote,
        responsibility: PORTAL_TEXTS.ordersResponsibility,
        layer: "application",
      },
    ],
    flows: [
      {
        id: "flow-create-order",
        title: PORTAL_TEXTS.flowTitle,
        description: `Full HTTP to DB flow. ${HOSTILE.img}`,
        steps: [
          { moduleId: ids.api, nodeId: endpointNode.id, label: "POST /orders", explanation: "Validates payload." },
          {
            moduleId: ids.orders,
            label: PORTAL_TEXTS.flowStepLabel,
            explanation: `Applies business rules. ${HOSTILE.script}`,
          },
          { moduleId: ids.persistence, label: "OrdersRepository.save", explanation: "Persists row." },
        ],
      },
    ],
    guidedTour: [
      { step: 1, title: "API Entry", targetModuleId: ids.api, explanation: "Begin at controller." },
      {
        step: 2,
        title: PORTAL_TEXTS.tourTitle,
        targetModuleId: ids.orders,
        explanation: PORTAL_TEXTS.tourExplanation,
      },
    ],
    decisions: [],
    risks: [],
  } as ArchitectureAnnotations;
}
