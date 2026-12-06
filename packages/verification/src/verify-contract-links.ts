import { replaceControlCharacters } from "@causoryn/contracts";
import { isContractNodeKind, type GraphEdge, type GraphNode, type SnapshotGraph } from "@causoryn/domain";

import type { VerifyContractDriftEntry, VerifyContractLink } from "./types.js";
import { cmp, sortedUnique } from "./verify-inputs.js";

/**
 * Contract links of the changed code. Pure: two snapshots in, ordered records out.
 *
 * The contract layer of the index stores PRODUCES_CONTRACT / CONSUMES_CONTRACT edges from a code symbol
 * to a contract node. A link is reported when the code symbol sits in a file the change touched; "touched"
 * is decided by the file content hash the snapshots carry on every node, so a change that leaves a symbol's
 * attributes alone (a body edit) still counts. Spec files are never code: their own change is classified by
 * the compatibility engine, not by this module.
 *
 * Only one kind of link loss is a finding: a contract that still exists, had a producer link in the base
 * snapshot and has none left, while a lost producer link started in changed code. A producer that moved
 * to another file leaves a producer behind, so it is no finding. A lost consumer link is information only.
 */

const STATE_RANK: Readonly<Record<VerifyContractLink["state"], number>> = {
  lost: 0,
  added: 1,
  retained: 2,
};

export interface ContractLinkDerivation {
  /** Every link, most important first (lost, added, retained), then by spec path and identity. */
  readonly links: readonly VerifyContractLink[];
  /** One `risk` record per contract that lost its last producer (match key `link:<contractId>`). */
  readonly lostProducerRisks: readonly VerifyContractDriftEntry[];
}

interface LinkRecord {
  readonly key: string;
  readonly edge: GraphEdge;
  readonly from: GraphNode;
  readonly contract: GraphNode;
}

interface SnapshotIndex {
  readonly nodeIds: ReadonlySet<string>;
  readonly specPaths: ReadonlySet<string>;
  /** Content hash of each code file (smallest of the hashes its nodes carry, so the pick is order-free). */
  readonly codeHashByPath: ReadonlyMap<string, string>;
  readonly records: readonly LinkRecord[];
}

function indexSnapshot(snapshot: SnapshotGraph): SnapshotIndex {
  const nodeById = new Map<string, GraphNode>();
  const specPaths = new Set<string>();
  const codeHashByPath = new Map<string, string>();
  for (const node of snapshot.nodes) {
    nodeById.set(node.id, node);
    const location = node.location;
    if (location === undefined) continue;
    if (isContractNodeKind(node.kind)) {
      specPaths.add(location.relativePath);
      continue;
    }
    const known = codeHashByPath.get(location.relativePath);
    if (known === undefined || location.sourceHash < known) {
      codeHashByPath.set(location.relativePath, location.sourceHash);
    }
  }
  const records: LinkRecord[] = [];
  for (const edge of snapshot.edges) {
    if (edge.kind !== "PRODUCES_CONTRACT" && edge.kind !== "CONSUMES_CONTRACT") continue;
    const from = nodeById.get(edge.from);
    const contract = nodeById.get(edge.to);
    if (from === undefined || contract === undefined || !isContractNodeKind(contract.kind)) continue;
    records.push({ key: `${edge.kind}\u0000${edge.from}\u0000${edge.to}`, edge, from, contract });
  }
  return { nodeIds: new Set(nodeById.keys()), specPaths, codeHashByPath, records };
}

function changedCodePaths(base: SnapshotIndex, target: SnapshotIndex): Set<string> {
  const changed = new Set<string>();
  const paths = new Set<string>([...base.codeHashByPath.keys(), ...target.codeHashByPath.keys()]);
  for (const path of paths) {
    if (base.specPaths.has(path) || target.specPaths.has(path)) continue;
    if (base.codeHashByPath.get(path) !== target.codeHashByPath.get(path)) changed.add(path);
  }
  return changed;
}

function linkOf(record: LinkRecord, state: VerifyContractLink["state"]): VerifyContractLink {
  const { edge, from, contract } = record;
  return {
    contractId: contract.id,
    // Names and paths come from untrusted files: they are neutralised where they are written out.
    contractName: replaceControlCharacters(contract.qualifiedName),
    specPath: replaceControlCharacters(contract.location?.relativePath ?? ""),
    edgeKind: edge.kind === "PRODUCES_CONTRACT" ? "PRODUCES_CONTRACT" : "CONSUMES_CONTRACT",
    from: {
      nodeId: from.id,
      kind: from.kind,
      qualifiedName: replaceControlCharacters(from.qualifiedName),
      ...(from.location === undefined ? {} : { relativePath: replaceControlCharacters(from.location.relativePath) }),
    },
    state,
    resolution: edge.resolution === "verified" ? "verified" : "heuristic",
    evidenceIds: sortedUnique(edge.evidenceIds),
  };
}

function compareLinks(a: VerifyContractLink, b: VerifyContractLink): number {
  return (
    STATE_RANK[a.state] - STATE_RANK[b.state] ||
    cmp(a.specPath, b.specPath) ||
    cmp(a.contractId, b.contractId) ||
    cmp(a.edgeKind, b.edgeKind) ||
    cmp(a.from.qualifiedName, b.from.qualifiedName) ||
    cmp(a.from.nodeId, b.from.nodeId)
  );
}

function fromPathOf(record: LinkRecord): string | undefined {
  return record.from.location?.relativePath;
}

function isProducer(record: LinkRecord): boolean {
  return record.edge.kind === "PRODUCES_CONTRACT";
}

function producerRiskOf(contract: GraphNode, lostCount: number): VerifyContractDriftEntry {
  return {
    matchKey: `link:${contract.id}`,
    contractId: contract.id,
    name: contract.qualifiedName,
    changeKind: "modified",
    compatibility: "risk",
    summary:
      `no PRODUCES_CONTRACT link remains for ${contract.qualifiedName}: ${String(lostCount)} producer link(s) ` +
      "started in changed code in the base snapshot and none is indexed in the working tree (the producer may have " +
      "been removed or moved to a form the index does not recognise)",
  };
}

export function deriveContractLinks(base: SnapshotGraph, target: SnapshotGraph): ContractLinkDerivation {
  const baseIndex = indexSnapshot(base);
  const targetIndex = indexSnapshot(target);
  const changed = changedCodePaths(baseIndex, targetIndex);
  const baseKeys = new Set(baseIndex.records.map((record) => record.key));
  const targetKeys = new Set(targetIndex.records.map((record) => record.key));

  const links: VerifyContractLink[] = [];
  for (const record of targetIndex.records) {
    const path = fromPathOf(record);
    if (path === undefined || !changed.has(path)) continue;
    links.push(linkOf(record, baseKeys.has(record.key) ? "retained" : "added"));
  }
  const lostProducersByContract = new Map<string, { contract: GraphNode; count: number }>();
  for (const record of baseIndex.records) {
    const path = fromPathOf(record);
    if (targetKeys.has(record.key) || path === undefined || !changed.has(path)) continue;
    links.push(linkOf(record, "lost"));
    if (isProducer(record)) {
      const entry = lostProducersByContract.get(record.contract.id);
      if (entry === undefined) lostProducersByContract.set(record.contract.id, { contract: record.contract, count: 1 });
      else entry.count += 1;
    }
  }

  const targetProducerContracts = new Set(
    targetIndex.records.filter(isProducer).map((record) => record.contract.id),
  );
  const lostProducerRisks: VerifyContractDriftEntry[] = [];
  for (const [contractId, { contract, count }] of lostProducersByContract) {
    if (!targetIndex.nodeIds.has(contractId) || targetProducerContracts.has(contractId)) continue;
    lostProducerRisks.push(producerRiskOf(contract, count));
  }

  return {
    links: links.sort(compareLinks),
    lostProducerRisks: lostProducerRisks.sort((a, b) => cmp(a.matchKey, b.matchKey)),
  };
}
