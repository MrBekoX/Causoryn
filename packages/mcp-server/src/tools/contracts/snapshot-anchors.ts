import { endpointAnchorsOf, type ServiceAnchor } from "@causoryn/contracts";
import { nodeIdentityRelativePath, type GraphNode, type NodeRef, type SnapshotGraph } from "@causoryn/domain";
import {
  ATTACH_POINT_NODE_KINDS,
  UNPROVEN_ROUTES_ATTRIBUTE,
  carriedRegistrationsOf,
  registrationsOf,
  symbolKey,
  type ContractIndexEndpoint,
  type ContractIndexSymbol,
  type ContractRouteCarrierFile,
  type ContractRouteEndpoint,
  type ContractRouteLink,
  type ContractRouteSpan,
} from "@causoryn/domain/ports";

/**
 * Producer anchors from the indexed snapshot.
 *
 * The language adapters resolve route registrations into `Endpoint` nodes (attributes `method` and
 * `path`), usually with a `ROUTES_TO` edge to the handler. `causoryn_detect_contract_drift` used to
 * see routes only through the regex scan of `anchorFiles`; with these anchors it links the handler of
 * a route to the changed OpenAPI operation by itself, with the matcher of the request-time scan.
 *
 * The registrations are read by `registrationsOf` and attached by `endpointAnchorsOf`, the same two
 * functions the index-time contract layer uses, so a registration is linked the same way in both
 * places. Only the neutral inputs are built here, from snapshot nodes, edges and evidence. The
 * snapshot's spans are taken as they are (no inventory hash to compare with at request time): the
 * anchors describe the index, which is what the drift tool says in its warning.
 *
 * A registration whose handler the adapter did not prove (an external target, a heuristic link, an
 * inline handler without any `ROUTES_TO`, or a TypeScript `Endpoint` no framework linker identified)
 * comes back in `unproven`: the caller must cap its edges at `heuristic` (it may be an HTTP client
 * call). The snapshot keeps no receiver name, so a TypeScript `router.post(...)` that no linker
 * identified is unproven here; `anchorFiles` lets the line scanner read the same line and verify it.
 *
 * Cost: a snapshot is as large as the repository it indexes, and this runs on the
 * server's event loop on every drift call. A snapshot with no `Endpoint` node costs one pass over its
 * nodes and nothing else; otherwise only what the registrations need is indexed: the `ROUTES_TO`
 * edges of those endpoints, the evidence they cite, their targets, and the files that hold a
 * registration site.
 */

export interface SnapshotEndpointAnchors {
  /** Registrations with a handler the adapter proved. */
  readonly anchors: readonly ServiceAnchor[];
  /** Registrations without a proven handler; their edges are capped at `heuristic`. */
  readonly unproven: readonly ServiceAnchor[];
  /** true when the budget stopped valid anchors. */
  readonly truncated: boolean;
  /** Registrations skipped because their route is over the length limit (counted, never matched). */
  readonly skippedRoutes: number;
}

const NONE: SnapshotEndpointAnchors = { anchors: [], unproven: [], truncated: false, skippedRoutes: 0 };

function refOf(node: GraphNode): NodeRef | undefined {
  const relativePath = nodeIdentityRelativePath(node);
  return relativePath === undefined
    ? undefined
    : { kind: node.kind, qualifiedName: node.qualifiedName, relativePath };
}

/** Readable `fromSymbol` of an indexed anchor: the symbol name with its file (a file node is just its path). */
function displayOf(ref: NodeRef): string {
  const relativePath = ref.relativePath ?? "";
  return ref.qualifiedName === relativePath ? relativePath : `${ref.qualifiedName} (${relativePath})`;
}

function spanOf(span: NonNullable<GraphNode["location"]>): ContractRouteSpan {
  return {
    relativePath: span.relativePath,
    startLine: span.startLine,
    endLine: span.endLine,
    sourceHash: span.sourceHash,
  };
}

/**
 * Anchors for the route registrations of `snapshot`, at most `budget` of them (what is left of the
 * anchor cap once `scanned` exist: the same rule as the index layer). `scanned` are the anchors
 * already read from `anchorFiles`: a registration they cover (same file, line, method and route) is
 * not added again, so an explicit `anchorFiles` run keeps its edges as they were.
 */
export function snapshotEndpointAnchors(
  snapshot: Pick<SnapshotGraph, "nodes" | "edges" | "evidence">,
  scanned: readonly ServiceAnchor[],
  budget: number,
): SnapshotEndpointAnchors {
  // Pass 1 over the nodes: the registrations. No Endpoint node, nothing else to read.
  const endpoints: ContractRouteEndpoint[] = [];
  const carrierFiles: ContractRouteCarrierFile[] = [];
  for (const node of snapshot.nodes) {
    if (node.kind === "File") {
      const relativePath = nodeIdentityRelativePath(node);
      if (relativePath !== undefined && node.attributes[UNPROVEN_ROUTES_ATTRIBUTE] !== undefined) {
        carrierFiles.push({ relativePath, attributes: node.attributes });
      }
      continue;
    }
    if (node.kind !== "Endpoint") continue;
    endpoints.push({
      id: node.id,
      ...(node.language === undefined ? {} : { language: node.language }),
      attributes: node.attributes,
      ...(node.location === undefined ? {} : { location: spanOf(node.location) }),
    });
  }
  // Sites an adapter kept as data on a File node (a registration it could not claim as a route): unproven by definition.
  const carried: ContractIndexEndpoint[] = carriedRegistrationsOf(carrierFiles, () => true);
  if (endpoints.length === 0 && carried.length === 0) return NONE;

  // The ROUTES_TO edges of those endpoints, and the ids they reference.
  const endpointIds = new Set(endpoints.map((endpoint) => endpoint.id));
  const routeEdges: Array<(typeof snapshot.edges)[number]> = [];
  const targetIds = new Set<string>();
  const evidenceIds = new Set<string>();
  for (const edge of snapshot.edges) {
    if (edge.kind !== "ROUTES_TO" || !endpointIds.has(edge.from)) continue;
    routeEdges.push(edge);
    targetIds.add(edge.to);
    for (const id of edge.evidenceIds) evidenceIds.add(id);
  }
  const spanByEvidenceId = new Map<string, ContractRouteSpan>();
  if (evidenceIds.size > 0) {
    for (const item of snapshot.evidence) {
      if (item.span !== undefined && evidenceIds.has(item.id)) spanByEvidenceId.set(item.id, spanOf(item.span));
    }
  }

  // The files that hold a registration site: where the enclosing symbol and the scanned source are needed.
  const siteFiles = new Set<string>();
  for (const endpoint of endpoints) if (endpoint.location !== undefined) siteFiles.add(endpoint.location.relativePath);
  for (const span of spanByEvidenceId.values()) siteFiles.add(span.relativePath);
  for (const registration of carried) siteFiles.add(registration.span.relativePath);

  // Pass 2 over the nodes: handler targets, and the symbols of the registration files.
  const targetById = new Map<string, GraphNode>();
  const symbols: ContractIndexSymbol[] = [];
  const sourcePaths = new Set<string>();
  const displayByKey = new Map<string, string>();
  for (const node of snapshot.nodes) {
    const isTarget = targetIds.has(node.id);
    if (isTarget) targetById.set(node.id, node);
    if (!ATTACH_POINT_NODE_KINDS.has(node.kind)) continue;
    const ref = refOf(node);
    if (ref === undefined) continue;
    const inSite = siteFiles.has(ref.relativePath ?? "");
    if (!isTarget && !inSite) continue;
    if (node.kind === "File" && inSite) sourcePaths.add(ref.relativePath ?? "");
    const span = node.location;
    symbols.push({ ref, startLine: span?.startLine ?? 1, endLine: span?.endLine ?? 1 });
    displayByKey.set(symbolKey(ref), displayOf(ref));
  }

  const links: ContractRouteLink[] = routeEdges.map((edge) => {
    const target = targetById.get(edge.to);
    const targetPath = target === undefined ? undefined : nodeIdentityRelativePath(target);
    return {
      endpointId: edge.from,
      resolution: edge.resolution,
      target: {
        kind: target?.kind ?? "UnknownExternal",
        qualifiedName: target?.qualifiedName ?? edge.to,
        ...(targetPath === undefined ? {} : { relativePath: targetPath }),
      },
      spans: edge.evidenceIds.flatMap((id) => {
        const span = spanByEvidenceId.get(id);
        return span === undefined ? [] : [span];
      }),
    };
  });

  const found = endpointAnchorsOf([...registrationsOf(endpoints, links, () => true), ...carried], symbols, sourcePaths, scanned, budget);
  // Every attach point of an anchor comes from `symbols`, so the lookup cannot miss; a miss is a bug, not a case.
  const display = (anchor: ServiceAnchor): ServiceAnchor => {
    const shown = displayByKey.get(anchor.symbol);
    if (shown === undefined) throw new Error("snapshot-anchors: an anchor attached to a symbol that is not in the snapshot");
    return { ...anchor, symbol: shown };
  };
  return {
    anchors: found.anchors.map(display),
    unproven: found.unproven.map(display),
    truncated: found.truncated,
    skippedRoutes: found.skippedRoutes,
  };
}
