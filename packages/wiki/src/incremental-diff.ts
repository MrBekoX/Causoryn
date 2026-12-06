import {
  canonicalJson,
  SnapshotSchema,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type JsonValue,
  type SnapshotGraph,
} from "@causoryn/domain";
import { z } from "zod";

import { WikiProjectionError } from "./errors.js";
import type { WikiProjectionExtrasInput } from "./extras.js";
import { byString, deepFreeze } from "./projection-context.js";
import type { WikiPageKind, WikiProjection } from "./schema.js";

/** İki GraphSnapshot arasındaki deterministik içerik farkı. */
export interface WikiGraphDiff {
  /** Aynı kimlik, farklı içerik (canonical JSON kıyası). */
  readonly changedNodeIds: readonly string[];
  readonly addedNodeIds: readonly string[];
  readonly removedNodeIds: readonly string[];
  /** Kenar kimliği uçlardan türediğinden aynı kimlikli kenarın
   * resolution/evidence farkı "changed" olarak raporlanır. */
  readonly changedEdgeIds: readonly string[];
  readonly addedEdgeIds: readonly string[];
  readonly removedEdgeIds: readonly string[];
  /** Kanıt kimliği içerikten türediğinden yalnızca küme farkı vardır. */
  readonly addedEvidenceIds: readonly string[];
  readonly removedEvidenceIds: readonly string[];
  /** TŞ §16A.5: parser config değişimi reconciliation scan gerektirir. */
  readonly configChanged: boolean;
  readonly analyzerChanged: boolean;
  /** Revision değişimi sayfa içeriğini etkilemez (snapshot üst verisidir). */
  readonly revisionChanged: boolean;
  readonly stateChanged: boolean;
  /** Hiçbir fark yok (no-op incremental koşusu). */
  readonly empty: boolean;
}

/**
 * WikiGraphDiff çalışma zamanı şeması (denetim bulgusu 7): rapor gövdesi
 * Zod ile doğrulanır; MCP yüzeyine bağlanırken tüketici bu şemayı
 * çıktı sözleşmesi olarak kullanabilir.
 */
export const WikiGraphDiffSchema = z.strictObject({
  changedNodeIds: z.array(z.string()),
  addedNodeIds: z.array(z.string()),
  removedNodeIds: z.array(z.string()),
  changedEdgeIds: z.array(z.string()),
  addedEdgeIds: z.array(z.string()),
  removedEdgeIds: z.array(z.string()),
  addedEvidenceIds: z.array(z.string()),
  removedEvidenceIds: z.array(z.string()),
  configChanged: z.boolean(),
  analyzerChanged: z.boolean(),
  revisionChanged: z.boolean(),
  stateChanged: z.boolean(),
  empty: z.boolean(),
});

/** projectWikiIncremental raporu — deterministik sayfa seçimi + no-op dökümü. */
export interface WikiIncrementalBuildReport {
  readonly mode: "incremental" | "full-rebuild";
  /** Seçim/fallback gerekçesi (insan okur; testler kalıp eşler). */
  readonly reason: string;
  /** Girdi graph farkı (kanıt: seçim bu fark üzerinden kuruldu). */
  readonly diff: WikiGraphDiff;
  /** Bölüm → sayfa eşlemesinden seçilen sayfalar (leksik sıralı). */
  readonly affectedPageIds: readonly string[];
  /** contentHash gerçekten değişenler (kalıcı katmana yazılacaklar). */
  readonly regeneratedPageIds: readonly string[];
  /** Hash korunanlar — yeniden YAZILMAZ (no-op, §16A.10). */
  readonly preservedPageIds: readonly string[];
  /** Uyarılar: fallback gerekçesi + projeksiyon uyarıları. */
  readonly warnings: readonly string[];
}

/** Rapor gövdesinin çalışma zamanı şeması (denetim bulgusu 7). */
export const WikiIncrementalBuildReportSchema = z.strictObject({
  mode: z.enum(["incremental", "full-rebuild"]),
  reason: z.string().min(1),
  diff: WikiGraphDiffSchema,
  affectedPageIds: z.array(z.string()),
  regeneratedPageIds: z.array(z.string()),
  preservedPageIds: z.array(z.string()),
  warnings: z.array(z.string()),
});

export interface WikiIncrementalBuild {
  readonly projection: WikiProjection;
  readonly report: WikiIncrementalBuildReport;
}

export interface WikiIncrementalInput {
  /** Yayımlanmış önceki projeksiyon (aynı workspace, aynı şablon sürümü). */
  readonly previous: WikiProjection;
  /** Önceki projeksiyonun türetildiği graph (previous.snapshot.graphSnapshotId). */
  readonly previousGraph: SnapshotGraph;
  /** Değişen yeni GraphSnapshot (ready/partial). */
  readonly nextGraph: SnapshotGraph;
  /** ISO 8601 UTC zaman etiketi; kimliğe katılmaz (motor saat okumaz). */
  readonly builtAt: string;
  readonly revisionRef?: string;
  readonly supportedPageKinds?: readonly WikiPageKind[];
  /**
   * Graph-dışı sınırlı girdi (iş akışı/onboarding/timeline/politika). Verilirse
   * extras'a bağlı sayfalar HER ZAMAN yeniden hesaplanır (contentHash koruması
   * değişmeyenleri korur); önceki projeksiyon extras'lıyken burada verilmezse
   * güvenli full-rebuild'e düşülür.
   */
  readonly extras?: WikiProjectionExtrasInput;
}

export function sortedStrings(values: Iterable<string>): string[] {
  return [...values].sort(byString);
}

function nodeJsonValue(node: GraphNode): JsonValue {
  return {
    id: node.id,
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.language === undefined ? {} : { language: node.language }),
    ...(node.location === undefined
      ? {}
      : {
          location: {
            relativePath: node.location.relativePath,
            startLine: node.location.startLine,
            endLine: node.location.endLine,
            sourceHash: node.location.sourceHash,
          },
        }),
    attributes: JSON.parse(canonicalJson(node.attributes as never)) as JsonValue,
  };
}

function edgeJsonValue(edge: GraphEdge): JsonValue {
  return {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    resolution: edge.resolution,
    evidenceIds: [...edge.evidenceIds],
    ...(edge.ambiguity === undefined
      ? {}
      : {
          ambiguity: {
            candidates: [...edge.ambiguity.candidates],
            reason: edge.ambiguity.reason,
          },
        }),
  };
}

/**
 * İki GraphSnapshot arasındaki deterministik fark. Her iki graph da domain
 * şemasından geçirilir (dangling/duplicate invariant'ları kalıcı depodan
 * gelen veri için de geçerlidir).
 */
export function diffWikiGraphs(
  previousGraph: SnapshotGraph,
  nextGraph: SnapshotGraph,
): WikiGraphDiff {
  for (const [label, graph] of [
    ["previousGraph", previousGraph],
    ["nextGraph", nextGraph],
  ] as const) {
    const parsed = SnapshotSchema.safeParse(graph);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");
      throw new WikiProjectionError(
        "wiki/invalid-graph",
        `${label} schema validation failed: ${detail}`,
      );
    }
  }

  const diffById = <T extends { readonly id: string }>(
    previous: readonly T[],
    next: readonly T[],
    contentOf: (item: T) => string,
  ): { changed: string[]; added: string[]; removed: string[] } => {
    const prevById = new Map(previous.map((item) => [item.id, item]));
    const nextById = new Map(next.map((item) => [item.id, item]));
    const changed: string[] = [];
    const added: string[] = [];
    const removed: string[] = [];
    for (const [id, prevItem] of prevById) {
      const nextItem = nextById.get(id);
      if (nextItem === undefined) {
        removed.push(id);
      } else if (contentOf(prevItem) !== contentOf(nextItem)) {
        changed.push(id);
      }
    }
    for (const id of nextById.keys()) {
      if (!prevById.has(id)) added.push(id);
    }
    return {
      changed: sortedStrings(changed),
      added: sortedStrings(added),
      removed: sortedStrings(removed),
    };
  };

  const nodes = diffById(previousGraph.nodes, nextGraph.nodes, (node) =>
    canonicalJson(nodeJsonValue(node)),
  );
  const edges = diffById(previousGraph.edges, nextGraph.edges, (edge) =>
    canonicalJson(edgeJsonValue(edge)),
  );

  const prevEvidence = new Set(
    previousGraph.evidence.map((item: Evidence) => item.id),
  );
  const nextEvidence = new Set(nextGraph.evidence.map((item: Evidence) => item.id));
  const addedEvidenceIds = sortedStrings(
    [...nextEvidence].filter((id) => !prevEvidence.has(id)),
  );
  const removedEvidenceIds = sortedStrings(
    [...prevEvidence].filter((id) => !nextEvidence.has(id)),
  );

  const configChanged =
    previousGraph.meta.configHash !== nextGraph.meta.configHash;
  const analyzerChanged =
    previousGraph.meta.analyzerFingerprint !== nextGraph.meta.analyzerFingerprint;
  const revisionChanged =
    previousGraph.meta.revision.id !== nextGraph.meta.revision.id ||
    previousGraph.meta.revision.sequence !== nextGraph.meta.revision.sequence;
  const stateChanged = previousGraph.meta.state !== nextGraph.meta.state;

  const empty =
    nodes.changed.length === 0 &&
    nodes.added.length === 0 &&
    nodes.removed.length === 0 &&
    edges.changed.length === 0 &&
    edges.added.length === 0 &&
    edges.removed.length === 0 &&
    addedEvidenceIds.length === 0 &&
    removedEvidenceIds.length === 0 &&
    !configChanged &&
    !analyzerChanged &&
    !revisionChanged &&
    !stateChanged;

  return deepFreeze({
    changedNodeIds: nodes.changed,
    addedNodeIds: nodes.added,
    removedNodeIds: nodes.removed,
    changedEdgeIds: edges.changed,
    addedEdgeIds: edges.added,
    removedEdgeIds: edges.removed,
    addedEvidenceIds,
    removedEvidenceIds,
    configChanged,
    analyzerChanged,
    revisionChanged,
    stateChanged,
    empty,
  });
}
