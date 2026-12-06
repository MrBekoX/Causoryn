import {
  isNameResolvableNode,
  layerEdgeFilter,
  preferCodeNodes,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";

import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  BUSINESS_FLOW_EDGE_KINDS,
  BUSINESS_FLOW_EDGE_KIND_SET,
  cmpFlow as cmp,
  CONTRACT_EDGE_KINDS,
  CONTRACT_NODE_KINDS,
  EMPTY_SEGMENT_COUNTS,
  FLOW_LIMIT_CEILINGS,
  flowSegmentCertainty as segmentCertainty,
  makeFlowGapSegment as makeGapSegment,
  requireFlowLimit as requireLimit,
  TERMINAL_NODE_KINDS,
  toFlowNodeRef as toNodeRef,
  TRUNCATED_BY_ORDER,
  weakestFlowCertainty,
  weakestFlowResolution as weakestResolution,
  type FlowAppliedLimits,
  type FlowCertainty,
  type FlowChainKind,
  type FlowSeedRef,
  type FlowSegment,
  type FlowTrace,
  type FlowTruncatedBy,
  type FlowUnresolvedSeed,
  type KeptFlow,
  type PartialFlow,
  type TraceBusinessFlowInput,
  type TraceBusinessFlowResult,
  type TraversalEntry,
} from "./business-flow-types.js";

export {
  BUSINESS_FLOW_EDGE_KINDS,
  FLOW_LIMIT_CEILINGS,
} from "./business-flow-types.js";
export type {
  FlowAppliedLimits,
  FlowCertainty,
  FlowChainKind,
  FlowEdgeDirection,
  FlowEdgeRef,
  FlowNodeRef,
  FlowSeedRef,
  FlowSegment,
  FlowSegmentCounts,
  FlowTrace,
  FlowTruncatedBy,
  FlowUnresolvedSeed,
  TraceBusinessFlowInput,
  TraceBusinessFlowResult,
} from "./business-flow-types.js";

/**
 * İş akışı izlemeyi çalıştırır: flowSeed → ileri yön kenar BFS (bounded,
 * basit yol) + kontrat node'larında ters yön kontrat kenarı izlemesi →
 * FlowSegment[] akışları. Girdi dizilerinin sırasına BAĞIMLI DEĞİLDİR:
 * komşuluklar edge.id, emisyon BFS kapanış sırasıyla kanoniktir.
 */
export function traceBusinessFlow(
  snapshot: SnapshotGraph,
  input: TraceBusinessFlowInput,
): TraceBusinessFlowResult {
  // 1) Snapshot durumu: yalnızca yayımlanabilir snapshot sorgulanır
  //    (TŞ §9: building okuma yollarında görünmez, failed yayın akışına girmez).
  const state = snapshot.meta?.state;
  if (state !== "ready" && state !== "partial") {
    throw new GraphRepositoryError(
      "graph/business-flow-snapshot-state",
      `business flow tracing only runs on a ready or partial snapshot; snapshot state: ${String(state)}`,
    );
  }

  // 2) Seed girdisi: boş/blank reddedilir (TŞ §10.2 flowSeed zorunlu).
  const flowSeed = input.flowSeed;
  if (typeof flowSeed !== "string" || flowSeed.trim().length === 0) {
    throw new GraphRepositoryError(
      "graph/business-flow-invalid-input",
      `flowSeed must not be empty: a node id or an exact qualifiedName is required: ${String(flowSeed)}`,
    );
  }

  // 3) Sınırlar: tavan (TŞ §20) aşılırsa kırpılır ve rationale düşer.
  const rationales: string[] = [];
  const limits: FlowAppliedLimits = {
    maxHops: requireLimit("maxHops", input.maxHops, FLOW_LIMIT_CEILINGS.maxHops, rationales),
    maxFlows: requireLimit("maxFlows", input.maxFlows, FLOW_LIMIT_CEILINGS.maxFlows, rationales),
    maxNodes: requireLimit("maxNodes", input.maxNodes, FLOW_LIMIT_CEILINGS.maxNodes, rationales),
  };

  // 4) boundaries doğrulaması: iş akışı sözcüğünün boş olmayan alt kümesi.
  let allowedKinds: readonly string[];
  if (input.boundaries === undefined) {
    allowedKinds = BUSINESS_FLOW_EDGE_KINDS;
  } else {
    if (!Array.isArray(input.boundaries) || input.boundaries.length === 0) {
      throw new GraphRepositoryError(
        "graph/business-flow-invalid-input",
        "boundaries must not be empty: pass a subset of BUSINESS_FLOW_EDGE_KINDS or omit the field",
      );
    }
    const invalid = input.boundaries.filter((kind) => !BUSINESS_FLOW_EDGE_KIND_SET.has(kind));
    if (invalid.length > 0) {
      throw new GraphRepositoryError(
        "graph/business-flow-invalid-input",
        `invalid boundaries member(s): ${invalid.join(", ")}; boundaries must be a subset of: ${BUSINESS_FLOW_EDGE_KINDS.join(", ")}`,
      );
    }
    allowedKinds = [...new Set(input.boundaries)].sort(cmp);
  }

  // 5) Node/kenar haritaları: ileri komşuluk + kontrat node'larında gelen
  //    kontrat kenarları (ters izleme havuzu); hepsi edge.id kanonik sırada.
  const nodeById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);
  // The derived Package/Module layer is walked only when the seed is one of its nodes (a direct
  // lookup by id); a flow from any other seed must not wander into it through CONTAINS.
  const skipsLayerEdge = layerEdgeFilter([flowSeed], nodeById);
  const outgoingByNode = new Map<string, GraphEdge[]>();
  const incomingContractByNode = new Map<string, GraphEdge[]>();
  for (const edge of snapshot.edges) {
    if (!allowedKinds.includes(edge.kind)) continue;
    if (skipsLayerEdge(edge)) continue;
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) continue; // savunma: dangling yok sayılır
    const out = outgoingByNode.get(edge.from);
    if (out === undefined) {
      outgoingByNode.set(edge.from, [edge]);
    } else {
      out.push(edge);
    }
    if (CONTRACT_EDGE_KINDS.has(edge.kind)) {
      const inc = incomingContractByNode.get(edge.to);
      if (inc === undefined) {
        incomingContractByNode.set(edge.to, [edge]);
      } else {
        inc.push(edge);
      }
    }
  }
  for (const list of outgoingByNode.values()) list.sort((a, b) => cmp(a.id, b.id));
  for (const list of incomingContractByNode.values()) list.sort((a, b) => cmp(a.id, b.id));

  // 6) Seed çözümleme: önce node kimliği, sonra tam qualifiedName. 0 eşleşme
  //    → unresolvedSeed; >1 → belirsiz (adaylarla; otomatik seçim YOK —
  //    TŞ §10.3 çekirdek karşılığı, impact.ts unresolvedTargets deseni).
  let seed: FlowSeedRef | null = null;
  let unresolvedSeed: FlowUnresolvedSeed | null = null;
  const byId = nodeById.get(flowSeed);
  if (byId !== undefined) {
    seed = toNodeRef(byId);
  } else {
    // The derived Package/Module layer is excluded first (it is structure, not a symbol); a contract node
    // (an operationId, a message name) then never competes with a code symbol of the same name.
    const byName = preferCodeNodes(
      snapshot.nodes.filter((node) => node.qualifiedName === flowSeed && isNameResolvableNode(node)),
    );
    if (byName.length === 1) {
      const node = byName[0] as GraphNode;
      seed = toNodeRef(node);
    } else if (byName.length === 0) {
      unresolvedSeed = {
        seed: flowSeed,
        reason: `seed not resolved: "${flowSeed}" was not found in the published snapshot as a node id or an exact qualifiedName`,
      };
    } else {
      const candidateIds = byName.map((node) => node.id).sort(cmp);
      unresolvedSeed = {
        seed: flowSeed,
        reason: `ambiguous seed: the exact qualifiedName "${flowSeed}" matches ${String(byName.length)} nodes (${candidateIds.join(", ")}); target it by node id`,
      };
    }
  }
  if (unresolvedSeed !== null) {
    rationales.push(unresolvedSeed.reason);
    return {
      snapshotId: snapshot.meta.id,
      seed: null,
      unresolvedSeed,
      flows: [],
      summary: {
        totalFlows: 0,
        segmentCounts: { ...EMPTY_SEGMENT_COUNTS },
      },
      truncated: false,
      truncatedBy: [],
      limits,
      rationales: [...new Set(rationales)].sort(cmp),
    };
  }
  const seedRef = seed as FlowSeedRef;

  // 7) Bounded BFS: her kısmi akış ya genişler ya kapanır; kapanışlar
  //    akış emisyonunu üretir (deterministik kapanış sırası). queuedSeen,
  //    TŞ §20 maxNodes bütçesidir: kuyruğa girmiş AYRIK node sayısını
  //    sınırlar; maxFlows yalnızca kapanan akışları sınırladığından,
  //    bütçe olmadan derin/dallanmalı zincirlerde ilk kapanışlardan önce
  //    kuyruk D^maxHops katlanarak büyüyebilirdi (impact.ts affectedSeen
  //    karşılığı).
  const kept: KeptFlow[] = [];
  let maxFlowsHit = false;
  let maxNodesHit = false;
  let budgetStop = false;
  const markBudgetStop = (): void => {
    budgetStop = true;
    if (maxNodesHit) return;
    maxNodesHit = true;
    rationales.push(
      `maxNodes=${String(limits.maxNodes)} budget exhausted (derived enqueue budget maxNodes×maxHops=${String(limits.maxNodes * limits.maxHops)}): expansion stopped and the remaining partial flows were closed as truncated (resource budget)`,
    );
  };
  const closeFlow = (
    partial: PartialFlow,
    truncated: boolean,
    cutBy: readonly FlowTruncatedBy[] = [],
  ): void => {
    if (kept.length >= limits.maxFlows) {
      if (!maxFlowsHit) {
        maxFlowsHit = true;
        rationales.push(
          `maxFlows=${String(limits.maxFlows)} ceiling reached: the remaining flow candidates were not kept (resource budget)`,
        );
      }
      return;
    }
    const terminalId = partial.nodes[partial.nodes.length - 1] as string;
    const terminal = nodeById.get(terminalId);
    if (terminal === undefined) return; // savunma: snapshot'tan gelen id
    kept.push({
      flowId: `flow:${String(kept.length + 1).padStart(4, "0")}`,
      partial,
      terminal: toNodeRef(terminal),
      truncated,
      cutBy,
    });
  };

  const queuedSeen = new Set<string>([seedRef.nodeId]);
  const enqueueBudget = limits.maxNodes * limits.maxHops;
  let enqueued = 0;
  const queue: PartialFlow[] = [
    {
      nodes: [seedRef.nodeId],
      segments: [],
      weakestCertainty: null,
      weakestResolution: null,
      sawHeuristic: false,
      reachedByContractEdge: false,
    },
  ];
  let head = 0;
  while (head < queue.length) {
    const partial = queue[head] as PartialFlow;
    head += 1;
    if (maxFlowsHit) break;
    if (budgetStop) break;
    const currentId = partial.nodes[partial.nodes.length - 1] as string;
    const current = nodeById.get(currentId);
    if (current === undefined) continue; // savunma

    // 7a) Belgeli terminal (Table/Database/SchemaContract): temiz kapanış;
    //     bu türlerden geriye doğru genişleme YAPILMAZ.
    if (TERMINAL_NODE_KINDS.has(current.kind)) {
      if (partial.segments.length === 0) {
        rationales.push(
          `terminal seed: "${current.qualifiedName}" (${current.id}) is a documented chain end (Table/Database/SchemaContract); there is no boundary crossing to trace, so no flow was produced`,
        );
        continue;
      }
      closeFlow(partial, false);
      continue;
    }

    // 7b) Genişleme adayları: ileri yön iş akışı kenarları + kontrat
    //     node'unda ters yön kontrat kenarları (consumer/producer bacakları).
    const allEntries: TraversalEntry[] = [];
    for (const edge of outgoingByNode.get(currentId) ?? []) {
      allEntries.push({ edge, nextNodeId: edge.to, direction: "forward" });
    }
    if (CONTRACT_NODE_KINDS.has(current.kind)) {
      for (const edge of incomingContractByNode.get(currentId) ?? []) {
        allEntries.push({ edge, nextNodeId: edge.from, direction: "reverse" });
      }
    }
    const entries = allEntries.filter(
      (entry) => !partial.nodes.includes(entry.nextNodeId), // basit yol koruması
    );
    entries.sort((a, b) => cmp(a.edge.id, b.edge.id));

    if (entries.length === 0) {
      if (partial.segments.length === 0) {
        // Seed'den hiç akış çıkamadı: dürüst gap akışı + rationale.
        rationales.push(
          `isolated seed: no business-flow edge leaves "${current.qualifiedName}" (${current.id}); the break is reported as a gap segment`,
        );
        closeFlow(
          {
            ...partial,
            segments: [makeGapSegment(toNodeRef(current), allowedKinds)],
            weakestCertainty: "gap",
          },
          false,
        );
        continue;
      }
      if (allEntries.length > 0) {
        // Kenar VAR ama tamamı ziyaret edilmiş node'lara dönüyor: budak,
        // kopukluk DEĞİL — temiz kapanış, gap üretilmez. Rationale gerçek
        // durumu adlandırır: kontrat node'unda tek devamın gelinen yön
        // olması devamsızlıktır (başka producer/consumer yok), düz node'da
        // döngü korumasıdır.
        if (CONTRACT_NODE_KINDS.has(current.kind)) {
          rationales.push(
            `contract has no continuation: "${current.qualifiedName}" (${current.id}) has no other producer/consumer edge (the only edge is the one the flow arrived on); the flow was closed cleanly`,
          );
        } else {
          rationales.push(
            `cycle guard: every continuation edge from "${current.qualifiedName}" (${current.id}) leads back to a node already on the path; the flow was closed cleanly`,
          );
        }
        closeFlow(partial, false);
        continue;
      }
      if (partial.reachedByContractEdge && !CONTRACT_NODE_KINDS.has(current.kind)) {
        // Event zincirinin belgeli ucu (producer/consumer sembolü): temiz.
        closeFlow(partial, false);
        continue;
      }
      // Kopukluk: dürüst gap segmentiyle kes (uydurma köprü YOK).
      const gap = makeGapSegment(toNodeRef(current), allowedKinds);
      closeFlow(
        {
          ...partial,
          segments: [...partial.segments, gap],
          weakestCertainty: weakestFlowCertainty(partial.weakestCertainty ?? "gap", "gap"),
        },
        false,
      );
      continue;
    }

    // 7c) Devam adayı var ama hop bütçesi dolu: truncated kapanış
    //     (budak, kopukluk DEĞİL — gap üretilmez; TŞ §20 truncated).
    if (partial.segments.length >= limits.maxHops) {
      closeFlow(partial, true, ["maxHops"]);
      continue;
    }

    // 7d) Genişlet: her devam bağımsız kısmi akış olur (BFS sırası kanonik).
    //     İki katmanlı bütçe: (1) AYRIK node kotası (maxNodes) — kuyruğa
    //     alınmamış node kotası dolduysa bloke; (2) türetilmiş kuyruğa-alma
    //     bütçesi (maxNodes × maxHops) — zaten kuyruğa alınmış node'lara
    //     serbest dönüşler kapanışsız yoğun grafta kuyruğu bütçesiz
    //     katlanarak büyütemez. İlk vuruşta keşif GENEL olarak durur
    //     (kota dolduysa hiçbir kısmi akış artık yeni bilgi alamaz);
    //     vurulan kısmi akış truncated kapatılır, kalanlar 7e'de
    //     drained edilir — kısmi bloklar sonucu truncated:false
    //     BIRAKAMAZ (TŞ §20 truncated sözleşmesi).
    for (const entry of entries) {
      if (!queuedSeen.has(entry.nextNodeId)) {
        if (queuedSeen.size >= limits.maxNodes) {
          markBudgetStop();
          break;
        }
        queuedSeen.add(entry.nextNodeId);
      }
      if (enqueued >= enqueueBudget) {
        markBudgetStop();
        break;
      }
      const resolution = entry.edge.resolution;
      const certainty = segmentCertainty(resolution, partial.sawHeuristic);
      const segment: FlowSegment = {
        segmentId: "pending", // kapanışta flow kimliğiyle kanonik olarak yeniden yazılır
        certainty,
        resolution,
        edge: {
          edgeId: entry.edge.id,
          kind: entry.edge.kind,
          from: entry.edge.from,
          to: entry.edge.to,
          direction: entry.direction,
          evidenceIds: [...entry.edge.evidenceIds].sort(cmp),
        },
        from: toNodeRef(current),
        to: toNodeRef(nodeById.get(entry.nextNodeId) as GraphNode),
      };
      queue.push({
        nodes: [...partial.nodes, entry.nextNodeId],
        segments: [...partial.segments, segment],
        weakestCertainty:
          partial.weakestCertainty === null
            ? certainty
            : weakestFlowCertainty(partial.weakestCertainty, certainty),
        weakestResolution: weakestResolution(partial.weakestResolution, resolution),
        sawHeuristic: partial.sawHeuristic || resolution === "heuristic",
        reachedByContractEdge: CONTRACT_EDGE_KINDS.has(entry.edge.kind),
      });
      enqueued += 1;
    }
    if (budgetStop) {
      closeFlow(partial, true, ["maxNodes"]);
    }
  }

  // 7e) Bütçe ilk vurduğunda keşif genel olarak durmuştur (kota dolduysa
  //     hiçbir kısmi akış yeni bilgi alamaz); kuyrukta kalan kısmi
  //     akışlar truncated + cutBy ["maxNodes"] ile dürüstçe kapatılır
  //     (maxFlows tavanı burada da geçerlidir).
  if (budgetStop) {
    while (head < queue.length) {
      closeFlow(queue[head] as PartialFlow, true, ["maxNodes"]);
      head += 1;
    }
  }

  // 8) segmentId'leri kapanış akış kimliğine bağla (kanonik, deterministik);
  //    chainKinds/kanıt birleşimi tekrarsız + kanonik sırada.
  const flows: FlowTrace[] = kept.map((entry) => {
    const segments = entry.partial.segments.map((segment, index) => ({
      ...segment,
      segmentId: `${entry.flowId}:seg:${String(index + 1).padStart(2, "0")}`,
    }));
    const evidenceSet = new Set<string>();
    let chainEvent = false;
    let chainRequest = false;
    for (const segment of segments) {
      if (segment.edge !== null) {
        for (const id of segment.edge.evidenceIds) evidenceSet.add(id);
        if (CONTRACT_EDGE_KINDS.has(segment.edge.kind)) {
          // Kontrat kenarının hedefi zincir ailesini belirler: Api/Event
          // kontratı event zinciri; SchemaContract (table) ise request
          // zincirinin belgeli "repository/ORM → table" bacağıdır (TŞ §14).
          if (segment.to?.kind === "SchemaContract") {
            chainRequest = true;
          } else {
            chainEvent = true;
          }
        } else {
          chainRequest = true;
        }
      }
    }
    const chainKinds: FlowChainKind[] = [];
    if (chainEvent) chainKinds.push("event");
    if (chainRequest) chainKinds.push("request");
    return {
      flowId: entry.flowId,
      seedNodeId: entry.partial.nodes[0] as string,
      chainKinds,
      hopCount: segments.length,
      certainty: entry.partial.weakestCertainty ?? "verified",
      resolution: entry.partial.weakestResolution,
      hasGap: segments.at(-1)?.certainty === "gap",
      truncated: entry.truncated,
      truncatedBy: entry.cutBy,
      terminalNode: entry.terminal,
      segments,
      evidenceIds: [...evidenceSet].sort(cmp),
    };
  });

  // 9) Özet: certainty sayımları + tavan raporu (kanonik truncatedBy sırası).
  const segmentCounts: Record<FlowCertainty, number> = { ...EMPTY_SEGMENT_COUNTS };
  for (const flow of flows) {
    for (const segment of flow.segments) segmentCounts[segment.certainty] += 1;
  }
  const truncatedBySet = new Set<FlowTruncatedBy>();
  if (maxFlowsHit) truncatedBySet.add("maxFlows");
  if (maxNodesHit) truncatedBySet.add("maxNodes");
  for (const flow of flows) {
    for (const reason of flow.truncatedBy) truncatedBySet.add(reason);
  }
  const truncatedBy = TRUNCATED_BY_ORDER.filter((reason) => truncatedBySet.has(reason));

  return {
    snapshotId: snapshot.meta.id,
    seed: seedRef,
    unresolvedSeed: null,
    flows,
    summary: {
      totalFlows: flows.length,
      segmentCounts,
    },
    truncated: maxFlowsHit || flows.some((flow) => flow.truncated),
    truncatedBy,
    limits,
    rationales: [...new Set(rationales)].sort(cmp),
  };
}
