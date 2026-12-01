import type {
  EdgeKind,
  GraphEdge,
  GraphNode,
  NodeKind,
  Resolution,
} from "@causoryn/domain";

import { GraphRepositoryError } from "@causoryn/domain/ports";

/** TŞ v2.1 §20 (Sayfa 22) resource budget tavanları (maxDepth/maxPaths/maxNodes). */
export const FLOW_LIMIT_CEILINGS: FlowAppliedLimits = {
  maxHops: 8,
  maxFlows: 20,
  maxNodes: 250,
};

/**
 * İş akışı sözcüğü — sprint-5 D5: zincirler yalnızca bu kenar türleri
 * üzerinde kurulur (ROUTES_TO, CALLS, PRODUCES_CONTRACT,
 * CONSUMES_CONTRACT, CONTAINS). `boundaries` bu kümenin boş olmayan alt
 * kümesidir.
 */
export const BUSINESS_FLOW_EDGE_KINDS: readonly EdgeKind[] = [
  "ROUTES_TO",
  "CALLS",
  "PRODUCES_CONTRACT",
  "CONSUMES_CONTRACT",
  "CONTAINS",
];

export const BUSINESS_FLOW_EDGE_KIND_SET: ReadonlySet<string> = new Set(BUSINESS_FLOW_EDGE_KINDS);

/** Kontrat node türleri: ters yönlü kontrat kenarı izlemesinin açıldığı türler. */
export const CONTRACT_NODE_KINDS: ReadonlySet<string> = new Set<NodeKind>([
  "ApiContract",
  "EventContract",
  "SchemaContract",
]);

/** Belgeli zincir uçları: bu türlerde zincir temiz kapanır, gap üretilmez. */
export const TERMINAL_NODE_KINDS: ReadonlySet<string> = new Set<NodeKind>([
  "Table",
  "Database",
  "SchemaContract",
]);

/** Kontrat kenarı türleri: ters yön izleme ve event zinciri sınıflaması. */
export const CONTRACT_EDGE_KINDS: ReadonlySet<string> = new Set<EdgeKind>([
  "PRODUCES_CONTRACT",
  "CONSUMES_CONTRACT",
]);

/** Segment/akış certainty sınıflaması (bkz. modül başlığı sözleşmesi). */
export type FlowCertainty = "verified" | "heuristic" | "possible" | "gap";

/** Akış zincir ailesi: request (UI→API→…→DB) ve event (producer→topic→consumer). */
export type FlowChainKind = "request" | "event";

/** Kenarın akış yönünde mi izlendiği. */
export type FlowEdgeDirection = "forward" | "reverse";

/** Kesme nedeni: hangi tavan vuruldu (TŞ §20 truncated karşılığı). */
export type FlowTruncatedBy = "maxHops" | "maxFlows" | "maxNodes";

/** Uygulanan sınırlar; istek tavanı aşarsa tavana kırpılır. */
export interface FlowAppliedLimits {
  readonly maxHops: number;
  readonly maxFlows: number;
  /** BFS'de kuyruğa alınabilecek AYRIK node bütçesi (TŞ §20 maxNodes). */
  readonly maxNodes: number;
}

/** Segment uçlarındaki node referansı (uçlar snapshot yönünde aynen taşınır). */
export interface FlowNodeRef {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
}

/** Segmentin taşıdığı kenar referansı: ham kenar aynen + izleme yönü. */
export interface FlowEdgeRef {
  readonly edgeId: string;
  readonly kind: EdgeKind;
  /** Kenarın HAM from ucu (ters izlemede akıştaki `to` uçtur). */
  readonly from: string;
  /** Kenarın HAM to ucu (ters izlemede akıştaki `from` uçtur). */
  readonly to: string;
  readonly direction: FlowEdgeDirection;
  readonly evidenceIds: readonly string[];
}

/** Tek sınır geçişi (TŞ §14 FlowSegment): kenar + kendi certainty'i. */
export interface FlowSegment {
  readonly segmentId: string;
  readonly certainty: FlowCertainty;
  /** Kendi kenarının çözümleme düzeyi; gap segmentinde null. */
  readonly resolution: Resolution | null;
  /** Geçişte izlenen kenar; gap segmentinde null (uydurma kenar yok). */
  readonly edge: FlowEdgeRef | null;
  /** Geçişin akış yönündeki başlangıç node'u (gap'te kesimin yapıldığı node). */
  readonly from: FlowNodeRef;
  /** Geçişin akış yönündeki varış node'u; gap segmentinde null. */
  readonly to: FlowNodeRef | null;
  /** Yalnızca gap segmentlerinde: dürüst kesimin gerekçesi. */
  readonly reason?: string;
}

/** Seed'den tek uçtan uca zincir: FlowSegment[] + ayrık sınıflamalar. */
export interface FlowTrace {
  readonly flowId: string;
  readonly seedNodeId: string;
  /** Akışın dokunduğu zincir aileleri; sabit kanonik sırada (event, request). */
  readonly chainKinds: readonly FlowChainKind[];
  /** Segment sayısı (gap dahil); bir sınır geçişi = 1 hop. */
  readonly hopCount: number;
  /** Zincirin en zayıf segment certainty'i. */
  readonly certainty: FlowCertainty;
  /** En zayıf gerçek kenar resolution'ı; gerçek kenar yoksa null. */
  readonly resolution: Resolution | null;
  readonly hasGap: boolean;
  /** Hop bütçesiyle kırpılan akış mı (TŞ §20 truncated). */
  readonly truncated: boolean;
  readonly truncatedBy: readonly FlowTruncatedBy[];
  /** Akış sırasındaki son gerçek node; gap'te kesimin yapıldığı node. */
  readonly terminalNode: FlowNodeRef;
  readonly segments: readonly FlowSegment[];
  /** Akışın birleşik kanıt kimlikleri: tekrarsız, kanonik sırada. */
  readonly evidenceIds: readonly string[];
}

/** Çözümlenmiş flowSeed (TŞ §10.3 identifiedTargets karşılığı). */
export interface FlowSeedRef {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
}

/** Çözülemeyen seed + neden (otomatik kesinleştirme yapılmaz). */
export interface FlowUnresolvedSeed {
  readonly seed: string;
  readonly reason: string;
}

/** Vurulan tavanların sabit kanonik sırası (TŞ §20 truncated raporu). */
export const TRUNCATED_BY_ORDER: readonly FlowTruncatedBy[] = ["maxFlows", "maxNodes", "maxHops"];

/** Segment certainty sayımı (akış özet matrisi). */
export type FlowSegmentCounts = Readonly<Record<FlowCertainty, number>>;

/**
 * trace_business_flow girdisi (TŞ §10.2: flowSeed, boundaries?, maxHops).
 */
export interface TraceBusinessFlowInput {
  readonly flowSeed: string;
  readonly boundaries?: readonly string[];
  readonly maxHops?: number;
  readonly maxFlows?: number;
  readonly maxNodes?: number;
}

/** Certainty × gap sayımı + tavan raporuyla iş akışı sonucu. */
export interface TraceBusinessFlowResult {
  readonly snapshotId: string;
  readonly seed: FlowSeedRef | null;
  readonly unresolvedSeed: FlowUnresolvedSeed | null;
  readonly flows: readonly FlowTrace[];
  readonly summary: {
    readonly totalFlows: number;
    readonly segmentCounts: FlowSegmentCounts;
  };
  /** Herhangi bir akış kırpıldı mı / maxFlows tavanı vuruldu mu. */
  readonly truncated: boolean;
  /** Vurulan tavanlar; sabit kanonik sırada (maxFlows, maxNodes, maxHops). */
  readonly truncatedBy: readonly FlowTruncatedBy[];
  readonly limits: FlowAppliedLimits;
  readonly rationales: readonly string[];
}

/** BFS kuyruğundaki kısmi akış: seed'den bugüne kadarki segment zinciri. */
export interface PartialFlow {
  /** [seed, ...varışlar]; basit yol: içinde node tekrarı yok. */
  readonly nodes: readonly string[];
  readonly segments: readonly FlowSegment[];
  readonly weakestCertainty: FlowCertainty | null;
  readonly weakestResolution: Resolution | null;
  /** Şu ana kadar heuristic segment görüldü mü (downgrade taşıyıcısı). */
  readonly sawHeuristic: boolean;
  /** Son geçiş bir kontrat kenarıyla mi yapıldı (event zinciri ucu kuralı). */
  readonly reachedByContractEdge: boolean;
}

export interface KeptFlow {
  readonly flowId: string;
  readonly partial: PartialFlow;
  readonly terminal: FlowNodeRef;
  readonly truncated: boolean;
  /** Bu akışı kırpın tavan(lar); kırpılmayan akışta boş (TŞ §20). */
  readonly cutBy: readonly FlowTruncatedBy[];
}

/** Kenar genişletme adayı: akış yönünde sıradaki node. */
export interface TraversalEntry {
  readonly edge: GraphEdge;
  readonly nextNodeId: string;
  readonly direction: FlowEdgeDirection;
}

export function cmpFlow(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Güç sıralaması: verified en güçlü, gap en zayıf (akış-bağlamlı certainty). */
const FLOW_CERTAINTY_STRENGTH: Readonly<Record<FlowCertainty, number>> = {
  verified: 4,
  heuristic: 3,
  possible: 2,
  gap: 1,
};

/** Resolution güç sıralaması: verified > heuristic > unresolved (TŞ §13). */
const RESOLUTION_STRENGTH: Readonly<Record<Resolution, number>> = {
  verified: 3,
  heuristic: 2,
  unresolved: 1,
};

export function weakestFlowCertainty(a: FlowCertainty, b: FlowCertainty): FlowCertainty {
  return FLOW_CERTAINTY_STRENGTH[a] <= FLOW_CERTAINTY_STRENGTH[b] ? a : b;
}

export function weakestFlowResolution(a: Resolution | null, b: Resolution | null): Resolution | null {
  if (a === null) return b;
  if (b === null) return a;
  return RESOLUTION_STRENGTH[a] <= RESOLUTION_STRENGTH[b] ? a : b;
}

export const EMPTY_SEGMENT_COUNTS: FlowSegmentCounts = {
  verified: 0,
  heuristic: 0,
  possible: 0,
  gap: 0,
};

export function requireFlowLimit(
  name: string,
  requested: number | undefined,
  ceiling: number,
  rationales: string[],
): number {
  if (requested === undefined) return ceiling;
  if (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1) {
    throw new GraphRepositoryError(
      "graph/business-flow-invalid-input",
      `${name} must be a positive integer: ${String(requested)}`,
    );
  }
  if (requested > ceiling) {
    rationales.push(
      `${name}=${String(requested)} exceeds the ceiling and was clamped to ${String(ceiling)} (resource budget)`,
    );
    return ceiling;
  }
  return requested;
}

export function toFlowNodeRef(node: GraphNode): FlowNodeRef {
  return { nodeId: node.id, kind: node.kind, qualifiedName: node.qualifiedName };
}

export function makeFlowGapSegment(from: FlowNodeRef, allowedKinds: readonly string[]): FlowSegment {
  return {
    segmentId: "pending", // kapanışta flow kimliğiyle kanonik olarak yeniden yazılır
    certainty: "gap",
    resolution: null,
    edge: null,
    from,
    to: null,
    reason:
      `broken chain: no business-flow edge continues from "${from.qualifiedName}" (${from.nodeId}) ` +
      `(edge kinds searched: ${allowedKinds.join(", ")}); the chain stops here and no bridge was invented`,
  };
}

/**
 * Segment certainty'i (modül başlığındaki sözleşme): kendi kenarının
 * resolution'u + üstteki heuristic geçiş bilgisi birleşiminden türetilir;
 * iki eksen (certainty/resolution) ayrı alanlarda taşınır.
 */
export function flowSegmentCertainty(
  resolution: Resolution,
  sawHeuristicUpstream: boolean,
): FlowCertainty {
  if (sawHeuristicUpstream) return "possible";
  if (resolution === "verified") return "verified";
  if (resolution === "heuristic") return "heuristic";
  return "possible"; // unresolved kenar: olası bağlantı, kesin değil
}
