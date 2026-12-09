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
 *
 * The TypeScript adapter emits an `Endpoint` only for a registration it can claim as a route of the
 * project (a framework-proven one, or a receiver that is a plain class of the analysis set). Any other
 * `<receiver>.<verb>("/literal", handler)` site (a router passed as a parameter, an HTTP client, an
 * untyped object) is kept as DATA on the `File` node that holds it, in the attribute
 * `unprovenRoutes` (see `UnprovenRouteSite`). `carriedRegistrationsOf` reads those sites into the same
 * `ContractIndexEndpoint` shape, never with a handler, so the matcher caps every edge from them at
 * `heuristic`: the contract layer keeps seeing what it read before without the graph claiming an
 * Endpoint. Both callers use it next to `registrationsOf`.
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

/** Name of the `File` node attribute that carries the unproven registration sites of a file. */
export const UNPROVEN_ROUTES_ATTRIBUTE = "unprovenRoutes";

/** At most this many sites are read from one file (the adapter writes at most as many); a hostile file cannot grow the list. */
export const MAX_CARRIED_ROUTES_PER_FILE = 256;

/** A site whose route is longer than this is not read (the adapter does not write it). */
export const MAX_CARRIED_ROUTE_CHARS = 2048;

/**
 * One entry of the `unprovenRoutes` attribute of a `File` node: a registration the adapter could not
 * claim as a route of the project. `handler` names the declared function the call hands over, when
 * the adapter resolved it; the reader does not trust it (the registration is unproven by definition).
 */
export interface UnprovenRouteSite {
  readonly method: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly sourceHash: string;
  readonly handler?: { readonly kind: string; readonly qualifiedName: string; readonly relativePath: string };
}

/** A `File` node as the carrier reader needs it: its path and its attributes. */
export interface ContractRouteCarrierFile {
  readonly relativePath: string;
  readonly attributes?: Readonly<Record<string, unknown>> | undefined;
}

function isLine(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * The registrations carried by `files` (their `unprovenRoutes` attribute), without a handler, in input
 * order. An entry that is not well formed, a route over `MAX_CARRIED_ROUTE_CHARS` and every entry past
 * `MAX_CARRIED_ROUTES_PER_FILE` of one file are skipped. `acceptSpan` is the caller's span rule, as in
 * `registrationsOf`; the span is the registration site inside the file that carries the attribute.
 */
export function carriedRegistrationsOf(
  files: Iterable<ContractRouteCarrierFile>,
  acceptSpan: (span: ContractRouteSpan) => boolean,
): ContractIndexEndpoint[] {
  const found: ContractIndexEndpoint[] = [];
  for (const file of files) {
    const carried = file.attributes?.[UNPROVEN_ROUTES_ATTRIBUTE];
    if (!Array.isArray(carried)) continue;
    const sites = carried.slice(0, MAX_CARRIED_ROUTES_PER_FILE) as unknown[];
    for (const site of sites) {
      if (typeof site !== "object" || site === null) continue;
      const { method, path, startLine, endLine, sourceHash } = site as Record<string, unknown>;
      if (
        typeof method !== "string" || method.length === 0 ||
        typeof path !== "string" || path.length === 0 || path.length > MAX_CARRIED_ROUTE_CHARS ||
        !isLine(startLine) || !isLine(endLine)
      ) {
        continue;
      }
      const span: ContractRouteSpan = {
        relativePath: file.relativePath,
        startLine,
        endLine,
        ...(typeof sourceHash === "string" ? { sourceHash } : {}),
      };
      if (!acceptSpan(span)) continue;
      found.push({ method, route: path, span: plain(span) });
    }
  }
  return found;
}

/** Identity key of a graph symbol: the format anchors and the edges built from them share. */
export function symbolKey(ref: { readonly kind: string; readonly qualifiedName: string; readonly relativePath?: string | undefined }): string {
  return `${ref.kind}|${ref.qualifiedName}|${ref.relativePath ?? ""}`;
}
