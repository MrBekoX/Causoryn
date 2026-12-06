import type { ContractIndexEndpoint } from "./contract-indexing.js";

/**
 * Route registrations from adapter facts: the ONE place that turns an `Endpoint` node and its
 * `ROUTES_TO` links into a `ContractIndexEndpoint`. The index-time contract layer
 * (`@causoryn/indexing`, node and edge inputs of a run) and `causoryn_detect_contract_drift` (nodes,
 * edges and evidence of a published snapshot) both call it over the small neutral shapes below, so a
 * registration is read the same way in both and the two cannot drift apart.
 *
 * It sits next to the port types, not in `@causoryn/contracts`: the indexing package (Ring 1) reaches
 * the contract implementation only through `ContractIndexingPort` (ADR-014), so a helper both it and the
 * drift tool must call has to live in Ring 0, like `isContractSpecPath`.
 *
 * - The registration SITE is the first evidence span of a `ROUTES_TO` link that the caller accepts
 *   (the index layer accepts a span only when its `sourceHash` equals the inventory hash of its
 *   file; the drift tool accepts any). An `Endpoint` without any `ROUTES_TO` link, the usual shape
 *   of an inline or anonymous handler, sits at its own location when the caller accepts that span.
 *   An `Endpoint` whose links all carry refused spans gives nothing: its site is not known.
 * - The HANDLER is trusted only when the adapter proved it, which takes two things.
 *   1. The link: a `verified` link whose target is a `Function` / `Method` / `Handler` of a file. A
 *      heuristic or unresolved link, an `UnknownExternal` target (a variable, a client library) or
 *      no link at all leaves the handler out.
 *   2. The receiver, for TypeScript and JavaScript only: the generic route phase of that adapter
 *      accepts any receiver (`$.get("/orders", render)`, `api.get("/orders", fn)`), so a link to a
 *      declared function proves nothing there. Only an `Endpoint` a framework linker identified (the
 *      `framework` attribute: Express with a receiver bound to `express()` / `Router()`, or a Next.js
 *      App Router export) has a proven handler. The other languages register routes through
 *      attributes, decorators or framework calls, so their link is enough.
 *   A registration without a proven handler may be a client call, so the matcher caps it at
 *   `heuristic`.
 */

/** The node kinds an adapter-proven route handler can have; the contract layer attaches anchors to them. */
export const HANDLER_NODE_KINDS: ReadonlySet<string> = new Set(["Function", "Method", "Handler"]);

/**
 * The symbols a registration can attach to: a handler, or else the file that holds it. The index layer
 * and the drift tool both read their symbol lists through this one set.
 */
export const ATTACH_POINT_NODE_KINDS: ReadonlySet<string> = new Set(["File", ...HANDLER_NODE_KINDS]);

/** Node `language` values of the TypeScript adapter, the one whose generic route phase takes any receiver. */
const TYPESCRIPT_ADAPTER_LANGUAGES: ReadonlySet<string> = new Set(["typescript", "javascript"]);

type HandlerNodeKind = "Function" | "Method" | "Handler";

function isHandlerKind(kind: string): kind is HandlerNodeKind {
  return HANDLER_NODE_KINDS.has(kind);
}

/** A source span of a node or of evidence; `sourceHash` is what the caller's span rule looks at. */
export interface ContractRouteSpan {
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly sourceHash?: string;
}

/**
 * An `Endpoint` node: its caller-chosen id, its `method` / `path` (and `framework`) attributes, the
 * `language` of the adapter that produced it and its own location.
 */
export interface ContractRouteEndpoint {
  readonly id: string;
  readonly language?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly location?: ContractRouteSpan;
}

/** A `ROUTES_TO` edge: the `Endpoint` it leaves, its resolution, its target and the spans of its evidence. */
export interface ContractRouteLink {
  readonly endpointId: string;
  readonly resolution: string;
  readonly target: {
    readonly kind: string;
    readonly qualifiedName: string;
    readonly relativePath?: string;
  };
  readonly spans: readonly ContractRouteSpan[];
}

interface Route {
  readonly method: string;
  readonly route: string;
}

function routeOf(attributes: ContractRouteEndpoint["attributes"]): Route | undefined {
  const method = attributes?.["method"];
  const route = attributes?.["path"];
  if (typeof method !== "string" || typeof route !== "string" || method.length === 0 || route.length === 0) {
    return undefined;
  }
  return { method, route };
}

/**
 * true when a framework linker identified the registration of a TypeScript or JavaScript `Endpoint`
 * (or the Endpoint is not from that adapter, so there is nothing to identify).
 */
function receiverIsKnown(endpoint: ContractRouteEndpoint): boolean {
  if (endpoint.language === undefined || !TYPESCRIPT_ADAPTER_LANGUAGES.has(endpoint.language)) return true;
  const framework = endpoint.attributes?.["framework"];
  return typeof framework === "string" && framework.length > 0;
}

function plain(span: ContractRouteSpan): ContractIndexEndpoint["span"] {
  return { relativePath: span.relativePath, startLine: span.startLine, endLine: span.endLine };
}

function provenHandlerOf(link: ContractRouteLink): ContractIndexEndpoint["handler"] {
  const { target } = link;
  if (link.resolution !== "verified" || !isHandlerKind(target.kind) || target.relativePath === undefined) {
    return undefined;
  }
  return { kind: target.kind, qualifiedName: target.qualifiedName, relativePath: target.relativePath };
}

/**
 * The registrations of `endpoints` and `links`, ready for `ContractIndexInput.endpoints`. The result
 * is in input order; the port puts its candidates in a canonical order itself.
 */
export function registrationsOf(
  endpoints: Iterable<ContractRouteEndpoint>,
  links: Iterable<ContractRouteLink>,
  acceptSpan: (span: ContractRouteSpan) => boolean,
): ContractIndexEndpoint[] {
  const byId = new Map<string, { readonly endpoint: ContractRouteEndpoint; readonly route: Route }>();
  for (const endpoint of endpoints) {
    const route = routeOf(endpoint.attributes);
    if (route !== undefined) byId.set(endpoint.id, { endpoint, route });
  }
  if (byId.size === 0) return [];

  const linked = new Set<string>();
  const found: ContractIndexEndpoint[] = [];
  for (const link of links) {
    const known = byId.get(link.endpointId);
    if (known === undefined) continue;
    linked.add(link.endpointId);
    const site = link.spans.find((candidate) => acceptSpan(candidate));
    if (site === undefined) continue;
    const handler = receiverIsKnown(known.endpoint) ? provenHandlerOf(link) : undefined;
    found.push({
      method: known.route.method,
      route: known.route.route,
      ...(handler === undefined ? {} : { handler }),
      span: plain(site),
    });
  }
  for (const [id, { endpoint, route }] of byId) {
    if (linked.has(id) || endpoint.location === undefined || !acceptSpan(endpoint.location)) continue;
    found.push({ method: route.method, route: route.route, span: plain(endpoint.location) });
  }
  return found;
}

/** Identity key of a graph symbol: the format anchors and the edges built from them share. */
export function symbolKey(ref: { readonly kind: string; readonly qualifiedName: string; readonly relativePath?: string | undefined }): string {
  return `${ref.kind}|${ref.qualifiedName}|${ref.relativePath ?? ""}`;
}
