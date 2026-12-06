import { withoutDerivedLayer, type GraphNode, type SnapshotGraph } from "@causoryn/domain";

import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  assertValidOnboardingProfile as assertValidProfile,
  compareOnboardingNodeKey as compareNodeKey,
  ComponentMinHeap,
  DEPENDENCY_EDGE_KINDS,
  FLOW_EDGE_KINDS,
  LEARNING_NODE_KINDS,
  MAX_CRITICAL_FLOW_DEPTH,
  MAX_CRITICAL_FLOW_NODES,
  MAX_RISK_AREAS,
  MAX_TEST_ENTRIES,
  MAX_UNKNOWN_EDGE_NODES,
  resolveOnboardingLimits as resolveLimits,
  tarjanStronglyConnectedComponents,
  withOnboardingRelativePath as withRelativePath,
  type GenerateOnboardingInput,
  type LearningStep,
  type OnboardingCriticalFlow,
  type OnboardingEntry,
  type OnboardingModuleStat,
  type OnboardingReport,
  type OnboardingRiskArea,
  type OnboardingTestEntry,
  type OnboardingUnknownEdges,
  type OnboardingWarning,
} from "./onboarding-types.js";

export { ONBOARDING_LIMIT_CEILINGS } from "./onboarding-types.js";
export type {
  GenerateOnboardingInput,
  LearningStep,
  OnboardingCriticalFlow,
  OnboardingEntry,
  OnboardingLimits,
  OnboardingModuleStat,
  OnboardingProfile,
  OnboardingReport,
  OnboardingRiskArea,
  OnboardingTestEntry,
  OnboardingUnknownEdges,
  OnboardingWarning,
} from "./onboarding-types.js";

/**
 * Onboarding raporu üretir: saf, deterministik, JSON'a serileştirilebilir.
 * Girdi node/edge dizilerinin sırası çıktıyı etkilemez; tüm bölümler
 * kanonik (leksik veya sayısal, tie-break leksik) sıradadır.
 */
export function generateOnboarding(
  fullSnapshot: SnapshotGraph,
  input: GenerateOnboardingInput,
): OnboardingReport {
  assertValidProfile(input.profile);
  const { limits, clampWarnings } = resolveLimits(input.profile, input.limits);
  // Every section but `topModules` reads the snapshot as it was before the derived Package/Module
  // layer (degrees, entry points, learning order, flows, tests, risk areas); `topModules` reads
  // the full snapshot.
  const snapshot = withoutDerivedLayer(fullSnapshot);
  // Snapshot durumu: yalnızca yayımlanabilir snapshot işlenir (TŞ §9:
  // building okuma yollarında görünmez, failed yayın akışına girmez).
  // Bellek deposu bunu publish'te garanti eder; saf çekirdek doğrudan
  // çağrılabildiğinden aynı koruma burada da vardır (kardeş analyzeImpact:
  // graph/impact-snapshot-state — denetim bulgusu 1).
  const state = snapshot.meta.state;
  if (state !== "ready" && state !== "partial") {
    throw new GraphRepositoryError(
      "graph/onboarding-snapshot-state",
      `onboarding only runs on a ready or partial snapshot; snapshot state: ${String(state)}`,
    );
  }

  // 1) Node indeksi ve dereceler: O(V+E); tüm kenar türleri/çözümler sayılır.
  const nodesById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodesById.set(node.id, node);
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  for (const node of snapshot.nodes) {
    inDegree.set(node.id, 0);
    outDegree.set(node.id, 0);
  }
  for (const edge of snapshot.edges) {
    outDegree.set(edge.from, (outDegree.get(edge.from) ?? 0) + 1);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const warnings: OnboardingWarning[] = [...clampWarnings];

  // 2) Giriş noktaları: endpoint node'ları + giriş derecesi 0, giden akışı
  //    olan sınıflar (düşük dereeli yüksek önemli). Endpoint yoksa uyarı.
  const sortedNodes = [...snapshot.nodes].sort(compareNodeKey);
  const endpointEntries: OnboardingEntry[] = [];
  const classCandidates: { node: GraphNode; outDegree: number }[] = [];
  for (const node of sortedNodes) {
    const outgoing = outDegree.get(node.id) ?? 0;
    const incoming = inDegree.get(node.id) ?? 0;
    if (node.kind === "Endpoint") {
      endpointEntries.push({
        ...withRelativePath(node, {
          nodeId: node.id,
          kind: node.kind,
          qualifiedName: node.qualifiedName,
          reason: "endpoint-node",
        }),
      });
    } else if (node.kind === "Class" && incoming === 0 && outgoing > 0) {
      classCandidates.push({ node, outDegree: outgoing });
    }
  }
  const entryPoints: OnboardingEntry[] = [...endpointEntries];
  if (endpointEntries.length > 0) {
    const classSlots = Math.max(0, limits.entryPointLimit - entryPoints.length);
    const selectedClasses = classCandidates
      .sort(
        (a, b) =>
          b.outDegree - a.outDegree || compareNodeKey(a.node, b.node),
      )
      .slice(0, classSlots)
      .map(({ node }) => ({
        ...withRelativePath(node, {
          nodeId: node.id,
          kind: node.kind,
          qualifiedName: node.qualifiedName,
          reason: "low-degree-high-importance-class",
        }),
      }));
    entryPoints.push(...selectedClasses);
  } else if (snapshot.nodes.length > 0) {
    warnings.push({
      code: "onboarding/no-entry-endpoint",
      message:
        "No Endpoint node was found in the snapshot, so entry points could not be derived. " +
        "Unresolved edge endpoints are reported in the riskAreas section.",
    });
  }
  entryPoints.sort((a, b) => {
    if (a.reason !== b.reason) return a.reason < b.reason ? -1 : 1;
    if (a.qualifiedName !== b.qualifiedName) {
      return a.qualifiedName < b.qualifiedName ? -1 : 1;
    }
    return a.nodeId < b.nodeId ? -1 : 1;
  });

  // 3) Top modules (Module nodes of the derived Package/Module layer, gap G2). Rank: dependency
  //    degree (fan-in + fan-out over every edge except CONTAINS, i.e. the module DEPENDS_ON
  //    graph) descending, then the number of nodes the module contains descending, then the
  //    lexical node key. Structural containment (Package -> Module, Module -> File) is not
  //    centrality: counting it would rank the biggest directory first whatever it depends on.
  const totalNodes = fullSnapshot.nodes.length;
  const moduleNodes = fullSnapshot.nodes.filter((node) => node.kind === "Module").sort(compareNodeKey);
  const moduleIds = new Set(moduleNodes.map((node) => node.id));
  const moduleFanIn = new Map<string, number>();
  const moduleFanOut = new Map<string, number>();
  const moduleContained = new Map<string, number>();
  for (const edge of fullSnapshot.edges) {
    if (edge.kind === "CONTAINS") {
      if (moduleIds.has(edge.from)) {
        moduleContained.set(edge.from, (moduleContained.get(edge.from) ?? 0) + 1);
      }
      continue;
    }
    if (moduleIds.has(edge.from)) moduleFanOut.set(edge.from, (moduleFanOut.get(edge.from) ?? 0) + 1);
    if (moduleIds.has(edge.to)) moduleFanIn.set(edge.to, (moduleFanIn.get(edge.to) ?? 0) + 1);
  }
  const moduleCandidates = moduleNodes.map((node) => {
    const incoming = moduleFanIn.get(node.id) ?? 0;
    const outgoing = moduleFanOut.get(node.id) ?? 0;
    return {
      node,
      degree: incoming + outgoing,
      inDegree: incoming,
      outDegree: outgoing,
      contained: moduleContained.get(node.id) ?? 0,
    };
  });
  const topModules: OnboardingModuleStat[] = moduleCandidates
    .sort(
      (a, b) =>
        b.degree - a.degree ||
        b.contained - a.contained ||
        compareNodeKey(a.node, b.node),
    )
    .slice(0, limits.topModuleCount)
    .map(({ node, degree, inDegree: incoming, outDegree: outgoing }) => ({
      ...withRelativePath(node, {
        nodeId: node.id,
        qualifiedName: node.qualifiedName,
        degree,
        inDegree: incoming,
        outDegree: outgoing,
        centrality: degree / Math.max(1, totalNodes - 1),
      }),
    }));

  // 4) Öğrenme sırası: bağımlılık önce; SCC'ler tek adım (Tarjan + Kahn).
  const learningCandidates = sortedNodes.filter((node) =>
    LEARNING_NODE_KINDS.has(node.kind),
  );
  const dependencyAdjacency = new Map<string, string[]>();
  const dependencyEdges: { from: string; to: string }[] = [];
  for (const node of learningCandidates) dependencyAdjacency.set(node.id, []);
  for (const edge of snapshot.edges) {
    if (!DEPENDENCY_EDGE_KINDS.has(edge.kind)) continue;
    if (edge.resolution === "unresolved") continue; // spekülatif kısıt yok
    if (!dependencyAdjacency.has(edge.from)) continue;
    if (!dependencyAdjacency.has(edge.to)) continue;
    dependencyAdjacency.get(edge.from)?.push(edge.to);
    dependencyEdges.push({ from: edge.from, to: edge.to });
  }
  // Komşu listelerini kanonik sıraya sabitle (DFS sırası deterministik).
  for (const neighbors of dependencyAdjacency.values()) {
    neighbors.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  const rawComponents = tarjanStronglyConnectedComponents(dependencyAdjacency);
  const membersOf = new Map<string, GraphNode[]>();
  for (const component of rawComponents) {
    const members = component
      .map((id) => nodesById.get(id))
      .filter((node): node is GraphNode => node !== undefined)
      .sort(compareNodeKey);
    const representative = members[0];
    if (representative === undefined) continue;
    membersOf.set(representative.id, members);
  }
  // Bileşen kimlikleri: representative leksik sırasına göre 0-based.
  const orderedReps = [...membersOf.keys()].sort((a, b) => {
    const nodeA = nodesById.get(a);
    const nodeB = nodesById.get(b);
    if (nodeA === undefined || nodeB === undefined) return a < b ? -1 : 1;
    return compareNodeKey(nodeA, nodeB);
  });
  const componentIdOf = new Map<string, number>();
  const componentMembers = new Map<number, readonly GraphNode[]>();
  orderedReps.forEach((repId, index) => {
    componentIdOf.set(repId, index);
    componentMembers.set(index, membersOf.get(repId) ?? []);
    for (const member of membersOf.get(repId) ?? []) {
      componentIdOf.set(member.id, index);
    }
  });

  // Yoğunlaştırılmış "öğrenme-sonrası" kenarları: A→B bağımlılık kenarı,
  // B bileşeni A bileşeninden önce öğrenilir (B_comp → A_comp).
  const condensationEdges = new Set<string>();
  const condensationOut = new Map<number, number[]>();
  const condensationIn = new Map<number, number>();
  for (let index = 0; index < orderedReps.length; index += 1) {
    condensationOut.set(index, []);
    condensationIn.set(index, 0);
  }
  for (const { from, to } of dependencyEdges) {
    const fromComp = componentIdOf.get(from);
    const toComp = componentIdOf.get(to);
    if (fromComp === undefined || toComp === undefined || fromComp === toComp) {
      continue;
    }
    // from (bağımlı) to'dan SONRA öğrenilir: to_comp → from_comp.
    const key = `${toComp}->${fromComp}`;
    if (condensationEdges.has(key)) continue;
    condensationEdges.add(key);
    condensationOut.get(toComp)?.push(fromComp);
    condensationIn.set(fromComp, (condensationIn.get(fromComp) ?? 0) + 1);
  }
  for (const neighbors of condensationOut.values()) neighbors.sort((a, b) => a - b);

  // Kahn: among the ready components the one whose representative is
  // lexically smallest is taken next (deterministic tie-break). Component
  // ids are assigned in that lexical order, so a min-heap on the id gives the
  // same order in O((V + E) log V) instead of re-sorting the ready list on
  // every step.
  const ready = new ComponentMinHeap();
  for (const [comp, incomingCount] of condensationIn) {
    if (incomingCount === 0) ready.push(comp);
  }
  const orderedComponents: number[] = [];
  while (ready.size > 0) {
    const next = ready.pop();
    if (next === undefined) break;
    orderedComponents.push(next);
    for (const neighbor of condensationOut.get(next) ?? []) {
      const remaining = (condensationIn.get(neighbor) ?? 1) - 1;
      condensationIn.set(neighbor, remaining);
      if (remaining === 0) ready.push(neighbor);
    }
  }

  const learningOrder: LearningStep[] = [];
  let orderNumber = 0;
  for (const comp of orderedComponents) {
    const members = componentMembers.get(comp) ?? [];
    for (const member of members) {
      orderNumber += 1;
      if (learningOrder.length >= limits.maxLearningSteps) break;
      learningOrder.push({
        ...withRelativePath(member, {
          order: orderNumber,
          nodeId: member.id,
          kind: member.kind,
          qualifiedName: member.qualifiedName,
          componentId: comp,
          componentSize: members.length,
        }),
      });
    }
    if (learningOrder.length >= limits.maxLearningSteps) break;
  }
  const totalLearningSteps = orderedComponents.reduce(
    (sum, comp) => sum + (componentMembers.get(comp)?.length ?? 0),
    0,
  );
  if (totalLearningSteps > limits.maxLearningSteps) {
    warnings.push({
      code: "onboarding/learning-order-truncated",
      message: `Learning order was clamped to the ceiling: showing ${limits.maxLearningSteps}/${totalLearningSteps} steps.`,
    });
  }

  // 5) Kritik akışlar (yalnızca maintainer): endpoint → verified zincir.
  // Tek zincir izlenir: her derinlikte leksik en küçük komşu seçilir
  // (deterministik; tüm komşu ağacı raporlanmaz, o trace/explorer işidir).
  const outgoingFlow = new Map<string, { to: string; name: string }[]>();
  if (input.profile === "maintainer") {
    for (const edge of snapshot.edges) {
      if (!FLOW_EDGE_KINDS.has(edge.kind)) continue;
      if (edge.resolution !== "verified") continue;
      const toNode = nodesById.get(edge.to);
      if (toNode === undefined) continue;
      const list = outgoingFlow.get(edge.from) ?? [];
      list.push({ to: edge.to, name: toNode.qualifiedName });
      outgoingFlow.set(edge.from, list);
    }
    for (const list of outgoingFlow.values()) {
      list.sort((a, b) =>
        a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.to < b.to ? -1 : 1,
      );
    }
  }
  const criticalFlows: OnboardingCriticalFlow[] = [];
  if (input.profile === "maintainer") {
    let visitedBudget = MAX_CRITICAL_FLOW_NODES;
    for (const endpoint of sortedNodes) {
      if (criticalFlows.length >= limits.maxCriticalFlows) break;
      if (endpoint.kind !== "Endpoint") continue;
      if (visitedBudget <= 0) break;
      const steps: { nodeId: string; qualifiedName: string; depth: number }[] = [];
      const visited = new Set<string>([endpoint.id]);
      let current: { id: string; name: string } | undefined = {
        id: endpoint.id,
        name: endpoint.qualifiedName,
      };
      for (let depth = 1; depth <= MAX_CRITICAL_FLOW_DEPTH; depth += 1) {
        const nextStep = (outgoingFlow.get(current?.id ?? "") ?? []).find(
          (neighbor) => !visited.has(neighbor.to),
        );
        if (nextStep === undefined) break;
        visited.add(nextStep.to);
        visitedBudget -= 1;
        const target = nodesById.get(nextStep.to);
        if (target === undefined) break;
        steps.push({
          nodeId: target.id,
          qualifiedName: target.qualifiedName,
          depth,
        });
        current = { id: target.id, name: target.qualifiedName };
      }
      if (steps.length > 0) {
        criticalFlows.push({
          entryNodeId: endpoint.id,
          entryQualifiedName: endpoint.qualifiedName,
          steps,
        });
      }
    }
  }

  // 6) Testler (yalnızca maintainer): Test node'ları + TESTS hedefleri.
  const tests: OnboardingTestEntry[] = [];
  if (input.profile === "maintainer") {
    const testedTargets = new Map<string, string[]>();
    for (const edge of snapshot.edges) {
      if (edge.kind !== "TESTS") continue;
      const fromNode = nodesById.get(edge.from);
      const toNode = nodesById.get(edge.to);
      if (fromNode?.kind !== "Test" || toNode === undefined) continue;
      const list = testedTargets.get(fromNode.id) ?? [];
      if (!list.includes(toNode.qualifiedName)) {
        list.push(toNode.qualifiedName);
      }
      testedTargets.set(fromNode.id, list);
    }
    for (const node of sortedNodes) {
      if (tests.length >= MAX_TEST_ENTRIES) break;
      if (node.kind !== "Test") continue;
      tests.push({
        nodeId: node.id,
        qualifiedName: node.qualifiedName,
        testedQualifiedNames: (testedTargets.get(node.id) ?? []).sort(),
      });
    }
  }

  // 7) Bilinmeyen kenarlar (intermediate/maintainer): çözüm düzeyine göre.
  const unknownEdges: OnboardingUnknownEdges[] = [];
  if (input.profile === "intermediate" || input.profile === "maintainer") {
    for (const resolution of ["heuristic", "unresolved"] as const) {
      const affected = new Set<string>();
      let count = 0;
      for (const edge of snapshot.edges) {
        if (edge.resolution !== resolution) continue;
        count += 1;
        const fromNode = nodesById.get(edge.from);
        const toNode = nodesById.get(edge.to);
        if (fromNode !== undefined) affected.add(fromNode.qualifiedName);
        if (toNode !== undefined) affected.add(toNode.qualifiedName);
      }
      if (count === 0) continue;
      unknownEdges.push({
        resolution,
        edgeCount: count,
        affectedNodes: [...affected].sort().slice(0, MAX_UNKNOWN_EDGE_NODES),
      });
    }
  }

  // 8) Riskli alanlar: unresolved kenar uçları (her profilde).
  const unresolvedCount = new Map<string, number>();
  for (const edge of snapshot.edges) {
    if (edge.resolution !== "unresolved") continue;
    for (const endpointId of [edge.from, edge.to]) {
      unresolvedCount.set(
        endpointId,
        (unresolvedCount.get(endpointId) ?? 0) + 1,
      );
    }
  }
  const riskAreas: OnboardingRiskArea[] = sortedNodes
    .filter((node) => (unresolvedCount.get(node.id) ?? 0) > 0)
    .map((node) => ({
      nodeId: node.id,
      kind: node.kind,
      qualifiedName: node.qualifiedName,
      unresolvedEdgeCount: unresolvedCount.get(node.id) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.unresolvedEdgeCount - a.unresolvedEdgeCount ||
        (a.qualifiedName !== b.qualifiedName
          ? a.qualifiedName < b.qualifiedName
            ? -1
            : 1
          : a.nodeId < b.nodeId
            ? -1
            : 1),
    )
    .slice(0, MAX_RISK_AREAS);

  return {
    profile: input.profile,
    snapshotId: snapshot.meta.id,
    snapshotState: snapshot.meta.state,
    entryPoints,
    topModules,
    learningOrder,
    criticalFlows,
    tests,
    unknownEdges,
    riskAreas,
    warnings,
  };
}
