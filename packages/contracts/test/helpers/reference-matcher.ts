import { compareEdges } from "../../src/order.js";
import type {
  ContractCandidate,
  ContractEdgeCandidate,
  ContractEvidenceSpan,
  ServiceAnchor,
} from "../../src/types.js";

/**
 * The matcher as it was before the index-time bucketing (WP7b review SEC-1): a verbatim copy of
 * the O(contracts x anchors) `matchContractEdges`, kept as the ORACLE the bucketed matcher must
 * equal byte for byte whenever its pair budget is not hit. Do not "improve" this file.
 */

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[-_.:(){}/]/gu, "");
}

function routeSegments(route: string): string[] {
  return route.split("/").filter((segment) => segment.length > 0);
}

function isParamSegment(segment: string): boolean {
  return segment.startsWith("{") || segment.startsWith(":");
}

function routesShapeEqual(a: string, b: string): boolean {
  const sa = routeSegments(a);
  const sb = routeSegments(b);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i += 1) {
    const x = sa[i];
    const y = sb[i];
    if (x === undefined || y === undefined) return false;
    if (isParamSegment(x) && isParamSegment(y)) continue;
    if (x !== y) return false;
  }
  return true;
}

function evidenceKey(span: ContractEvidenceSpan): string {
  return span.relativePath + ":" + String(span.startLine) + ":" + String(span.endLine);
}

function mergeEvidence(
  primary: ContractEvidenceSpan,
  secondary: ContractEvidenceSpan,
): ContractEvidenceSpan[] {
  const merged: ContractEvidenceSpan[] = [];
  const seen = new Set<string>();
  for (const span of [primary, secondary]) {
    const key = evidenceKey(span);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(span);
    }
  }
  return merged;
}

interface PendingEdge {
  readonly edgeKind: ContractEdgeCandidate["edgeKind"];
  readonly fromSymbol: string;
  readonly toContractId: string;
  readonly resolution: ContractEdgeCandidate["resolution"];
  readonly matchBasis: ContractEdgeCandidate["matchBasis"];
  readonly evidence: ContractEvidenceSpan[];
}

export function referenceMatchContractEdges(
  contracts: readonly ContractCandidate[],
  anchors: readonly ServiceAnchor[],
): ContractEdgeCandidate[] {
  const pending = new Map<string, PendingEdge>();

  const put = (edge: PendingEdge): void => {
    const key = edge.edgeKind + "|" + edge.fromSymbol + "|" + edge.toContractId;
    const existing = pending.get(key);
    if (existing === undefined) {
      pending.set(key, edge);
      return;
    }
    const winner =
      existing.resolution === "verified" || edge.resolution !== "verified" ? existing : edge;
    const loser = winner === existing ? edge : existing;
    const merged: ContractEvidenceSpan[] = [];
    const seen = new Set<string>();
    for (const span of [...winner.evidence, ...loser.evidence]) {
      const spanKey = evidenceKey(span);
      if (!seen.has(spanKey)) {
        seen.add(spanKey);
        merged.push(span);
      }
    }
    pending.set(key, { ...winner, evidence: merged });
  };

  for (const contract of contracts) {
    if (contract.sourceKind === "openapi" && contract.method !== undefined && contract.route !== undefined) {
      for (const anchor of anchors) {
        if (anchor.anchorKind !== "endpoint") continue;
        if (anchor.method === undefined || anchor.route === undefined) continue;
        if (anchor.method.toUpperCase() !== contract.method.toUpperCase()) continue;
        if (routesShapeEqual(anchor.route, contract.route)) {
          put({
            edgeKind: "PRODUCES_CONTRACT",
            fromSymbol: anchor.symbol,
            toContractId: contract.contractId,
            resolution: "verified",
            matchBasis: "route",
            evidence: mergeEvidence(anchor.evidence, contract.evidence),
          });
          continue;
        }
        if (normalizeName(anchor.route) === normalizeName(contract.route)) {
          put({
            edgeKind: "PRODUCES_CONTRACT",
            fromSymbol: anchor.symbol,
            toContractId: contract.contractId,
            resolution: "heuristic",
            matchBasis: "name-similarity",
            evidence: mergeEvidence(anchor.evidence, contract.evidence),
          });
        }
      }
      continue;
    }

    if (contract.sourceKind === "asyncapi" && contract.topic !== undefined) {
      for (const anchor of anchors) {
        if (anchor.topic === undefined) continue;
        if (anchor.topic !== contract.topic) continue;
        const isProducer = anchor.anchorKind === "producer";
        const isConsumer = anchor.anchorKind === "consumer";
        if (!isProducer && !isConsumer) continue;
        const direction = contract.channelDirection;
        const directionMatch =
          (isProducer && direction === "publish") || (isConsumer && direction === "subscribe");
        put({
          edgeKind: isProducer ? "PRODUCES_CONTRACT" : "CONSUMES_CONTRACT",
          fromSymbol: anchor.symbol,
          toContractId: contract.contractId,
          resolution: directionMatch ? "verified" : "heuristic",
          matchBasis: "topic-id",
          evidence: mergeEvidence(anchor.evidence, contract.evidence),
        });
      }
      continue;
    }

    if (contract.sourceKind === "sql" && contract.name.length > 0) {
      for (const anchor of anchors) {
        if (anchor.anchorKind !== "table") continue;
        const table = anchor.table;
        if (table === undefined) continue;
        if (table === contract.name) {
          put({
            edgeKind: "CONSUMES_CONTRACT",
            fromSymbol: anchor.symbol,
            toContractId: contract.contractId,
            resolution: "verified",
            matchBasis: "name-exact",
            evidence: mergeEvidence(anchor.evidence, contract.evidence),
          });
          continue;
        }
        if (normalizeName(table) === normalizeName(contract.name)) {
          put({
            edgeKind: "CONSUMES_CONTRACT",
            fromSymbol: anchor.symbol,
            toContractId: contract.contractId,
            resolution: "heuristic",
            matchBasis: "name-similarity",
            evidence: mergeEvidence(anchor.evidence, contract.evidence),
          });
        }
      }
    }
  }

  return [...pending.values()]
    .sort(compareEdges)
    .map((edge) => ({
      edgeKind: edge.edgeKind,
      fromSymbol: edge.fromSymbol,
      toContractId: edge.toContractId,
      resolution: edge.resolution,
      matchBasis: edge.matchBasis,
      evidence: edge.evidence,
    }));
}
