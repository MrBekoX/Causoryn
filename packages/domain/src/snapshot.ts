import { canonicalJson } from "./canonical-json.js";
import { DomainError } from "./errors.js";
import { SnapshotSchema } from "./graph-schema.js";
import type {
  Evidence,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
} from "./graph-types.js";
import { createEdge, evidenceId, nodeId } from "./ids.js";
import {
  computeStreamingContentHash,
  computeStreamingSnapshotId,
  snapshotCanonicalJson,
} from "./snapshot-hash.js";
import type {
  NodeRef,
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotGraph,
  SnapshotInput,
  SnapshotNodeInput,
} from "./snapshot-types.js";

/**
 * Değişmez GraphSnapshot inşası — TŞ v2.1 §8 invariant (ii), (iv), (v), (vi)
 * ve sprint-1 görev 3 kompoziti.
 *
 * Tasarım kararları:
 * - Domain katmanı SAAT OKUMAZ: `createdAt` kurucuya zorunlu girdidir ve
 *   yalnızca meta'da taşınır. Snapshot ID'si tamamen deterministik
 *   girdilerden türetilir; `createdAt` ve `state` ID'ye KATILMAZ.
 * - Snapshot ID = "snapshot:" + SHA-256( canonical JSON([workspaceId,
 *   revision.id, revision.sequence, configHash, analyzerFingerprint,
 *   contentHash]) ); contentHash, node/edge/evidence kümelerinin canonical
 *   JSON karmasıdır. Karma, FIPS vektörleriyle kanıtlanmış paket içi
 *   sha256Hex üzerinden üretilir (bkz. sha256.ts başlığı).
 * - Kurucu, dangling edge'i (invariant ii) kenar uçlarını node kimlik
 *   haritasında çözerken engeller; SnapshotSchema.superRefine ayrıca
 *   bütün snapshot üzerinde savunma katmanı olarak çalışır.
 * - Sonuç derin dondurulur (ADR-005); diziler ID'ye göre kanonik düzende
 *   tutulur (invariant iv) — böylece aynı girdi her zaman aynı Graph JSON
 *   üretir (invariant vi).
 */

export {
  computeStreamingContentHash,
  computeStreamingSnapshotId,
  snapshotCanonicalJson,
};
export type {
  NodeRef,
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotGraph,
  SnapshotInput,
  SnapshotNodeInput,
};

function byId<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function nodeKey(ref: NodeRef): string {
  return canonicalJson([ref.kind, ref.qualifiedName, ref.relativePath ?? null]);
}

function makeNode(workspaceId: string, input: SnapshotNodeInput): GraphNode {
  return {
    id: nodeId({
      workspaceId,
      kind: input.kind,
      qualifiedName: input.qualifiedName,
      ...(input.relativePath === undefined
        ? {}
        : { relativePath: input.relativePath }),
    }),
    kind: input.kind,
    qualifiedName: input.qualifiedName,
    ...(input.language === undefined ? {} : { language: input.language }),
    ...(input.location === undefined
      ? {}
      : { location: { ...input.location } }),
    attributes: { ...(input.attributes ?? {}) },
  };
}

function makeEvidence(
  workspaceId: string,
  input: SnapshotEvidenceInput,
): Evidence {
  return {
    id: evidenceId({
      workspaceId,
      kind: input.kind,
      ...(input.span === undefined ? {} : { span: input.span }),
      analyzerId: input.analyzerId,
      analyzerVersion: input.analyzerVersion,
      rationale: input.rationale,
    }),
    kind: input.kind,
    ...(input.span === undefined ? {} : { span: { ...input.span } }),
    analyzerId: input.analyzerId,
    analyzerVersion: input.analyzerVersion,
    rationale: input.rationale,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Snapshot'ı deterministik olarak inşa eder: ID'leri üretir, dangling
 * edge'i ve duplicate kimlikleri engeller, kanonik düzende sıralar,
 * invariant'ları snapshot şemasıyla yeniden doğrular ve derin dondurulmuş
 * bir sonuç döner.
 */
export function createSnapshot(input: SnapshotInput): SnapshotGraph {
  // 1) Node'lar: kimlik anahtarı → node haritası (duplicate reddedilir).
  const nodesByKey = new Map<string, GraphNode>();
  for (const nodeInput of input.nodes) {
    const key = nodeKey(nodeInput);
    if (nodesByKey.has(key)) {
      throw new DomainError(
        "domain/duplicate-node",
        `Duplicate node id: ${key}`,
      );
    }
    nodesByKey.set(key, makeNode(input.workspaceId, nodeInput));
  }

  // 2) Bağımsız kanıt kayıtları: aynı içerik → aynı ID → sessiz dedup.
  const evidenceById = new Map<string, Evidence>();
  for (const evidenceInput of input.evidence ?? []) {
    const evidence = makeEvidence(input.workspaceId, evidenceInput);
    evidenceById.set(evidence.id, evidence);
  }

  // 3) Kenarlar: uçlar node haritasında çözülür — dangling kurucu düzeyde
  //    engellenir (invariant ii); verified kanıt şartı createEdge'dedir
  //    (invariant i).
  const edges: GraphEdge[] = [];
  const seenEdgeIds = new Set<string>();
  for (const edgeInput of input.edges) {
    const from = nodesByKey.get(nodeKey(edgeInput.from));
    const to = nodesByKey.get(nodeKey(edgeInput.to));
    if (from === undefined || to === undefined) {
      const missing = from === undefined ? "from" : "to";
      const ref = from === undefined ? edgeInput.from : edgeInput.to;
      throw new DomainError(
        "domain/dangling-edge",
        `Edge endpoint points to an unknown node (${missing}): ${nodeKey(ref)}`,
      );
    }
    const evidenceIds: string[] = [];
    for (const evidenceInput of edgeInput.evidence ?? []) {
      const evidence = makeEvidence(input.workspaceId, evidenceInput);
      evidenceById.set(evidence.id, evidence);
      evidenceIds.push(evidence.id);
    }
    const edge = createEdge({
      workspaceId: input.workspaceId,
      kind: edgeInput.kind,
      from: from.id,
      to: to.id,
      resolution: edgeInput.resolution,
      evidenceIds,
      ...(edgeInput.ambiguity === undefined
        ? {}
        : {
            ambiguity: {
              candidates: [...edgeInput.ambiguity.candidates],
              reason: edgeInput.ambiguity.reason,
            },
          }),
    });
    if (seenEdgeIds.has(edge.id)) {
      throw new DomainError(
        "domain/duplicate-edge",
        `Duplicate edge id: ${edge.id}`,
      );
    }
    seenEdgeIds.add(edge.id);
    edges.push(edge);
  }

  // 4) Kanonik düzen (invariant iv): ID'ye göre artan sıralama.
  const sortedNodes = [...nodesByKey.values()].sort(byId);
  const sortedEdges = [...edges].sort(byId);
  const sortedEvidence = [...evidenceById.values()].sort(byId);

  // 5) Deterministik ID: akışlı SHA-256 içerik karması + deterministik girdiler.
  //    `createdAt` ve `state` bilinçli olarak DIŞARIDA bırakılır; monolitik
  //    string tahsisi yapılmaz.
  const snapshotId = computeStreamingSnapshotId({
    workspaceId: input.workspaceId,
    revision: input.revision,
    configHash: input.configHash,
    analyzerFingerprint: input.analyzerFingerprint,
    sortedNodes,
    sortedEdges,
    sortedEvidence,
  });

  const meta: GraphSnapshot = {
    id: snapshotId,
    workspaceId: input.workspaceId,
    revision: { id: input.revision.id, sequence: input.revision.sequence },
    configHash: input.configHash,
    analyzerFingerprint: input.analyzerFingerprint,
    state: input.state,
    createdAt: input.createdAt,
  };

  // 6) Savunma katmanı: snapshot düzeyi refine (dangling/duplicate/
  //    verified-kanıt kurucuda zaten engellendi; şema kalıcı depodan
  //    gelecek veri için de aynı invariant'ı kodlar).
  const parsed = SnapshotSchema.safeParse({
    meta,
    nodes: sortedNodes,
    edges: sortedEdges,
    evidence: sortedEvidence,
  });
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new DomainError(
      "domain/snapshot-invariant-violation",
      `Snapshot invariant violation: ${detail}`,
    );
  }

  // 7) Değişmez sonuç (ADR-005): tüm nesne grafiği dondurulur.
  return deepFreeze({
    meta,
    nodes: sortedNodes,
    edges: sortedEdges,
    evidence: sortedEvidence,
  });
}
