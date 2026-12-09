import type { SnapshotEdgeInput, SnapshotNodeInput } from "@causoryn/domain";
import {
  carriedRegistrationsOf,
  registrationsOf,
  symbolKey,
  type ContractIndexEndpoint,
  type ContractRouteCarrierFile,
  type ContractRouteEndpoint,
  type ContractRouteLink,
  type ContractRouteSpan,
} from "@causoryn/domain/ports";

/**
 * Route registrations for the contract layer.
 *
 * The language adapters resolve a route registration into an `Endpoint` node (attributes `method`
 * and `path`) and, when they can name the handler, a `ROUTES_TO` edge. The line scanner of the
 * contract layer cannot read most of them (ASP.NET attributes, Go `Handle`, Rust and Python
 * decorators, any receiver but `router` / `app`), so these facts are handed to the port as
 * `ContractIndexEndpoint`s. The conversion itself (which span is the registration site, which handler
 * is proven) is `registrationsOf` in `@causoryn/domain/ports`, shared with the drift tool; this module
 * only maps the run's node and edge inputs onto its neutral shapes and sets the one rule that is
 * specific to indexing: a span counts only when it describes the inventory content (`sourceHash`
 * equals the inventory hash of its file), the rule `symbolsOf` applies to declaration spans.
 *
 * The inputs are the node and edge lists of every adapter of the run, fresh or merged from the
 * `file_facts` cache; the result does not depend on their order (the port orders its candidates).
 */

interface SourceSpan {
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly sourceHash?: string | undefined;
}

function spanOf(span: SourceSpan): ContractRouteSpan {
  return {
    relativePath: span.relativePath,
    startLine: span.startLine,
    endLine: span.endLine,
    ...(span.sourceHash === undefined ? {} : { sourceHash: span.sourceHash }),
  };
}

/** The registrations of every adapter of the run, ready for `ContractIndexInput.endpoints`. */
export function endpointsOf(
  nodeSets: readonly (readonly SnapshotNodeInput[])[],
  edgeSets: readonly (readonly SnapshotEdgeInput[])[],
  hashByPath: ReadonlyMap<string, string>,
): ContractIndexEndpoint[] {
  const endpoints: ContractRouteEndpoint[] = [];
  const carrierFiles: ContractRouteCarrierFile[] = [];
  for (const nodes of nodeSets) {
    for (const node of nodes) {
      if (node.kind === "File") {
        if (node.relativePath !== undefined && node.attributes !== undefined) {
          carrierFiles.push({ relativePath: node.relativePath, attributes: node.attributes });
        }
        continue;
      }
      if (node.kind !== "Endpoint") continue;
      endpoints.push({
        id: symbolKey(node),
        ...(node.language === undefined ? {} : { language: node.language }),
        ...(node.attributes === undefined ? {} : { attributes: node.attributes }),
        ...(node.location === undefined ? {} : { location: spanOf(node.location) }),
      });
    }
  }
  const accept = (span: ContractRouteSpan): boolean => span.sourceHash === hashByPath.get(span.relativePath);
  // Sites an adapter kept as data on a File node (a registration it could not claim as a route): unproven by definition.
  const carried = carriedRegistrationsOf(carrierFiles, accept);
  if (endpoints.length === 0) return carried;

  const links: ContractRouteLink[] = [];
  for (const edges of edgeSets) {
    for (const edge of edges) {
      if (edge.kind !== "ROUTES_TO") continue;
      links.push({
        endpointId: symbolKey(edge.from),
        resolution: edge.resolution,
        target: {
          kind: edge.to.kind,
          qualifiedName: edge.to.qualifiedName,
          ...(edge.to.relativePath === undefined ? {} : { relativePath: edge.to.relativePath }),
        },
        spans: (edge.evidence ?? []).flatMap((evidence) => (evidence.span === undefined ? [] : [spanOf(evidence.span)])),
      });
    }
  }
  return [...registrationsOf(endpoints, links, accept), ...carried];
}
