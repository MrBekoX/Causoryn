import {
  cmpStr,
  normalizePosixPath,
  type ProjectedModuleEdge,
} from "./architecture-projection-types.js";

/* ------------------------------------------------------------------ */
/* Adaptive directory trie clustering                                  */
/* ------------------------------------------------------------------ */

interface DirTreeNode {
  readonly path: string;
  readonly children: Map<string, DirTreeNode>;
  readonly directFiles: Set<string>;
  totalFiles: number;
}

function makeDirNode(dirPath: string): DirTreeNode {
  return {
    path: dirPath,
    children: new Map(),
    directFiles: new Set(),
    totalFiles: 0,
  };
}

function buildFileTree(filePaths: readonly string[]): DirTreeNode {
  const root = makeDirNode("");
  for (const fp of filePaths) {
    const normalized = normalizePosixPath(fp);
    const parts = normalized.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i] ?? "";
      const nextPath = cur.path.length === 0 ? seg : `${cur.path}/${seg}`;
      let child = cur.children.get(seg);
      if (child === undefined) {
        child = makeDirNode(nextPath);
        cur.children.set(seg, child);
      }
      cur = child;
    }
    cur.directFiles.add(normalized);
  }
  const computeCounts = (node: DirTreeNode): number => {
    let total = node.directFiles.size;
    for (const child of node.children.values()) {
      total += computeCounts(child);
    }
    node.totalFiles = total;
    return total;
  };
  computeCounts(root);
  return root;
}

/** Tek çocuklu boş sarmalayıcı dizinleri (örn. `src/`, `Infrastructure/Infrastructure/`) açar. */
function unwrapSingleChild(node: DirTreeNode): DirTreeNode {
  let cur = node;
  while (cur.directFiles.size === 0 && cur.children.size === 1) {
    const only = cur.children.values().next().value as DirTreeNode | undefined;
    if (only === undefined) break;
    cur = only;
  }
  return cur;
}

/**
 * Every file under `node`, sorted. Walks the subtree with an explicit stack and
 * appends one by one (security scan F47 variant).
 */
function collectFiles(node: DirTreeNode): string[] {
  const out: string[] = [];
  const pending: DirTreeNode[] = [node];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const file of current.directFiles) out.push(file);
    for (const child of current.children.values()) pending.push(child);
  }
  return out.sort(cmpStr);
}

export interface RawCluster {
  readonly key: string;
  readonly isFileLeaf: boolean;
  readonly files: readonly string[];
  readonly treeNode?: DirTreeNode;
}

function splitCandidateChildren(cluster: RawCluster, totalRepoFiles: number, maxModules: number): RawCluster[] | null {
  if (cluster.isFileLeaf || cluster.treeNode === undefined) return null;
  const node = unwrapSingleChild(cluster.treeNode);

  if (node.children.size > 0) {
    const parts: RawCluster[] = [];
    const childKeys = [...node.children.keys()].sort(cmpStr);
    for (const k of childKeys) {
      const child = node.children.get(k);
      if (child === undefined || child.totalFiles === 0) continue;
      const unwrapped = unwrapSingleChild(child);
      parts.push({
        key: unwrapped.path,
        isFileLeaf: false,
        files: collectFiles(unwrapped),
        treeNode: unwrapped,
      });
    }
    if (node.directFiles.size > 0) {
      const direct = [...node.directFiles].sort(cmpStr);
      parts.push({
        key: node.path.length > 0 ? node.path : ".",
        isFileLeaf: true,
        files: direct,
      });
    }
    return parts.length >= 2 ? parts : null;
  }

  // Yaprak dizin: yalnızca toplam repo küçükse ve tavan aşımı yoksa dosya düzeyine böl.
  if (node.directFiles.size >= 2 && totalRepoFiles <= maxModules) {
    const files = [...node.directFiles].sort(cmpStr);
    return files.map((f) => ({
      key: f,
      isFileLeaf: true,
      files: [f],
    }));
  }
  return null;
}

export function adaptiveClusterFiles(
  filePaths: readonly string[],
  maxModules: number,
): readonly RawCluster[] {
  if (filePaths.length === 0) return [];
  const root = buildFileTree(filePaths);
  const startNode = unwrapSingleChild(root);

  let clusters: RawCluster[] = [
    {
      key: startNode.path.length > 0 ? startNode.path : ".",
      isFileLeaf: false,
      files: collectFiles(startNode),
      treeNode: startNode,
    },
  ];

  while (clusters.length < maxModules) {
    let bestIdx = -1;
    let bestParts: RawCluster[] | null = null;
    let bestFileCount = -1;
    let bestKey = "";

    for (let i = 0; i < clusters.length; i++) {
      const candidate = clusters[i];
      if (candidate === undefined) continue;
      const parts = splitCandidateChildren(candidate, filePaths.length, maxModules);
      if (parts === null) continue;
      const nextCount = clusters.length - 1 + parts.length;
      if (nextCount > maxModules) continue;

      const count = candidate.files.length;
      if (
        count > bestFileCount ||
        (count === bestFileCount && (bestIdx === -1 || cmpStr(candidate.key, bestKey) < 0))
      ) {
        bestIdx = i;
        bestParts = parts;
        bestFileCount = count;
        bestKey = candidate.key;
      }
    }

    if (bestIdx === -1 || bestParts === null) break;
    clusters = [
      ...clusters.slice(0, bestIdx),
      ...bestParts,
      ...clusters.slice(bestIdx + 1),
    ];
  }

  clusters.sort((a, b) => cmpStr(a.key, b.key));
  return clusters;
}

/** Modül yollarından ortak ön eki atarak kısa, okunur ve çakışmasız etiket üretir. */
export function buildModuleLabelsAndGroups(
  paths: readonly string[],
): {
  readonly labels: ReadonlyMap<string, string>;
  readonly groups: ReadonlyMap<string, string>;
} {
  const splitPaths = paths.map((p) => p.split("/"));
  let commonPrefixLen = 0;
  if (splitPaths.length > 1) {
    const first = splitPaths[0] ?? [];
    for (let i = 0; i < first.length - 1; i++) {
      const seg = first[i];
      if (splitPaths.every((sp) => sp.length > i + 1 && sp[i] === seg)) {
        commonPrefixLen = i + 1;
      } else {
        break;
      }
    }
  }

  const trimmedByPath = new Map<string, string[]>();
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i] ?? "";
    const segs = splitPaths[i] ?? [p];
    const trimmed = segs.slice(commonPrefixLen);
    trimmedByPath.set(p, trimmed.length > 0 ? trimmed : segs);
  }

  const groups = new Map<string, string>();
  const firstSegCounts = new Map<string, number>();
  for (const segs of trimmedByPath.values()) {
    const first = segs[0] ?? "root";
    firstSegCounts.set(first, (firstSegCounts.get(first) ?? 0) + 1);
  }

  for (const p of paths) {
    const segs = trimmedByPath.get(p) ?? [p];
    const first = segs[0] ?? "root";
    if (segs.length >= 3 && (firstSegCounts.get(first) ?? 0) >= 6) {
      groups.set(p, `${first}/${segs[1] ?? ""}`);
    } else {
      groups.set(p, first);
    }
  }

  const collapsedSegs = (segs: readonly string[]): string[] => {
    const out: string[] = [];
    for (const s of segs) {
      if (out.length === 0 || out[out.length - 1] !== s) out.push(s);
    }
    return out.length > 0 ? out : [...segs];
  };

  const labels = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const p of paths) {
    const segs = collapsedSegs(trimmedByPath.get(p) ?? [p]);
    const candidate =
      p === "."
        ? "root"
        : segs.length >= 2
          ? segs.slice(-2).join("/")
          : segs.join("/");
    counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
  }
  for (const p of paths) {
    const rawSegs = trimmedByPath.get(p) ?? [p];
    const segs = collapsedSegs(rawSegs);
    const candidate =
      p === "."
        ? "root"
        : segs.length >= 2
          ? segs.slice(-2).join("/")
          : segs.join("/");
    if ((counts.get(candidate) ?? 0) <= 1) {
      labels.set(p, candidate);
    } else {
      labels.set(p, rawSegs.join("/"));
    }
  }

  return { labels, groups };
}

/* ------------------------------------------------------------------ */
/* Iterative Tarjan SCC + Topological Layer Assignment                 */
/* ------------------------------------------------------------------ */

export interface SccResult {
  readonly components: readonly (readonly string[])[];
  readonly compOf: ReadonlyMap<string, number>;
  readonly cycleModuleIds: ReadonlySet<string>;
}

/**
 * Yinelemeli (iterative) Tarjan SCC — derin zincirlerde çağrı yığını taşmaz.
 */
export function computeModuleSccs(
  moduleIds: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): SccResult {
  const sortedIds = [...moduleIds].sort(cmpStr);
  let nextIndex = 0;
  const indexMap = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  const rawComponents: string[][] = [];

  interface Frame {
    readonly node: string;
    readonly neighbors: readonly string[];
    nextNeighbor: number;
  }

  for (const startId of sortedIds) {
    if (indexMap.has(startId)) continue;
    indexMap.set(startId, nextIndex);
    lowlink.set(startId, nextIndex);
    nextIndex += 1;
    tarjanStack.push(startId);
    onStack.add(startId);

    const callStack: Frame[] = [
      { node: startId, neighbors: adj.get(startId) ?? [], nextNeighbor: 0 },
    ];

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame === undefined) break;

      if (frame.nextNeighbor < frame.neighbors.length) {
        const w = frame.neighbors[frame.nextNeighbor];
        frame.nextNeighbor += 1;
        if (w === undefined) continue;

        if (!indexMap.has(w)) {
          indexMap.set(w, nextIndex);
          lowlink.set(w, nextIndex);
          nextIndex += 1;
          tarjanStack.push(w);
          onStack.add(w);
          callStack.push({ node: w, neighbors: adj.get(w) ?? [], nextNeighbor: 0 });
        } else if (onStack.has(w)) {
          const lowV = lowlink.get(frame.node) ?? 0;
          const idxW = indexMap.get(w) ?? 0;
          lowlink.set(frame.node, Math.min(lowV, idxW));
        }
      } else {
        callStack.pop();
        const v = frame.node;
        const lowV = lowlink.get(v) ?? 0;

        if (lowV === indexMap.get(v)) {
          const comp: string[] = [];
          for (;;) {
            const w = tarjanStack.pop();
            if (w === undefined) break;
            onStack.delete(w);
            comp.push(w);
            if (w === v) break;
          }
          comp.sort(cmpStr);
          rawComponents.push(comp);
        }

        const parent = callStack[callStack.length - 1];
        if (parent !== undefined) {
          const lowP = lowlink.get(parent.node) ?? 0;
          lowlink.set(parent.node, Math.min(lowP, lowV));
        }
      }
    }
  }

  rawComponents.sort((a, b) => cmpStr(a[0] ?? "", b[0] ?? ""));
  const compOf = new Map<string, number>();
  const cycleModuleIds = new Set<string>();
  for (let i = 0; i < rawComponents.length; i++) {
    const comp = rawComponents[i];
    if (comp === undefined) continue;
    for (const id of comp) {
      compOf.set(id, i);
      if (comp.length >= 2) cycleModuleIds.add(id);
    }
  }

  return { components: rawComponents, compOf, cycleModuleIds };
}

export function computeTopologicalLayers(
  scc: SccResult,
  edges: readonly ProjectedModuleEdge[],
): ReadonlyMap<string, number> {
  const compCount = scc.components.length;
  const dagOut = new Map<number, Set<number>>();
  const inDeg = new Array<number>(compCount).fill(0);
  for (let i = 0; i < compCount; i++) dagOut.set(i, new Set());

  for (const edge of edges) {
    const cu = scc.compOf.get(edge.from);
    const cv = scc.compOf.get(edge.to);
    if (cu === undefined || cv === undefined || cu === cv) continue;
    const outSet = dagOut.get(cu);
    if (outSet !== undefined && !outSet.has(cv)) {
      outSet.add(cv);
      inDeg[cv] = (inDeg[cv] ?? 0) + 1;
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < compCount; i++) {
    if ((inDeg[i] ?? 0) === 0) queue.push(i);
  }
  const rank = new Array<number>(compCount).fill(0);
  let head = 0;
  while (head < queue.length) {
    const u = queue[head];
    head += 1;
    if (u === undefined) continue;
    const outs = [...(dagOut.get(u) ?? [])].sort((a, b) => a - b);
    for (const v of outs) {
      rank[v] = Math.max(rank[v] ?? 0, (rank[u] ?? 0) + 1);
      inDeg[v] = (inDeg[v] ?? 1) - 1;
      if (inDeg[v] === 0) queue.push(v);
    }
  }

  const layerByModule = new Map<string, number>();
  for (let i = 0; i < compCount; i++) {
    const comp = scc.components[i];
    if (comp === undefined) continue;
    const r = rank[i] ?? 0;
    for (const modId of comp) {
      layerByModule.set(modId, r);
    }
  }
  return layerByModule;
}
