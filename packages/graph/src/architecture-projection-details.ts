import type {
  Evidence,
  GraphEdge,
  GraphNode,
  SnapshotGraph,
} from "@causoryn/domain";

import type { SccResult } from "./architecture-projection-clustering.js";
import {
  cmpStr,
  CONTRACT_AND_DATA_KINDS,
  ENTRYPOINT_KINDS,
  isTestPathOrNodes,
  MAX_CONTRACTS,
  MAX_ENTRYPOINTS,
  MAX_EVIDENCE_PER_MODULE,
  MAX_KEY_SYMBOLS_PER_MODULE,
  MAX_RISK_HOTSPOTS,
  normalizePosixPath,
  SYMBOL_PRIORITY,
  type ProjectedContract,
  type ProjectedEntrypoint,
  type ProjectedEvidenceRecord,
  type ProjectedFlow,
  type ProjectedFlowStep,
  type ProjectedModule,
  type ProjectedModuleEdge,
  type ProjectedSymbolRef,
  type RiskHotspot,
} from "./architecture-projection-types.js";

export interface BuildProjectedModulesInput {
  readonly activeClusterKeys: readonly string[];
  readonly clusterNodesByKey: ReadonlyMap<string, readonly GraphNode[]>;
  readonly clusterFilesByKey: ReadonlyMap<string, readonly string[]>;
  readonly labelByKey: ReadonlyMap<string, string>;
  readonly groupByKey: ReadonlyMap<string, string>;
  readonly layerByMod: ReadonlyMap<string, number>;
  readonly fanInMap: ReadonlyMap<string, number>;
  readonly fanOutMap: ReadonlyMap<string, number>;
  readonly internalEdgeCountByMod: ReadonlyMap<string, number>;
  readonly unresolvedCountByMod: ReadonlyMap<string, number>;
  readonly evidenceIdsByMod: ReadonlyMap<string, ReadonlySet<string>>;
  readonly nodeDegree: ReadonlyMap<string, number>;
}

export function buildProjectedModules(
  input: BuildProjectedModulesInput,
): ProjectedModule[] {
  return input.activeClusterKeys.map((key) => {
    const id = `mod:${key}`;
    const nodes = input.clusterNodesByKey.get(key) ?? [];
    const files = input.clusterFilesByKey.get(key) ?? [];
    const langCounts = new Map<string, number>();
    let classes = 0;
    let interfaces = 0;
    let functions = 0;
    let methods = 0;
    let endpoints = 0;
    let handlers = 0;
    let tests = 0;
    let contracts = 0;

    for (const n of nodes) {
      if (n.language !== undefined) {
        langCounts.set(n.language, (langCounts.get(n.language) ?? 0) + 1);
      }
      if (n.kind === "Class") classes += 1;
      else if (n.kind === "Interface") interfaces += 1;
      else if (n.kind === "Function") functions += 1;
      else if (n.kind === "Method") methods += 1;
      else if (n.kind === "Endpoint") endpoints += 1;
      else if (n.kind === "Handler") handlers += 1;
      else if (n.kind === "Test") tests += 1;
      else if (CONTRACT_AND_DATA_KINDS.has(n.kind)) contracts += 1;
    }

    const sortedLangs = [...langCounts.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : cmpStr(a[0], b[0])))
      .map(([l]) => l);
    const primaryLanguage = sortedLangs[0] ?? "unknown";

    const keySymbols: ProjectedSymbolRef[] = nodes
      .filter((n) => n.kind !== "File")
      .sort((a, b) => {
        const pa = SYMBOL_PRIORITY[a.kind] ?? 20;
        const pb = SYMBOL_PRIORITY[b.kind] ?? 20;
        if (pb !== pa) return pb - pa;
        const da = input.nodeDegree.get(a.id) ?? 0;
        const db = input.nodeDegree.get(b.id) ?? 0;
        if (db !== da) return db - da;
        const q = cmpStr(a.qualifiedName, b.qualifiedName);
        return q !== 0 ? q : cmpStr(a.id, b.id);
      })
      .slice(0, MAX_KEY_SYMBOLS_PER_MODULE)
      .map((n) => ({
        nodeId: n.id,
        kind: n.kind,
        qualifiedName: n.qualifiedName,
        ...(n.location?.relativePath === undefined
          ? {}
          : { relativePath: normalizePosixPath(n.location.relativePath) }),
        ...(n.location?.startLine === undefined ? {} : { startLine: n.location.startLine }),
      }));

    const evIds = [...(input.evidenceIdsByMod.get(id) ?? [])]
      .sort(cmpStr)
      .slice(0, MAX_EVIDENCE_PER_MODULE);

    return {
      id,
      label: input.labelByKey.get(key) ?? key,
      path: key,
      group: input.groupByKey.get(key) ?? key,
      primaryLanguage,
      languages: sortedLangs,
      isTest: isTestPathOrNodes(key, nodes),
      layer: input.layerByMod.get(id) ?? 0,
      counts: {
        files: files.length,
        classes,
        interfaces,
        functions,
        methods,
        endpoints,
        handlers,
        tests,
        contracts,
        totalSymbols: nodes.filter((n) => n.kind !== "File").length,
      },
      fanIn: input.fanInMap.get(id) ?? 0,
      fanOut: input.fanOutMap.get(id) ?? 0,
      internalEdges: input.internalEdgeCountByMod.get(id) ?? 0,
      unresolvedEdges: input.unresolvedCountByMod.get(id) ?? 0,
      files,
      keySymbols,
      evidenceIds: evIds,
    };
  });
}

export function buildEntrypointsAndContracts(
  internalNodes: readonly GraphNode[],
  nodeToModuleId: ReadonlyMap<string, string>,
): {
  readonly entrypoints: readonly ProjectedEntrypoint[];
  readonly contracts: readonly ProjectedContract[];
} {
  const entrypoints: ProjectedEntrypoint[] = internalNodes
    .filter((n) => ENTRYPOINT_KINDS.has(n.kind) && nodeToModuleId.has(n.id))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "Endpoint" ? -1 : 1;
      const q = cmpStr(a.qualifiedName, b.qualifiedName);
      return q !== 0 ? q : cmpStr(a.id, b.id);
    })
    .slice(0, MAX_ENTRYPOINTS)
    .map((n) => ({
      nodeId: n.id,
      kind: n.kind,
      qualifiedName: n.qualifiedName,
      moduleId: nodeToModuleId.get(n.id) ?? "",
      ...(n.language === undefined ? {} : { language: n.language }),
      ...(n.location?.relativePath === undefined
        ? {}
        : { relativePath: normalizePosixPath(n.location.relativePath) }),
      ...(n.location?.startLine === undefined ? {} : { startLine: n.location.startLine }),
    }));

  const contracts: ProjectedContract[] = internalNodes
    .filter((n) => CONTRACT_AND_DATA_KINDS.has(n.kind) && nodeToModuleId.has(n.id))
    .sort((a, b) => {
      const k = cmpStr(a.kind, b.kind);
      if (k !== 0) return k;
      const q = cmpStr(a.qualifiedName, b.qualifiedName);
      return q !== 0 ? q : cmpStr(a.id, b.id);
    })
    .slice(0, MAX_CONTRACTS)
    .map((n) => ({
      nodeId: n.id,
      kind: n.kind,
      qualifiedName: n.qualifiedName,
      moduleId: nodeToModuleId.get(n.id) ?? "",
      ...(n.location?.relativePath === undefined
        ? {}
        : { relativePath: normalizePosixPath(n.location.relativePath) }),
      ...(n.location?.startLine === undefined ? {} : { startLine: n.location.startLine }),
    }));

  return { entrypoints, contracts };
}

export function buildDeterministicFlows(
  state: SnapshotGraph["meta"]["state"],
  sortedEdges: readonly GraphEdge[],
  nodeById: ReadonlyMap<string, GraphNode>,
  nodeToModuleId: ReadonlyMap<string, string>,
  entrypoints: readonly ProjectedEntrypoint[],
): ProjectedFlow[] {
  const deterministicFlows: ProjectedFlow[] = [];
  if (state !== "ready" && state !== "partial") return deterministicFlows;

  const flowAdj = new Map<string, string[]>();
  for (const edge of sortedEdges) {
    if (edge.resolution !== "verified") continue;
    if (edge.kind !== "ROUTES_TO" && edge.kind !== "CALLS") continue;
    let list = flowAdj.get(edge.from);
    if (list === undefined) {
      list = [];
      flowAdj.set(edge.from, list);
    }
    list.push(edge.to);
  }
  for (const list of flowAdj.values()) {
    list.sort((a, b) => {
      const na = nodeById.get(a);
      const nb = nodeById.get(b);
      const qa = na?.qualifiedName ?? a;
      const qb = nb?.qualifiedName ?? b;
      const c = cmpStr(qa, qb);
      return c !== 0 ? c : cmpStr(a, b);
    });
  }

  const endpointSeeds = entrypoints.filter((ep) => ep.kind === "Endpoint");
  const MAX_FLOWS = 8;
  const MAX_FLOW_DEPTH = 3;
  const MAX_FLOW_VISITS = 500;
  let totalVisits = 0;

  for (const ep of endpointSeeds) {
    if (deterministicFlows.length >= MAX_FLOWS || totalVisits >= MAX_FLOW_VISITS) break;
    const visited = new Set<string>([ep.nodeId]);
    const queue: Array<{ readonly id: string; readonly depth: number }> = [
      { id: ep.nodeId, depth: 0 },
    ];
    const steps: ProjectedFlowStep[] = [];
    let qHead = 0;

    while (qHead < queue.length && totalVisits < MAX_FLOW_VISITS) {
      const cur = queue[qHead];
      qHead += 1;
      if (cur === undefined || cur.depth >= MAX_FLOW_DEPTH) continue;
      for (const nextId of flowAdj.get(cur.id) ?? []) {
        if (visited.has(nextId)) continue;
        visited.add(nextId);
        totalVisits += 1;
        const stNode = nodeById.get(nextId);
        if (stNode === undefined || stNode.kind === "UnknownExternal") continue;
        const stMod = nodeToModuleId.get(nextId);
        steps.push({
          nodeId: nextId,
          ...(stMod === undefined ? {} : { moduleId: stMod }),
          kind: stNode.kind,
          qualifiedName: stNode.qualifiedName,
          depth: cur.depth + 1,
        });
        queue.push({ id: nextId, depth: cur.depth + 1 });
        if (steps.length >= 10 || totalVisits >= MAX_FLOW_VISITS) break;
      }
    }

    if (steps.length > 0) {
      deterministicFlows.push({
        id: `flow:det-${String(deterministicFlows.length + 1)}`,
        entryNodeId: ep.nodeId,
        entryModuleId: ep.moduleId,
        entryQualifiedName: ep.qualifiedName,
        steps,
      });
    }
  }

  return deterministicFlows;
}

export function buildRiskHotspots(
  projectedModules: readonly ProjectedModule[],
  scc: SccResult,
): RiskHotspot[] {
  const hotspots: RiskHotspot[] = [];
  for (const mod of projectedModules) {
    if (scc.cycleModuleIds.has(mod.id)) {
      hotspots.push({
        moduleId: mod.id,
        label: mod.label,
        reason: "cycle",
        score: 100 + mod.fanIn + mod.fanOut,
        detail: `Part of circular dependency (fanIn=${String(mod.fanIn)}, fanOut=${String(mod.fanOut)})`,
      });
    }
    if (mod.fanIn >= 4) {
      hotspots.push({
        moduleId: mod.id,
        label: mod.label,
        reason: "high-fan-in",
        score: 50 + mod.fanIn * 5,
        detail: `High incoming coupling: ${String(mod.fanIn)} modules depend on this module`,
      });
    }
    if (mod.fanOut >= 5) {
      hotspots.push({
        moduleId: mod.id,
        label: mod.label,
        reason: "high-fan-out",
        score: 40 + mod.fanOut * 4,
        detail: `High outgoing coupling: depends on ${String(mod.fanOut)} modules`,
      });
    }
    if (mod.unresolvedEdges >= 10) {
      hotspots.push({
        moduleId: mod.id,
        label: mod.label,
        reason: "unresolved-edges",
        score: 20 + Math.min(80, mod.unresolvedEdges),
        detail: `${String(mod.unresolvedEdges)} unresolved outgoing references`,
      });
    }
  }
  hotspots.sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : cmpStr(a.moduleId, b.moduleId) !== 0
        ? cmpStr(a.moduleId, b.moduleId)
        : cmpStr(a.reason, b.reason),
  );
  return hotspots.slice(0, MAX_RISK_HOTSPOTS);
}

export function buildEvidenceCatalog(
  projectedModules: readonly ProjectedModule[],
  projectedEdges: readonly ProjectedModuleEdge[],
  evidenceById: ReadonlyMap<string, Evidence>,
): Record<string, ProjectedEvidenceRecord> {
  const referencedEvidenceIds = new Set<string>();
  for (const m of projectedModules) {
    for (const eid of m.evidenceIds) referencedEvidenceIds.add(eid);
  }
  for (const e of projectedEdges) {
    for (const eid of e.evidenceIds) referencedEvidenceIds.add(eid);
  }
  const evidenceCatalog: Record<string, ProjectedEvidenceRecord> = Object.create(null) as Record<
    string,
    ProjectedEvidenceRecord
  >;
  for (const eid of [...referencedEvidenceIds].sort(cmpStr)) {
    const ev = evidenceById.get(eid);
    if (ev === undefined) continue;
    evidenceCatalog[eid] = {
      id: ev.id,
      kind: ev.kind,
      analyzerId: ev.analyzerId,
      analyzerVersion: ev.analyzerVersion,
      rationale: ev.rationale,
      ...(ev.span === undefined
        ? {}
        : {
            span: {
              relativePath: normalizePosixPath(ev.span.relativePath),
              startLine: ev.span.startLine,
              endLine: ev.span.endLine,
            },
          }),
    };
  }
  return evidenceCatalog;
}
