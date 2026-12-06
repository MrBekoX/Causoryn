import {
  isContractNodeKind,
  isNameResolvableNode,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";

import { cmp, filePathOf } from "./graph-order.js";
import type {
  PreflightContractCheck,
  PreflightContractCounterpart,
  PreflightContractRelation,
  PreflightIdentifiedTarget,
} from "./manifest-types.js";

/**
 * Contract links of a preflight target set — the `contractChecks` records the index
 * makes possible.
 *
 * PURE: reads only the snapshot it is given, never the file system, a clock or a random source.
 * What a record says: this target produces / consumes / defines that contract, and these are the
 * code nodes on the OTHER side of it. What it never says: whether a change is compatible. A
 * preflight has no after-spec, so every record is `classification: "unknown"`, `status: "unknown"`
 * (there is no code path here that can produce any other verdict).
 *
 * Phases, each one pass: `scanContracts` (contract nodes by spec path; the caller decides the
 * spec-only case from it), then `deriveContractLinks` = index nodes, classify targets, collect
 * the edges, expand the owned members, build and cut the records. The per-contract counterpart
 * lists are cut with a bounded insertion (O(n * cap)), so a contract with 10,000 consumers costs
 * a single scan and lists ten of them.
 */

/** Node kinds whose members a target owns (reached through CONTAINS / DECLARES). */
const OWNER_KINDS: ReadonlySet<string> = new Set(["Class", "Interface", "Type", "Namespace"]);

/** Member depth below an owner: direct members are depth 1. */
const MAX_MEMBER_DEPTH = 4;

type Resolution = "verified" | "heuristic";
type Side = PreflightContractCounterpart["relation"];

function locationPathOf(node: GraphNode): string | undefined {
  return node.location?.relativePath;
}

/** A contract edge's resolution as the record reports it: only a verified edge is verified. */
function resolutionOf(resolution: string): Resolution {
  return resolution === "verified" ? "verified" : "heuristic";
}

function strongest(a: Resolution | undefined, b: Resolution): Resolution {
  return a === "verified" || b === "verified" ? "verified" : "heuristic";
}

/* ------------------------------------------------------------------ */
/* Phase 0: where the contracts are                                    */
/* ------------------------------------------------------------------ */

export interface ContractScan {
  /** Contract nodes by the spec file they are located in. */
  readonly contractsByPath: ReadonlyMap<string, readonly GraphNode[]>;
  readonly contractCount: number;
}

/** One pass over the nodes: the contract nodes, by spec path. */
export function scanContracts(snapshot: SnapshotGraph): ContractScan {
  const contractsByPath = new Map<string, GraphNode[]>();
  let contractCount = 0;
  for (const node of snapshot.nodes) {
    if (!isContractNodeKind(node.kind)) continue;
    contractCount += 1;
    const path = locationPathOf(node);
    if (path === undefined) continue;
    const list = contractsByPath.get(path);
    if (list === undefined) contractsByPath.set(path, [node]);
    else list.push(node);
  }
  return { contractsByPath, contractCount };
}

/** The subset of `paths` that hold at least one indexed contract node (specs a target defines). */
export function pathsHoldingContracts(
  scan: ContractScan,
  paths: readonly string[],
): ReadonlySet<string> {
  return new Set(paths.filter((path) => scan.contractsByPath.has(path)));
}

/* ------------------------------------------------------------------ */
/* Derivation                                                          */
/* ------------------------------------------------------------------ */

export interface DeriveContractLinksInput {
  /** Resolved targets (`identifiedTargets`): a node id is all that is read from them. */
  readonly targets: readonly PreflightIdentifiedTarget[];
  /** Authorized `targetFiles` paths; a path with contract nodes in it is a spec the target defines. */
  readonly authorizedPaths: readonly string[];
  readonly maxContractChecks: number;
  readonly maxCounterparts: number;
}

export interface ContractLinkResult {
  /** Link records, at most `maxContractChecks`, ordered by (contractName, contractId, relation). */
  readonly checks: readonly PreflightContractCheck[];
  /** Records beyond the cap (0 when nothing was cut). */
  readonly omittedChecks: number;
}

const EMPTY_RESULT: ContractLinkResult = { checks: [], omittedChecks: 0 };

/** The two sides of one contract: code node id -> resolution of its link. */
interface ContractBucket {
  readonly producers: Map<string, Resolution>;
  readonly consumers: Map<string, Resolution>;
}

interface TargetClasses {
  /** Ids the target set owns (targets, nodes of targeted files, and later the members). */
  readonly owned: Set<string>;
  /** Contract node ids the target set defines. */
  readonly defined: Set<string>;
  /** Owner-kind targets whose members are expanded through containment. */
  readonly ownerNodes: readonly GraphNode[];
  /** Files the target set covers (File targets and authorized `targetFiles`). */
  readonly targetPaths: ReadonlySet<string>;
}

function indexNodes(snapshot: SnapshotGraph): Map<string, GraphNode> {
  const nodeById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);
  return nodeById;
}

/**
 * Sorts the targets into owned / defined / owners. A contract node is DEFINED; a derived
 * Package/Module layer node owns nothing (structure, not code); every other node is owned and,
 * for an owner kind, expanded later. A spec path that holds contracts defines them.
 */
function classifyTargets(
  nodeById: ReadonlyMap<string, GraphNode>,
  scan: ContractScan,
  input: DeriveContractLinksInput,
): TargetClasses {
  const owned = new Set<string>();
  const defined = new Set<string>();
  const ownerNodes: GraphNode[] = [];
  const targetPaths = new Set<string>(input.authorizedPaths);
  for (const target of input.targets) {
    const node = nodeById.get(target.nodeId);
    if (node === undefined) continue;
    if (isContractNodeKind(node.kind)) {
      defined.add(node.id);
      continue;
    }
    if (!isNameResolvableNode(node)) continue;
    owned.add(node.id);
    if (node.kind === "File") targetPaths.add(filePathOf(node));
    if (OWNER_KINDS.has(node.kind)) ownerNodes.push(node);
  }
  for (const path of targetPaths) {
    for (const contract of scan.contractsByPath.get(path) ?? []) defined.add(contract.id);
  }
  return { owned, defined, ownerNodes, targetPaths };
}

/** Every code node located in a targeted file is owned (one pass, only when a file is targeted). */
function claimNodesOfTargetFiles(
  snapshot: SnapshotGraph,
  targetPaths: ReadonlySet<string>,
  owned: Set<string>,
): void {
  if (targetPaths.size === 0) return;
  for (const node of snapshot.nodes) {
    const path = locationPathOf(node);
    if (path === undefined || !targetPaths.has(path)) continue;
    if (isContractNodeKind(node.kind) || !isNameResolvableNode(node)) continue;
    owned.add(node.id);
  }
}

interface EdgePass {
  readonly buckets: Map<string, ContractBucket>;
  /** CONTAINS/DECLARES children of owner-kind nodes (only collected when an owner is targeted). */
  readonly childrenOf: Map<string, string[]>;
}

function addContractLink(
  buckets: Map<string, ContractBucket>,
  edge: GraphEdge,
  nodeById: ReadonlyMap<string, GraphNode>,
): void {
  const contract = nodeById.get(edge.to);
  if (contract === undefined || !isContractNodeKind(contract.kind)) return;
  const from = nodeById.get(edge.from);
  if (from === undefined || !isNameResolvableNode(from)) return;
  let bucket = buckets.get(contract.id);
  if (bucket === undefined) {
    bucket = { producers: new Map(), consumers: new Map() };
    buckets.set(contract.id, bucket);
  }
  const side = edge.kind === "PRODUCES_CONTRACT" ? bucket.producers : bucket.consumers;
  side.set(from.id, strongest(side.get(from.id), resolutionOf(edge.resolution)));
}

/** One pass over the edges: the two sides of every contract, and the owner kinds' containment. */
function collectEdges(
  snapshot: SnapshotGraph,
  nodeById: ReadonlyMap<string, GraphNode>,
  wantChildren: boolean,
): EdgePass {
  const buckets = new Map<string, ContractBucket>();
  const childrenOf = new Map<string, string[]>();
  for (const edge of snapshot.edges) {
    if (edge.kind === "PRODUCES_CONTRACT" || edge.kind === "CONSUMES_CONTRACT") {
      addContractLink(buckets, edge, nodeById);
    } else if (wantChildren && (edge.kind === "CONTAINS" || edge.kind === "DECLARES")) {
      const parent = nodeById.get(edge.from);
      if (parent === undefined || !OWNER_KINDS.has(parent.kind)) continue;
      const list = childrenOf.get(parent.id);
      if (list === undefined) childrenOf.set(parent.id, [edge.to]);
      else list.push(edge.to);
    }
  }
  return { buckets, childrenOf };
}

/**
 * The members of the owner-kind targets: everything reachable through CONTAINS/DECLARES, at most
 * `MAX_MEMBER_DEPTH` deep, wherever the member lives (a Go method or a Rust impl block can sit in
 * another file than its type). A derived Package/Module layer node and a contract node are never
 * members; a visited set ends cycles.
 *
 * One multi-source BFS: the frontier starts as ALL owners and the visited set is shared, so a
 * member reachable from many owners is expanded once. The result is the union of the per-owner
 * walks (a node is in when its shortest distance from some owner is within the depth), and the
 * work is bounded by the size of the graph, not by owners x members.
 */
export function expandOwned(
  ownerNodes: readonly GraphNode[],
  childrenOf: ReadonlyMap<string, readonly string[]>,
  nodeById: ReadonlyMap<string, GraphNode>,
  owned: Set<string>,
): void {
  const visited = new Set<string>(ownerNodes.map((owner) => owner.id));
  let frontier: string[] = [...visited];
  for (let depth = 1; depth <= MAX_MEMBER_DEPTH && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const parentId of frontier) {
      for (const childId of childrenOf.get(parentId) ?? []) {
        if (visited.has(childId)) continue;
        const child = nodeById.get(childId);
        if (child === undefined) continue;
        if (!isNameResolvableNode(child) || isContractNodeKind(child.kind)) continue;
        visited.add(childId);
        owned.add(childId);
        next.push(childId);
      }
    }
    frontier = next;
  }
}

interface LinkEntry {
  readonly contract: GraphNode;
  readonly relation: PreflightContractRelation;
  /** Resolution of the target's own link; undefined for `defines`. */
  readonly resolution: Resolution | undefined;
}

/** The target's own links, per (contract, relation): produces / consumes from owned nodes, defines. */
function buildEntries(
  buckets: ReadonlyMap<string, ContractBucket>,
  owned: ReadonlySet<string>,
  defined: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, GraphNode>,
): LinkEntry[] {
  const entries = new Map<string, LinkEntry>();
  for (const [contractId, bucket] of buckets) {
    const contract = nodeById.get(contractId);
    if (contract === undefined) continue;
    for (const relation of ["produces", "consumes"] as const) {
      const side = relation === "produces" ? bucket.producers : bucket.consumers;
      let best: Resolution | undefined;
      for (const [fromId, resolution] of side) {
        if (owned.has(fromId)) best = strongest(best, resolution);
      }
      if (best !== undefined) {
        entries.set(`${contractId}|${relation}`, { contract, relation, resolution: best });
      }
    }
  }
  for (const contractId of defined) {
    const contract = nodeById.get(contractId);
    if (contract === undefined) continue;
    entries.set(`${contractId}|defines`, { contract, relation: "defines", resolution: undefined });
  }
  return [...entries.values()].sort((a, b) => {
    const nameGap = cmp(a.contract.qualifiedName, b.contract.qualifiedName);
    if (nameGap !== 0) return nameGap;
    const idGap = cmp(a.contract.id, b.contract.id);
    return idGap !== 0 ? idGap : cmp(a.relation, b.relation);
  });
}

/* ------------------------------------------------------------------ */
/* Counterparts and the record text                                    */
/* ------------------------------------------------------------------ */

/** Total order of counterparts: name, then node id, then relation. */
function compareCounterparts(a: PreflightContractCounterpart, b: PreflightContractCounterpart): number {
  const nameGap = cmp(a.qualifiedName, b.qualifiedName);
  if (nameGap !== 0) return nameGap;
  const idGap = cmp(a.nodeId, b.nodeId);
  return idGap !== 0 ? idGap : cmp(a.relation, b.relation);
}

interface CounterpartSelection {
  readonly kept: PreflightContractCounterpart[];
  readonly producerCount: number;
  readonly consumerCount: number;
}

/**
 * The other side of a link: every code node on `sides` that the target does not own, kept
 * sorted and cut to `cap` by bounded insertion (the total is counted, never materialized).
 */
function selectCounterparts(
  bucket: ContractBucket,
  sides: readonly Side[],
  owned: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, GraphNode>,
  cap: number,
): CounterpartSelection {
  const kept: PreflightContractCounterpart[] = [];
  let producerCount = 0;
  let consumerCount = 0;
  for (const relation of sides) {
    const side = relation === "produces" ? bucket.producers : bucket.consumers;
    for (const [fromId, resolution] of side) {
      if (owned.has(fromId)) continue;
      const node = nodeById.get(fromId);
      if (node === undefined) continue;
      if (relation === "produces") producerCount += 1;
      else consumerCount += 1;
      const relativePath = locationPathOf(node);
      const candidate: PreflightContractCounterpart = {
        nodeId: node.id,
        kind: node.kind,
        qualifiedName: node.qualifiedName,
        ...(relativePath === undefined ? {} : { relativePath }),
        relation,
        resolution,
      };
      if (kept.length >= cap) {
        const last = kept[kept.length - 1];
        if (last !== undefined && compareCounterparts(candidate, last) >= 0) continue;
      }
      let at = kept.length;
      while (at > 0 && compareCounterparts(candidate, kept[at - 1] as PreflightContractCounterpart) < 0) at -= 1;
      kept.splice(at, 0, candidate);
      if (kept.length > cap) kept.pop();
    }
  }
  return { kept, producerCount, consumerCount };
}

function sideOf(relation: PreflightContractRelation): readonly Side[] {
  switch (relation) {
    case "produces":
      return ["consumes"];
    case "consumes":
      return ["produces"];
    case "defines":
      return ["produces", "consumes"];
  }
}

/**
 * The record text. The contract name comes from a spec file (untrusted): it is inserted as a
 * JSON string, so a quote, "; " or a line break inside it cannot start a clause of the sentence.
 */
function summaryOf(entry: LinkEntry, selection: CounterpartSelection): string {
  const subject = `${entry.contract.kind} ${JSON.stringify(entry.contract.qualifiedName)}`;
  const tail = "compatibility not evaluated: preflight has no after-spec";
  const resolution = entry.resolution ?? "heuristic";
  switch (entry.relation) {
    case "produces":
      return `target produces ${subject} (${resolution}); ${String(selection.consumerCount)} consumer link(s); ${tail}`;
    case "consumes":
      return `target consumes ${subject} (${resolution}); ${String(selection.producerCount)} producer link(s); ${tail}`;
    case "defines":
      return `target defines ${subject}; ${String(selection.producerCount)} producer link(s), ${String(selection.consumerCount)} consumer link(s); ${tail}`;
  }
}

function materialize(
  entry: LinkEntry,
  buckets: ReadonlyMap<string, ContractBucket>,
  owned: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, GraphNode>,
  maxCounterparts: number,
): PreflightContractCheck {
  const bucket = buckets.get(entry.contract.id) ?? { producers: new Map(), consumers: new Map() };
  const selection = selectCounterparts(bucket, sideOf(entry.relation), owned, nodeById, maxCounterparts);
  const total = selection.producerCount + selection.consumerCount;
  return {
    contractId: entry.contract.id,
    status: "unknown",
    classification: "unknown",
    summary: summaryOf(entry, selection),
    relation: entry.relation,
    contractName: entry.contract.qualifiedName,
    ...(entry.resolution === undefined ? {} : { resolution: entry.resolution }),
    ...(selection.kept.length === 0 ? {} : { counterparts: selection.kept }),
    ...(total > selection.kept.length ? { counterpartsOmitted: total - selection.kept.length } : {}),
  };
}

/** Derives the contract link records of the target set; empty when the snapshot holds no contract. */
export function deriveContractLinks(
  snapshot: SnapshotGraph,
  scan: ContractScan,
  input: DeriveContractLinksInput,
): ContractLinkResult {
  if (scan.contractCount === 0) return EMPTY_RESULT;
  const nodeById = indexNodes(snapshot);
  const targets = classifyTargets(nodeById, scan, input);
  claimNodesOfTargetFiles(snapshot, targets.targetPaths, targets.owned);
  const { buckets, childrenOf } = collectEdges(snapshot, nodeById, targets.ownerNodes.length > 0);
  expandOwned(targets.ownerNodes, childrenOf, nodeById, targets.owned);

  const ordered = buildEntries(buckets, targets.owned, targets.defined, nodeById);
  const kept = ordered.slice(0, input.maxContractChecks);
  return {
    checks: kept.map((entry) => materialize(entry, buckets, targets.owned, nodeById, input.maxCounterparts)),
    omittedChecks: ordered.length - kept.length,
  };
}
