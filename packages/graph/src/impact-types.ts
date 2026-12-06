import {
  EDGE_KINDS,
  type EdgeKind,
  type GraphEdge,
  type NodeKind,
  type Resolution,
} from "@causoryn/domain";

import { GraphRepositoryError } from "@causoryn/domain/ports";

/** TŞ v2.1 §20 (Sayfa 22) `results` resource budget tavanları. */
export const IMPACT_LIMIT_CEILINGS: ImpactAppliedLimits = {
  maxDepth: 8,
  maxPaths: 20,
  maxNodes: 250,
};

/**
 * Default reverse-impact traversal edge kinds (Ekstazi ISSTA 2015 + CHA ECOOP 1995):
 * - Excludes `CONTAINS` so upward containment (`Workspace --CONTAINS--> File`,
 *   `Package --CONTAINS--> File`, `File --CONTAINS--> Symbol`) never pollutes impact
 *   results with container roots or unrelated siblings.
 * - Includes `INHERITS` and `IMPLEMENTS` so interface / base-class changes propagate
 *   to subclasses, implementors, and their transitive callers.
 * Callers may still explicitly opt into `CONTAINS` via `input.edgeKinds`.
 */
export const DEFAULT_IMPACT_EDGE_KINDS: readonly EdgeKind[] = EDGE_KINDS.filter(
  (kind): kind is EdgeKind => kind !== "CONTAINS",
);

export const DEFAULT_IMPACT_EDGE_KIND_SET: ReadonlySet<string> = new Set(
  DEFAULT_IMPACT_EDGE_KINDS,
);

/** Deduplicated per-edge and per-path evidence ID payload caps. */
export const MAX_IMPACT_EDGE_EVIDENCE_IDS = 8;
export const MAX_IMPACT_PATH_EVIDENCE_IDS = 16;

/** Structural container kinds excluded from downward File-target symbol seeding. */
export const CONTAINER_NODE_KINDS: ReadonlySet<string> = new Set([
  "Workspace",
  "Repository",
  "Project",
  "Module",
  "Package",
  "File",
]);

/** Max downward containment depth when seeding symbols declared inside a changed File. */
export const FILE_FORWARD_SEED_MAX_DEPTH = 2;

/** Etki sınıflaması (TŞ §13): direct | indirect | possible. */
export type ImpactCertainty = "direct" | "indirect" | "possible";

/** Kesme nedeni: hangi resource budget tavanı vuruldu (TŞ §20). */
export type ImpactTruncatedBy = "maxDepth" | "maxNodes" | "maxPaths";

/** Uygulanan sınırlar; istek tavanı aşarsa tavana kırpılır. */
export interface ImpactAppliedLimits {
  readonly maxDepth: number;
  readonly maxPaths: number;
  readonly maxNodes: number;
}

/**
 * analyzeImpact girdisi (TŞ §10.2 `causoryn_analyze_impact`: targets,
 * depth, edgeKinds çekirdek karşılığı). Hedefler yayımlanmış node kimliği
 * (`node:...`) veya TAM qualifiedName'dir; çekirdek otomatik kesinleştirme
 * yapmaz (TŞ §10.3), belirsiz ad adaylarıyla `unresolvedTargets`'a yazılır.
 */
export interface AnalyzeImpactInput {
  readonly targets: readonly string[];
  readonly maxDepth?: number;
  readonly maxPaths?: number;
  readonly maxNodes?: number;
  /** Traversal'a girecek kenar türleri; EDGE_KINDS alt kümesi. */
  readonly edgeKinds?: readonly string[];
}

/** Yoldaki tek kenar referansı: uçlar snapshot yönünde aynen taşınır. */
export interface ImpactEdgeRef {
  readonly edgeId: string;
  readonly kind: EdgeKind;
  readonly from: string;
  readonly to: string;
  readonly resolution: Resolution;
  /** Kenarın kanıt kimlikleri (açıklanabilirlik; get_evidence ile çözülür). */
  readonly evidenceIds: readonly string[];
}

/** Tek etkilenme yolu: hedeften dışa kenar zinciri + ayrı sınıflamalar. */
export interface ImpactPath {
  readonly pathId: string;
  /** Yolun kökü hedef node kimliği. */
  readonly targetNodeId: string;
  readonly endpointNodeId: string;
  readonly endpointQualifiedName: string;
  readonly endpointKind: NodeKind;
  /** Yoldaki kenar sayısı (hedef depth 0'dır; ilk bağımlı depth 1). */
  readonly depth: number;
  readonly certainty: ImpactCertainty;
  /** Zincirin en zayıf halkası: unresolved < heuristic < verified. */
  readonly resolution: Resolution;
  /** Sınırlar yüzünden devamı kesilen yol mı (TŞ §20 truncated). */
  readonly truncated: boolean;
  /** Kenar referansları hedeften dışa doğru sıralı. */
  readonly edges: readonly ImpactEdgeRef[];
  /** Yolun birleşik kanıt kimlikleri: tekrarsız, id kanonik sırada. */
  readonly evidenceIds: readonly string[];
}

/** Etkilenen node özeti: en güçlü temsilî yolun sınıflamasıyla. */
export interface ImpactAffectedNode {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  /** Bu node'a ulaşan en kısa tutulan yolun derinliği. */
  readonly minDepth: number;
  /** Bu node'a ulaşan tutulan yol sayısı (alternatif zincirler). */
  readonly pathCount: number;
  readonly certainty: ImpactCertainty;
  readonly resolution: Resolution;
  /** Temsilî yol truncated ise true. */
  readonly truncated: boolean;
  /** Temsilî yolun kanıtları (TŞ §10.3 pathEvidenceIds karşılığı). */
  readonly pathEvidenceIds: readonly string[];
  /** Bu node'a ulaşan hedef kimlikleri: tekrarsız, kanonik sırada. */
  readonly targetNodeIds: readonly string[];
}

/** certainty × resolution sayım hücresi (iki eksen ayrı tutulur). */
export interface ImpactSummaryCell {
  readonly verified: number;
  readonly heuristic: number;
  readonly unresolved: number;
}

/** Etki özeti: yol/node sayımları, certainty × resolution matrisiyle. */
export interface ImpactSummary {
  readonly paths: Readonly<Record<ImpactCertainty, number>>;
  readonly affectedNodes: Readonly<Record<ImpactCertainty, ImpactSummaryCell>>;
  readonly totalPaths: number;
  readonly totalAffectedNodes: number;
}

/** Çözümlenmiş hedef (TŞ §10.3 identifiedTargets karşılığı). */
export interface ImpactTargetRef {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
}

/** Çözülemeyen hedef + neden (otomatik kesinleştirme yapılmaz, TŞ §10.3). */
export interface ImpactUnresolvedTarget {
  readonly target: string;
  readonly reason: string;
}

/**
 * Etki analizi sonucu. Sözleşme: mutlak etki iddiası YOKTUR; her yol
 * certainty + resolution + truncated taşır; `rationales` sınırlamaları
 * açıkça raporlar (TŞ §20 "Her analiz sonucu ... warnings, truncated
 * sunar" sorgu-katmanı karşılığı).
 */
export interface ImpactResult {
  readonly snapshotId: string;
  readonly targets: readonly ImpactTargetRef[];
  readonly unresolvedTargets: readonly ImpactUnresolvedTarget[];
  readonly affectedNodes: readonly ImpactAffectedNode[];
  readonly paths: readonly ImpactPath[];
  readonly summary: ImpactSummary;
  readonly truncated: boolean;
  readonly truncatedBy: readonly ImpactTruncatedBy[];
  readonly limits: ImpactAppliedLimits;
  readonly rationales: readonly string[];
}

/** BFS kuyruğundaki kısmi yol: hedeften bugüne kadarki kenar zinciri. */
export interface PartialPath {
  readonly targetNodeId: string;
  /** [hedef, ...etkilenen]; basit yol: içinde node tekrarı yok. */
  readonly nodes: readonly string[];
  readonly edgeRefs: readonly ImpactEdgeRef[];
  readonly weakest: Resolution;
  readonly hasUnresolved: boolean;
}

export interface KeptPath {
  readonly pathId: string;
  readonly partial: PartialPath;
  readonly certainty: ImpactCertainty;
  readonly truncated: boolean;
}

export function cmpImpact(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Güç sıralaması: verified en güçlü, unresolved en zayıf (TŞ §13). */
export const RESOLUTION_STRENGTH: Readonly<Record<Resolution, number>> = {
  verified: 3,
  heuristic: 2,
  unresolved: 1,
};

export const CERTAINTY_STRENGTH_MAP: Readonly<Record<ImpactCertainty, number>> = {
  direct: 3,
  indirect: 2,
  possible: 1,
};

export function weakestImpactResolution(a: Resolution, b: Resolution): Resolution {
  return RESOLUTION_STRENGTH[a] <= RESOLUTION_STRENGTH[b] ? a : b;
}

export function requireImpactLimit(
  name: string,
  requested: number | undefined,
  ceiling: number,
  rationales: string[],
): number {
  if (requested === undefined) return ceiling;
  if (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1) {
    throw new GraphRepositoryError(
      "graph/impact-invalid-input",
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

/**
 * The depth / path / node limits of an impact analysis: an unset limit is the ceiling, an invalid
 * one (not a positive integer) throws `graph/impact-invalid-input`, one above the ceiling is
 * clamped and the clamp is added to `rationales`. The single definition of that rule:
 * `analyzeImpact` uses it, and so does a caller that skips the graph walk but must accept and
 * reject the same input (the preflight of a spec-only target).
 */
export function resolveImpactLimits(
  requested: Partial<ImpactAppliedLimits>,
  rationales: string[],
): ImpactAppliedLimits {
  return {
    maxDepth: requireImpactLimit("maxDepth", requested.maxDepth, IMPACT_LIMIT_CEILINGS.maxDepth, rationales),
    maxPaths: requireImpactLimit("maxPaths", requested.maxPaths, IMPACT_LIMIT_CEILINGS.maxPaths, rationales),
    maxNodes: requireImpactLimit("maxNodes", requested.maxNodes, IMPACT_LIMIT_CEILINGS.maxNodes, rationales),
  };
}

export function toImpactEdgeRef(edge: GraphEdge): ImpactEdgeRef {
  return {
    edgeId: edge.id,
    kind: edge.kind,
    from: edge.from,
    to: edge.to,
    resolution: edge.resolution,
    evidenceIds: [...new Set(edge.evidenceIds)]
      .sort(cmpImpact)
      .slice(0, MAX_IMPACT_EDGE_EVIDENCE_IDS),
  };
}
