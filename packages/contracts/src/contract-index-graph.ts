import type {
  NodeRef,
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotNodeInput,
} from "@causoryn/domain";

import { replaceControlCharacters } from "./contract-index-names.js";
import { compareEvidence } from "./order.js";
import type {
  ContractCandidate,
  ContractEdgeCandidate,
  ContractEvidenceSpan,
} from "./types.js";

/**
 * Maps discovery candidates and matched edges to snapshot inputs (WP7b).
 *
 * Node identity is (kind, qualifiedName, relativePath) with the SPEC file as the path, exactly
 * the identity the discovery already hashes into `contractId`, so a re-run over the same files
 * yields the same node ids. Evidence follows the request-time convention: the code span first,
 * then the spec span, each with the inventory content hash of its file and a relative path only.
 */

/** Properties copied into the node attributes (the rest is summarised by `propertyCount`). */
const MAX_NODE_PROPERTIES = 50;
/** Longest string copied into a node attribute: spec text is untrusted and a name must not bloat the snapshot. */
const MAX_ATTRIBUTE_CHARS = 512;
/** Code evidence spans kept per edge (the spec span is always kept on top of them). */
const MAX_CODE_EVIDENCE_PER_EDGE = 5;

export interface IndexedEdge extends ContractEdgeCandidate {
  /** true when the table anchor sat on a line without a SQL statement keyword (never verified). */
  readonly weakAnchor?: true;
  /** true when the route registration has no handler an adapter proved (it may be a client call): never verified. */
  readonly handlerNotProven?: true;
}

export function contractNodeRef(candidate: ContractCandidate): NodeRef {
  return {
    kind: candidate.nodeKind,
    qualifiedName: candidate.qualifiedName,
    relativePath: candidate.evidence.relativePath,
  };
}

function spanOf(
  span: ContractEvidenceSpan,
  hashByPath: ReadonlyMap<string, string>,
): NonNullable<SnapshotNodeInput["location"]> {
  const startLine = Math.max(1, span.startLine);
  return {
    relativePath: span.relativePath,
    startLine,
    endLine: Math.max(startLine, span.endLine),
    sourceHash: hashByPath.get(span.relativePath) ?? "",
  };
}

/**
 * Printable, bounded copy of a spec-derived string: control characters become U+FFFD, then the
 * text is clipped to `MAX_ATTRIBUTE_CHARS` without splitting a surrogate pair.
 */
function clip(raw: string): string {
  const value = replaceControlCharacters(raw);
  if (value.length <= MAX_ATTRIBUTE_CHARS) return value;
  const end = MAX_ATTRIBUTE_CHARS - 1;
  const cut = /[\ud800-\udbff]/u.test(value.charAt(end - 1)) ? end - 1 : end;
  return `${value.slice(0, cut)}…`;
}

function attributesOf(candidate: ContractCandidate): Record<string, unknown> {
  const attributes: Record<string, unknown> = {
    sourceKind: candidate.sourceKind,
    certainty: candidate.certainty,
    propertyCount: candidate.properties.length,
  };
  if (candidate.method !== undefined) attributes["method"] = clip(candidate.method);
  if (candidate.route !== undefined) attributes["route"] = clip(candidate.route);
  if (candidate.topic !== undefined) attributes["topic"] = clip(candidate.topic);
  if (candidate.channelDirection !== undefined) {
    attributes["channelDirection"] = candidate.channelDirection;
  }
  if (candidate.requestSchemaId !== undefined) attributes["requestSchemaId"] = clip(candidate.requestSchemaId);
  if (candidate.payloadSchemaId !== undefined) attributes["payloadSchemaId"] = clip(candidate.payloadSchemaId);
  if (candidate.responseSchemaIds.length > 0) {
    attributes["responseSchemaIds"] = candidate.responseSchemaIds.map(clip);
  }
  if (candidate.contractVersion !== undefined) attributes["contractVersion"] = clip(candidate.contractVersion);
  if (candidate.graphqlKind !== undefined) attributes["graphqlKind"] = candidate.graphqlKind;
  if (candidate.properties.length > 0) {
    attributes["properties"] = candidate.properties.slice(0, MAX_NODE_PROPERTIES).map((property) => ({
      name: clip(property.name),
      type: clip(property.type),
      required: property.required,
    }));
  }
  return attributes;
}

export function toContractNode(
  candidate: ContractCandidate,
  hashByPath: ReadonlyMap<string, string>,
): SnapshotNodeInput {
  return {
    ...contractNodeRef(candidate),
    location: spanOf(candidate.evidence, hashByPath),
    attributes: attributesOf(candidate),
  };
}

function rationaleOf(edge: IndexedEdge): string {
  if (edge.weakAnchor === true) {
    return "The table name appears on a line without a SQL statement keyword (SELECT/INSERT/UPDATE/DELETE/MERGE); kept as a heuristic link.";
  }
  if (edge.handlerNotProven === true) {
    return "The route registration matches the spec operation, but its handler is not proven by the adapter (an external or unresolved target, or an inline handler); the registration may be a client call, so it is kept as a heuristic link.";
  }
  switch (edge.matchBasis) {
    case "route":
      return "The code registers an HTTP route whose method and path shape equal the spec operation's.";
    case "topic-id":
      return edge.resolution === "verified"
        ? "The publish/subscribe call names the same topic as the spec channel and its direction matches the spec."
        : "The code names the same topic as the spec channel but its direction conflicts with the spec; kept as a heuristic link.";
    case "name-exact":
      return "The code accesses a table whose name equals the SQL contract's table name.";
    case "name-similarity":
      return "The names match only after case/separator normalisation; kept as a heuristic link.";
    case "route-any-method":
      return "The route registration carries no HTTP method; only its path shape equals the spec operation's, so it is kept as a heuristic link.";
  }
}

/**
 * The evidence an edge keeps: the first {@link MAX_CODE_EVIDENCE_PER_EDGE} code
 * spans in canonical order, then the contract's own spec span. One rule for the snapshot edge below
 * and for `matchAnchorGroups`, so the drift tool never returns more than the index layer stores.
 */
export function cappedEvidence(
  evidence: readonly ContractEvidenceSpan[],
  contract: ContractCandidate,
): ContractEvidenceSpan[] {
  const specPath = contract.evidence.relativePath;
  const codeSpans = evidence
    .filter((span) => span.relativePath !== specPath)
    .sort(compareEvidence)
    .slice(0, MAX_CODE_EVIDENCE_PER_EDGE);
  return [...codeSpans, contract.evidence];
}

export function toContractEdge(
  edge: IndexedEdge,
  from: NodeRef,
  contract: ContractCandidate,
  hashByPath: ReadonlyMap<string, string>,
  analyzer: { readonly id: string; readonly version: string },
): SnapshotEdgeInput {
  const rationale = rationaleOf(edge);
  const evidence: SnapshotEvidenceInput[] = cappedEvidence(edge.evidence, contract).map((span) => ({
    kind: "contract-match",
    span: spanOf(span, hashByPath),
    analyzerId: analyzer.id,
    analyzerVersion: analyzer.version,
    rationale,
  }));
  return {
    kind: edge.edgeKind,
    from,
    to: contractNodeRef(contract),
    resolution: edge.resolution,
    evidence,
  };
}
