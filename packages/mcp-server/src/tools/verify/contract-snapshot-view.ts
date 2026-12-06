import { isContractNodeKind, type GraphNode, type SnapshotGraph } from "@causoryn/domain";
import { compareStrings, type ContractEdgeCandidate, type ContractEvidenceSpan } from "@causoryn/contracts";

/**
 * Pure reads of the contract layer of a snapshot, for the contracts check of causoryn_verify_change.
 * Nothing here touches the file system or git: it only turns the two snapshots into the list of
 * changed spec files and into the edge candidates the drift engine consumes.
 */

/** Spec path -> content hash the inventory recorded for it (the smallest, if nodes disagree). */
function specHashes(snapshot: SnapshotGraph): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const node of snapshot.nodes) {
    if (!isContractNodeKind(node.kind) || node.location === undefined) continue;
    const known = hashes.get(node.location.relativePath);
    if (known === undefined || node.location.sourceHash < known) {
      hashes.set(node.location.relativePath, node.location.sourceHash);
    }
  }
  return hashes;
}

export interface ChangedSpecPath {
  readonly relativePath: string;
  readonly inBase: boolean;
  readonly inTarget: boolean;
  /**
   * The inventory content hash the BASE snapshot recorded for the spec; absent when the base snapshot has no
   * contract of this file (the key is not written then). It lets the check ask whether the git ref holds the
   * state the base snapshot was indexed from.
   */
  readonly baseHash?: string;
}

/**
 * Spec files whose indexed content differs between the base snapshot and the working-tree projection,
 * or that carry contracts on one side only, in code point order. A spec is skipped only when both
 * snapshots recorded the same content hash for it.
 */
export function changedSpecPaths(base: SnapshotGraph, target: SnapshotGraph): ChangedSpecPath[] {
  const baseHashes = specHashes(base);
  const targetHashes = specHashes(target);
  const paths = new Set<string>([...baseHashes.keys(), ...targetHashes.keys()]);
  const changed: ChangedSpecPath[] = [];
  for (const relativePath of paths) {
    const before = baseHashes.get(relativePath);
    const after = targetHashes.get(relativePath);
    if (before !== undefined && before === after) continue;
    changed.push({
      relativePath,
      inBase: before !== undefined,
      inTarget: after !== undefined,
      ...(before === undefined ? {} : { baseHash: before }),
    });
  }
  return changed.sort((a, b) => compareStrings(a.relativePath, b.relativePath));
}

function matchBasisOf(contract: GraphNode, resolution: "verified" | "heuristic"): ContractEdgeCandidate["matchBasis"] {
  if (resolution === "heuristic") return "name-similarity";
  switch (contract.attributes["sourceKind"]) {
    case "openapi":
      return "route";
    case "asyncapi":
      return "topic-id";
    default:
      return "name-exact";
  }
}

/**
 * The PRODUCES_CONTRACT / CONSUMES_CONTRACT edges of a snapshot that point at a contract, grouped by the spec
 * file of that contract, as the candidates `detectContractDrift` takes: ONE pass over the nodes, the evidence
 * and the edges, however many spec files changed. `toContractId` is the contract node id, which the discovery
 * of the same spec file reproduces (the id does not depend on the file content). An edge with no usable
 * evidence span is dropped rather than given an invented one; a spec path with no usable edge has no entry.
 */
export function contractEdgeIndex(snapshot: SnapshotGraph): Map<string, ContractEdgeCandidate[]> {
  const nodeById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);
  const evidenceById = new Map(snapshot.evidence.map((record) => [record.id, record] as const));
  const bySpec = new Map<string, ContractEdgeCandidate[]>();
  for (const edge of snapshot.edges) {
    if (edge.kind !== "PRODUCES_CONTRACT" && edge.kind !== "CONSUMES_CONTRACT") continue;
    if (edge.resolution !== "verified" && edge.resolution !== "heuristic") continue;
    const contract = nodeById.get(edge.to);
    const from = nodeById.get(edge.from);
    if (contract === undefined || from === undefined || contract.location === undefined) continue;
    if (!isContractNodeKind(contract.kind)) continue;
    const spans: ContractEvidenceSpan[] = [];
    for (const evidenceId of edge.evidenceIds) {
      const span = evidenceById.get(evidenceId)?.span;
      if (span !== undefined && span.startLine >= 1 && span.endLine >= span.startLine) {
        spans.push({ relativePath: span.relativePath, startLine: span.startLine, endLine: span.endLine });
      }
    }
    if (spans.length === 0) continue;
    const candidate: ContractEdgeCandidate = {
      edgeKind: edge.kind,
      fromSymbol: `${from.kind}|${from.qualifiedName}|${from.location?.relativePath ?? ""}`,
      toContractId: contract.id,
      resolution: edge.resolution,
      matchBasis: matchBasisOf(contract, edge.resolution),
      evidence: spans,
    };
    const specPath = contract.location.relativePath;
    const known = bySpec.get(specPath);
    if (known === undefined) bySpec.set(specPath, [candidate]);
    else known.push(candidate);
  }
  return bySpec;
}
