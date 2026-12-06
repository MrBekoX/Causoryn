import { compareEdges } from "./order.js";
import type {
  ContractCandidate,
  ContractEdgeCandidate,
  ContractEvidenceSpan,
  ServiceAnchor,
} from "./types.js";

/**
 * Saf eşleştirme çekirdeği — TŞ §11: "Farklı kaynaklar arasında
 * produces/consumes edge'i yalnızca net isim, route veya schema kimliği
 * varsa verified; isim benzerliğine dayalı eşleşmeler heuristic olur."
 *
 * Kurallar (belgeli, deterministik; girdi sırasından bağımsız çıktı):
 * 1. openapi sözleşmesi × endpoint ankrajı: method eşit VE route şekli
 *    eşdeğer VE sabit segmentler birebir → verified PRODUCES (basis route).
 *    Param segmentleri ({x} / :y) çapraz eşleşir; literal case farkı →
 *    heuristic (basis name-similarity). Segman sayısı farklı → kenar yok.
 * 2. asyncapi sözleşmesi × producer/consumer ankrajı: topic birebir →
 *    verified (basis topic-id); yön çelişkisi (consumer ↔ publish-only) →
 *    heuristic CONSUMES/PRODUCES. Farklı topic → kenar yok.
 * 3. sql sözleşmesi × table ankrajı: ham isim birebir → verified CONSUMES
 *    (basis name-exact); yalnızca case/separator normalize eşitliği →
 *    heuristic (basis name-similarity). Diğer zayıf benzerlik kenar ÜRETMEZ.
 * 4. Kaynak türü sınırı: endpoint↔openapi, producer/consumer↔asyncapi,
 *    table↔sql dışı çiftler eşleşmez (json-schema/protobuf SchemaContract
 *    ve graphql Schema/ApiContract adayları — QUERY/MUTATION/SUBSCRIPTION
 *    operasyonları dahil — bu çekirdekte kenar üretmez). TŞ §11'in "schema kimliği"
 *    verified tabanı D1'de henüz ÜRETİLMİYOR: schema-id tabanlı bağlama,
 *    ServiceAnchor'a schemaId alanının eklenmesiyle D2/D3 diliminde
 *    kapanacaktır (bkz. types.ts ServiceAnchor seam notu).
 * 5. Aynı (edgeKind, fromSymbol, toContractId) için birden fazla aday
 *    doğarsa verified > heuristic kazanır; kanıtlar birleştirilir.
 *
 * Karmaşıklık (WP7b, inceleme SEC-1): ankrajlar bir kez kovalanır (METHOD+rota şekli,
 * METHOD+normalize rota, topic, tablo adı, normalize tablo adı); bir sözleşme yalnızca kendi
 * kovasındaki ankrajlarla `evaluatePair` ile (eski kuralın birebir aynısı) karşılaştırılır.
 * Kova yalnızca GEREKLİ koşulu uygular, karar `evaluatePair`'dedir; bu yüzden çıktı eski
 * O(sözleşme × ankraj) eşleştiricinin çıktısıyla birebir aynıdır (test: referans eşleştirici).
 * `matchContractEdgesBounded` ek olarak aday çift bütçesi uygular: bütçe aşılırsa önce verified
 * kenarlar, sonra heuristic kenarlar, deterministik sırada ve en çok `maxEdges` anahtara kadar
 * üretilir; kalan fan-out gerçekleştirilmez.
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

/**
 * Route şekil eşdeğerliği: segment sayısı eşit; her segment ya çift taraflı
 * param ya birebir aynı literal.
 */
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

/** Kova anahtarı: `routesShapeEqual` ile aynı denklik sınıfı (param segmentleri `{}`'e iner). */
function routeShapeKey(route: string): string {
  return routeSegments(route)
    .map((segment) => (isParamSegment(segment) ? "{}" : segment))
    .join("/");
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

/** Tek (sözleşme, ankraj) çiftinin kararı: eski eşleştiricinin kuralları, değiştirilmeden. */
function evaluatePair(contract: ContractCandidate, anchor: ServiceAnchor): PendingEdge | undefined {
  if (contract.sourceKind === "openapi" && contract.method !== undefined && contract.route !== undefined) {
    if (anchor.anchorKind !== "endpoint") return undefined;
    if (anchor.method === undefined || anchor.route === undefined) return undefined;
    if (anchor.method.toUpperCase() !== contract.method.toUpperCase()) return undefined;
    // Denetim bulgusu: routeLiteralsExact'in kabul kümesi routesShapeEqual
    // ile birebir aynıdır (string eşitliği param-ness eşitliğini ima
    // eder) — tek koşul yeterlidir, ikinci çağrı ölü ağırlıktı.
    if (routesShapeEqual(anchor.route, contract.route)) {
      return pendingOf("PRODUCES_CONTRACT", anchor, contract, "verified", "route");
    }
    if (normalizeName(anchor.route) === normalizeName(contract.route)) {
      return pendingOf("PRODUCES_CONTRACT", anchor, contract, "heuristic", "name-similarity");
    }
    return undefined;
  }

  if (contract.sourceKind === "asyncapi" && contract.topic !== undefined) {
    if (anchor.topic === undefined) return undefined;
    if (anchor.topic !== contract.topic) return undefined; // net topic kimliği; zayıf benzerlik kenar üretmez
    const isProducer = anchor.anchorKind === "producer";
    const isConsumer = anchor.anchorKind === "consumer";
    if (!isProducer && !isConsumer) return undefined;
    const direction = contract.channelDirection;
    const directionMatch =
      (isProducer && direction === "publish") || (isConsumer && direction === "subscribe");
    return pendingOf(
      isProducer ? "PRODUCES_CONTRACT" : "CONSUMES_CONTRACT",
      anchor,
      contract,
      directionMatch ? "verified" : "heuristic",
      "topic-id",
    );
  }

  if (contract.sourceKind === "sql" && contract.name.length > 0) {
    if (anchor.anchorKind !== "table") return undefined;
    const table = anchor.table;
    if (table === undefined) return undefined;
    if (table === contract.name) {
      return pendingOf("CONSUMES_CONTRACT", anchor, contract, "verified", "name-exact");
    }
    if (normalizeName(table) === normalizeName(contract.name)) {
      return pendingOf("CONSUMES_CONTRACT", anchor, contract, "heuristic", "name-similarity");
    }
  }
  return undefined;
}

function pendingOf(
  edgeKind: PendingEdge["edgeKind"],
  anchor: ServiceAnchor,
  contract: ContractCandidate,
  resolution: PendingEdge["resolution"],
  matchBasis: PendingEdge["matchBasis"],
): PendingEdge {
  return {
    edgeKind,
    fromSymbol: anchor.symbol,
    toContractId: contract.contractId,
    resolution,
    matchBasis,
    evidence: mergeEvidence(anchor.evidence, contract.evidence),
  };
}

/**
 * One accumulated edge. `evidence` is OWNED (safe to append to) only once `seen` exists; before the
 * first merge it is the caller's array and is never mutated.
 */
interface AccumulatedEdge {
  readonly head: PendingEdge;
  evidence: ContractEvidenceSpan[];
  /** Evidence keys of `evidence` (built on the first merge of a key). */
  seen: Set<string> | undefined;
}

/** Appends the spans of `from` that `seen` has not met yet to `into`, first occurrence kept. */
function appendNewEvidence(
  from: readonly ContractEvidenceSpan[],
  into: ContractEvidenceSpan[],
  seen: Set<string>,
): void {
  for (const span of from) {
    const spanKey = evidenceKey(span);
    if (!seen.has(spanKey)) {
      seen.add(spanKey);
      into.push(span);
    }
  }
}

/**
 * Anahtar başına tek kenar; verified > heuristic kazanır, kanıtlar sıra korunarak birleşir.
 *
 * Merging is amortised O(new spans): while the existing edge stays the winner (every case except
 * the one heuristic -> verified replacement a key can see) the new spans are appended in place
 * against a per-key set of evidence keys, so k anchors on one key cost O(k) instead of O(k^2)
 * (review R2-C1). The list is exactly what the original `[...winner.evidence, ...loser.evidence]`
 * rebuild produced (same order, same de-duplication).
 */
class EdgeAccumulator {
  private readonly pending = new Map<string, AccumulatedEdge>();

  /** true: kenar kabul edildi; false: yeni bir anahtar gerekti ama `maxKeys` doldu (kenar düştü). */
  put(edge: PendingEdge, maxKeys: number): boolean {
    const key = edge.edgeKind + "|" + edge.fromSymbol + "|" + edge.toContractId;
    const existing = this.pending.get(key);
    if (existing === undefined) {
      if (this.pending.size >= maxKeys) return false;
      this.pending.set(key, { head: edge, evidence: edge.evidence, seen: undefined });
      return true;
    }
    if (existing.head.resolution === "verified" || edge.resolution !== "verified") {
      // The existing edge stays the winner: its evidence first, then what is new. (`own` swaps in
      // the owned list, so the key set is read before `existing.evidence` is.)
      const seen = existing.seen ?? this.own(existing);
      appendNewEvidence(edge.evidence, existing.evidence, seen);
      return true;
    }
    // A verified edge replaces a heuristic one (at most once per key): its evidence leads.
    const evidence: ContractEvidenceSpan[] = [];
    const seen = new Set<string>();
    appendNewEvidence(edge.evidence, evidence, seen);
    appendNewEvidence(existing.evidence, evidence, seen);
    this.pending.set(key, { head: edge, evidence, seen });
    return true;
  }

  /** The first merge of a key: gives `entry` its own de-duplicated evidence list. */
  private own(entry: AccumulatedEdge): Set<string> {
    const evidence: ContractEvidenceSpan[] = [];
    const seen = new Set<string>();
    appendNewEvidence(entry.evidence, evidence, seen);
    entry.evidence = evidence;
    entry.seen = seen;
    return seen;
  }

  result(): ContractEdgeCandidate[] {
    return [...this.pending.values()]
      .map(
        (entry): ContractEdgeCandidate => ({
          edgeKind: entry.head.edgeKind,
          fromSymbol: entry.head.fromSymbol,
          toContractId: entry.head.toContractId,
          resolution: entry.head.resolution,
          matchBasis: entry.head.matchBasis,
          evidence: entry.evidence,
        }),
      )
      .sort(compareEdges);
  }
}

const EMPTY: readonly number[] = [];
const KEY_SEPARATOR = "\u0000";

interface AnchorIndex {
  /** METHOD + rota şekli → ankraj indeksleri (artan). */
  readonly endpointsByShape: Map<string, number[]>;
  /** METHOD + normalize rota → ankraj indeksleri. */
  readonly endpointsByNormalized: Map<string, number[]>;
  /** topic → producer/consumer ankraj indeksleri. */
  readonly byTopic: Map<string, number[]>;
  readonly tablesByName: Map<string, number[]>;
  readonly tablesByNormalized: Map<string, number[]>;
}

function addTo(map: Map<string, number[]>, key: string, index: number): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [index]);
  else list.push(index);
}

function buildAnchorIndex(anchors: readonly ServiceAnchor[]): AnchorIndex {
  const index: AnchorIndex = {
    endpointsByShape: new Map(),
    endpointsByNormalized: new Map(),
    byTopic: new Map(),
    tablesByName: new Map(),
    tablesByNormalized: new Map(),
  };
  anchors.forEach((anchor, position) => {
    if (anchor.anchorKind === "endpoint" && anchor.method !== undefined && anchor.route !== undefined) {
      const method = anchor.method.toUpperCase();
      addTo(index.endpointsByShape, method + KEY_SEPARATOR + routeShapeKey(anchor.route), position);
      addTo(index.endpointsByNormalized, method + KEY_SEPARATOR + normalizeName(anchor.route), position);
    } else if (
      (anchor.anchorKind === "producer" || anchor.anchorKind === "consumer") &&
      anchor.topic !== undefined
    ) {
      addTo(index.byTopic, anchor.topic, position);
    } else if (anchor.anchorKind === "table" && anchor.table !== undefined) {
      addTo(index.tablesByName, anchor.table, position);
      addTo(index.tablesByNormalized, normalizeName(anchor.table), position);
    }
  });
  return index;
}

/**
 * The anchor indices a contract can match, by the necessary condition of `evaluatePair`:
 * `exact` holds the candidates that can be verified, `similar` those that can be heuristic by
 * name similarity (for a topic both are the same bucket: the direction decides).
 */
interface Buckets {
  readonly exact: readonly number[];
  readonly similar: readonly number[];
  readonly sameBucket: boolean;
}

const NO_BUCKETS: Buckets = { exact: EMPTY, similar: EMPTY, sameBucket: false };

function bucketsOf(contract: ContractCandidate, index: AnchorIndex): Buckets {
  if (contract.sourceKind === "openapi" && contract.method !== undefined && contract.route !== undefined) {
    const method = contract.method.toUpperCase();
    return {
      exact: index.endpointsByShape.get(method + KEY_SEPARATOR + routeShapeKey(contract.route)) ?? EMPTY,
      similar: index.endpointsByNormalized.get(method + KEY_SEPARATOR + normalizeName(contract.route)) ?? EMPTY,
      sameBucket: false,
    };
  }
  if (contract.sourceKind === "asyncapi" && contract.topic !== undefined) {
    const topic = index.byTopic.get(contract.topic) ?? EMPTY;
    return { exact: topic, similar: topic, sameBucket: true };
  }
  if (contract.sourceKind === "sql" && contract.name.length > 0) {
    return {
      exact: index.tablesByName.get(contract.name) ?? EMPTY,
      similar: index.tablesByNormalized.get(normalizeName(contract.name)) ?? EMPTY,
      sameBucket: false,
    };
  }
  return NO_BUCKETS;
}

/** Sorted union of two ascending index lists (anchor order is part of the evidence order). */
function mergeSorted(a: readonly number[], b: readonly number[]): readonly number[] {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const merged: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    if (y === undefined || (x !== undefined && x < y)) {
      merged.push(x as number);
      i += 1;
    } else if (x === undefined || y < x) {
      merged.push(y);
      j += 1;
    } else {
      merged.push(x);
      i += 1;
      j += 1;
    }
  }
  return merged;
}

/**
 * Tüm kenarlar; bütçesiz. Çıktı, eski O(sözleşme × ankraj) eşleştiricinin çıktısıyla birebir
 * aynıdır (aynı `put` çağrıları, aynı sırada).
 */
export function matchContractEdges(
  contracts: readonly ContractCandidate[],
  anchors: readonly ServiceAnchor[],
): ContractEdgeCandidate[] {
  return matchAll(contracts, anchors, Number.POSITIVE_INFINITY);
}

function matchAll(
  contracts: readonly ContractCandidate[],
  anchors: readonly ServiceAnchor[],
  maxKeys: number,
): ContractEdgeCandidate[] {
  const index = buildAnchorIndex(anchors);
  const accumulator = new EdgeAccumulator();
  for (const contract of contracts) {
    const buckets = bucketsOf(contract, index);
    const candidates = buckets.sameBucket ? buckets.exact : mergeSorted(buckets.exact, buckets.similar);
    for (const position of candidates) {
      const anchor = anchors[position];
      const edge = anchor === undefined ? undefined : evaluatePair(contract, anchor);
      if (edge !== undefined) accumulator.put(edge, maxKeys);
    }
  }
  return accumulator.result();
}

export interface BoundedMatch {
  readonly edges: ContractEdgeCandidate[];
  /** true when the pair budget stopped the matching (the edge list is then a deterministic prefix). */
  readonly truncated: boolean;
  /** The candidate-pair budget that applied (`maxEdges` x 10). */
  readonly pairBudget: number;
}

/** Candidate pairs examined per kept edge before the matcher gives up on the rest. */
const PAIRS_PER_EDGE = 10;

/**
 * Bounded variant for hostile input (index time). The candidate pairs (bucket sizes, no
 * allocation) are counted first: within `maxEdges` x {@link PAIRS_PER_EDGE} the result equals
 * `matchContractEdges`. Beyond it, matching runs in two phases, verified pairs first and then
 * heuristic ones, in (contract, anchor) order, and stops when `maxEdges` distinct edges exist or
 * the pair budget is spent; the rest of the fan-out is never materialised. Deterministic.
 */
export function matchContractEdgesBounded(
  contracts: readonly ContractCandidate[],
  anchors: readonly ServiceAnchor[],
  maxEdges: number,
): BoundedMatch {
  const pairBudget = Math.max(1, maxEdges) * PAIRS_PER_EDGE;
  const index = buildAnchorIndex(anchors);
  let estimate = 0;
  for (const contract of contracts) {
    const buckets = bucketsOf(contract, index);
    estimate += buckets.exact.length + (buckets.sameBucket ? 0 : buckets.similar.length);
    if (estimate > pairBudget) break;
  }
  if (estimate <= pairBudget) {
    return { edges: matchAll(contracts, anchors, Number.POSITIVE_INFINITY), truncated: false, pairBudget };
  }

  const accumulator = new EdgeAccumulator();
  let visited = 0;
  let truncated = false;
  const phase = (accept: "verified" | "heuristic"): void => {
    for (const contract of contracts) {
      const buckets = bucketsOf(contract, index);
      const list = accept === "verified" || buckets.sameBucket ? buckets.exact : buckets.similar;
      for (const position of list) {
        if (visited >= pairBudget) {
          truncated = true;
          return;
        }
        visited += 1;
        const anchor = anchors[position];
        const edge = anchor === undefined ? undefined : evaluatePair(contract, anchor);
        if (edge === undefined || edge.resolution !== accept) continue;
        if (!accumulator.put(edge, maxEdges)) {
          truncated = true;
          return;
        }
      }
    }
  };
  phase("verified");
  if (!truncated) phase("heuristic");
  return { edges: accumulator.result(), truncated, pairBudget };
}
