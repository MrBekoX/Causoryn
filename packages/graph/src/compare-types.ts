import {
  DomainError,
  canonicalJson,
  EDGE_KIND_SET,
  NODE_KIND_SET,
  RESOLUTION_SET,
  type EdgeKind,
  type JsonValue,
  type NodeKind,
  type Resolution,
} from "@causoryn/domain";

import { GraphRepositoryError } from "@causoryn/domain/ports";

/** Node kimliği — domain nodeId türetim dörtlüsünün workspaceId'siz hâli. */
export interface CompareNodeIdentity {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

/**
 * Diff girdisi node kaydı. `signature` adapter/çıkarım katmanının ürettiği
 * imza parmak izidir (ör. normalize edilmiş imza metni); kimliğe dahil
 * değildir, yalnızca değişiklik/rename sinyalidir. `attributes` canonical
 * JSON'a çevrilebilir değerler olmalıdır (çevrilemezse girdi reddedilir).
 */
export interface CompareNode extends CompareNodeIdentity {
  readonly language?: string;
  readonly signature?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

/** Diff girdisi kenar kaydı; uçlar kimlikle (ID'siz) referanslanır. */
export interface CompareEdge {
  readonly kind: EdgeKind;
  readonly from: CompareNodeIdentity;
  readonly to: CompareNodeIdentity;
  readonly resolution: Resolution;
}

/** Bir revizyonun içerik kümesi (ör. bir ref'in analiz çıktısı). */
export interface CompareContentSet {
  readonly nodes: readonly CompareNode[];
  readonly edges: readonly CompareEdge[];
}

/**
 * API yüzeyine sayılan node türleri: uç noktalar ve sözleşme düğümleri
 * (TŞ §11 Architecture Contracts yüzeyi + §13 "API yüzeyi değişimleri").
 */
export const API_SURFACE_NODE_KINDS: readonly NodeKind[] = [
  "Endpoint",
  "ApiContract",
  "EventContract",
  "SchemaContract",
  "ContractVersion",
];

export const API_SURFACE_NODE_KIND_SET: ReadonlySet<string> = new Set(
  API_SURFACE_NODE_KINDS,
);

export type RenameConfidence = "high" | "medium" | "low";

/** Rename skor bileşenleri; null = o alan iki tarafta da yok (skora katılmaz). */
export interface RenameComponents {
  readonly baseName: number;
  readonly signature: number | null;
  readonly path: number | null;
}

/** Belgeli güven taşıyan yeniden adlandırma eşleşmesi. */
export interface RenameMatch {
  readonly from: CompareNodeIdentity;
  readonly to: CompareNodeIdentity;
  readonly confidence: RenameConfidence;
  readonly score: number;
  readonly components: RenameComponents;
  readonly reason: string;
}

/**
 * Rename eşiğinin altında kalan zayıf aday: ne rename iddia edilir ne de
 * çift sessizce added+removed'a dağıtılır (TŞ §13 — iddia üretilmez).
 */
export interface UncertainMatch {
  readonly from: CompareNodeIdentity;
  readonly to: CompareNodeIdentity;
  readonly score: number;
  readonly reason: string;
}

export interface NodeChange {
  readonly classification: "added" | "removed" | "changed";
  readonly node: CompareNodeIdentity;
  /** Yalnızca `changed`: değişen alanlar (ör. "signature", "signature+attributes"). */
  readonly changeType?: string;
  /** Yalnızca `changed` ve attributes değişimi varsa: sıralı değişen anahtarlar. */
  readonly changedAttributeKeys?: readonly string[];
}

export interface EdgeChange {
  readonly changeType: "added" | "removed" | "resolution-changed";
  readonly kind: EdgeKind;
  readonly from: CompareNodeIdentity;
  readonly to: CompareNodeIdentity;
  /** `removed` ve `resolution-changed` için taban tarafın çözünürlüğü. */
  readonly baseResolution?: Resolution;
  /** `added` ve `resolution-changed` için hedef tarafın çözünürlüğü. */
  readonly targetResolution?: Resolution;
}

export interface ArchitectureDiff {
  readonly added: readonly NodeChange[];
  readonly removed: readonly NodeChange[];
  readonly changed: readonly NodeChange[];
  readonly renamed: readonly RenameMatch[];
  readonly uncertain: readonly UncertainMatch[];
  readonly unchangedNodeCount: number;
  readonly edges: {
    readonly added: readonly EdgeChange[];
    readonly removed: readonly EdgeChange[];
    readonly changed: readonly EdgeChange[];
    readonly unchangedCount: number;
  };
  readonly apiSurface: {
    readonly added: readonly NodeChange[];
    readonly removed: readonly NodeChange[];
    readonly changed: readonly NodeChange[];
    readonly renamed: readonly RenameMatch[];
    readonly uncertain: readonly UncertainMatch[];
  };
  readonly summary: {
    readonly added: number;
    readonly removed: number;
    readonly changed: number;
    readonly renamed: number;
    readonly uncertain: number;
    readonly unchangedNodes: number;
    readonly edgeAdded: number;
    readonly edgeRemoved: number;
    readonly edgeChanged: number;
    readonly edgeUnchanged: number;
    readonly apiSurfaceChanges: number;
  };
}

/**
 * Rename matching work budget (security scan F5, CWE-407).
 */
export const RENAME_MATCHING_BUDGET: Readonly<{
  readonly maxCandidatePairs: number;
  readonly maxTokenComparisons: number;
}> = Object.freeze({
  maxCandidatePairs: 2_000_000,
  maxTokenComparisons: 50_000_000,
});

/** Warning code (prefix of the warning text) when rename matching is skipped. */
export const COMPARE_WARNING_RENAME_MATCHING_SKIPPED = "rename-matching-skipped";

/**
 * A rename matching budget shared by every diff of one call that runs several.
 */
export interface SharedRenameMatchingBudget {
  readonly maxCandidatePairs: number;
  readonly maxTokenComparisons: number;
  usedCandidatePairs: number;
  usedTokenComparisons: number;
}

/** A fresh shared budget with nothing used yet. */
export function createSharedRenameMatchingBudget(limits: {
  readonly maxCandidatePairs: number;
  readonly maxTokenComparisons: number;
}): SharedRenameMatchingBudget {
  return {
    maxCandidatePairs: limits.maxCandidatePairs,
    maxTokenComparisons: limits.maxTokenComparisons,
    usedCandidatePairs: 0,
    usedTokenComparisons: 0,
  };
}

/** Options of {@link diffContentSets}. */
export interface DiffContentSetsOptions {
  readonly onWarning?: (warning: string) => void;
  readonly sharedBudget?: SharedRenameMatchingBudget;
}

export interface ValidatedNode {
  readonly key: string;
  readonly node: CompareNode;
  readonly identity: CompareNodeIdentity;
}

export interface ValidatedSet {
  readonly nodesByKey: Map<string, ValidatedNode>;
  /** Sıralı kimlik anahtarları — deterministik yineleme düzeni. */
  readonly sortedKeys: readonly string[];
  readonly edges: readonly CompareEdge[];
}

export interface NodeDelta {
  readonly changeType: string;
  readonly changedAttributeKeys: readonly string[];
}

/**
 * Node kimliğinin canonical anahtarı: [kind, qualifiedName, relativePath|null]
 * kanonik JSON'u. Eş zamanlı olarak kimlik doğrulamasını da yapar.
 */
export function compareIdentityKey(identity: CompareNodeIdentity): string {
  if (!NODE_KIND_SET.has(identity.kind)) {
    throw new GraphRepositoryError(
      "compare/unknown-node-kind",
      `Unknown node kind: ${String(identity.kind)}`,
    );
  }
  if (
    typeof identity.qualifiedName !== "string" ||
    identity.qualifiedName.trim().length === 0
  ) {
    throw new GraphRepositoryError(
      "compare/empty-qualified-name",
      `qualifiedName must not be empty: ${String(identity.qualifiedName)}`,
    );
  }
  return canonicalJson([
    identity.kind,
    identity.qualifiedName,
    identity.relativePath ?? null,
  ]);
}

export function identityOfNode(node: CompareNode): CompareNodeIdentity {
  return {
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.relativePath === undefined ? {} : { relativePath: node.relativePath }),
  };
}

export function copyIdentity(identity: CompareNodeIdentity): CompareNodeIdentity {
  return {
    kind: identity.kind,
    qualifiedName: identity.qualifiedName,
    ...(identity.relativePath === undefined
      ? {}
      : { relativePath: identity.relativePath }),
  };
}

export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** İçerik kümesi sözleşme doğrulaması (bkz. modül başlığındaki hata kodları). */
export function validateContentSet(set: CompareContentSet): ValidatedSet {
  const nodesByKey = new Map<string, ValidatedNode>();
  for (const node of set.nodes) {
    const key = compareIdentityKey(node);
    if (node.language !== undefined && node.language.trim().length === 0) {
      throw new GraphRepositoryError(
        "compare/invalid-node-field",
        `language must not be empty: ${key}`,
      );
    }
    if (node.signature !== undefined && node.signature.trim().length === 0) {
      throw new GraphRepositoryError(
        "compare/invalid-node-field",
        `signature must not be empty: ${key}`,
      );
    }
    try {
      canonicalJson((node.attributes ?? {}) as JsonValue);
    } catch (error) {
      if (error instanceof DomainError) {
        throw new GraphRepositoryError(
          "compare/non-json-attribute",
          `attributes cannot be serialized to JSON (${key}): ${error.message}`,
        );
      }
      throw error;
    }
    if (nodesByKey.has(key)) {
      throw new GraphRepositoryError(
        "compare/duplicate-node",
        `Duplicate node identity in the same content set: ${key}`,
      );
    }
    nodesByKey.set(key, { key, node, identity: identityOfNode(node) });
  }

  const edgeKeys = new Set<string>();
  for (const edge of set.edges) {
    if (!EDGE_KIND_SET.has(edge.kind)) {
      throw new GraphRepositoryError(
        "compare/unknown-edge-kind",
        `Unknown edge kind: ${String(edge.kind)}`,
      );
    }
    if (!RESOLUTION_SET.has(edge.resolution)) {
      throw new GraphRepositoryError(
        "compare/unknown-resolution",
        `Unknown resolution value: ${String(edge.resolution)}`,
      );
    }
    const fromKey = compareIdentityKey(edge.from);
    const toKey = compareIdentityKey(edge.to);
    if (!nodesByKey.has(fromKey) || !nodesByKey.has(toKey)) {
      const missing = nodesByKey.has(fromKey) ? edge.to : edge.from;
      throw new GraphRepositoryError(
        "compare/dangling-edge",
        `Edge endpoint does not match any node in the set (${edge.kind}): ${compareIdentityKey(missing)}`,
      );
    }
    const edgeKey = canonicalJson([edge.kind, fromKey, toKey]);
    if (edgeKeys.has(edgeKey)) {
      throw new GraphRepositoryError(
        "compare/duplicate-edge",
        `Duplicate edge identity in the same content set: ${edgeKey}`,
      );
    }
    edgeKeys.add(edgeKey);
  }

  return {
    nodesByKey,
    sortedKeys: [...nodesByKey.keys()].sort(compareStrings),
    edges: set.edges,
  };
}

/**
 * Aynı kimlikte iki node'un içerik farkı: language + signature + attributes.
 * Fark yoksa null döner. Konum bilinçli olarak karşılaştırılmaz.
 */
export function describeNodeDelta(from: CompareNode, to: CompareNode): NodeDelta | null {
  const parts: string[] = [];
  if (from.language !== to.language) parts.push("language");
  if (from.signature !== to.signature) parts.push("signature");

  const fromAttributes = from.attributes ?? {};
  const toAttributes = to.attributes ?? {};
  const allKeys = [
    ...new Set([
      ...Object.keys(fromAttributes),
      ...Object.keys(toAttributes),
    ]),
  ].sort(compareStrings);
  const changedAttributeKeys = allKeys.filter((key) => {
    const inFrom = Object.prototype.hasOwnProperty.call(fromAttributes, key);
    const inTo = Object.prototype.hasOwnProperty.call(toAttributes, key);
    if (inFrom !== inTo) return true;
    if (!inFrom) return false;
    return (
      canonicalJson(fromAttributes[key] as JsonValue) !==
      canonicalJson(toAttributes[key] as JsonValue)
    );
  });
  if (changedAttributeKeys.length > 0) parts.push("attributes");

  if (parts.length === 0) return null;
  return { changeType: parts.join("+"), changedAttributeKeys };
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

export function edgeKeyOf(
  kind: EdgeKind,
  from: CompareNodeIdentity,
  to: CompareNodeIdentity,
): string {
  return canonicalJson([
    kind,
    compareIdentityKey(from),
    compareIdentityKey(to),
  ]);
}

export function nodeChangeSortKey(change: NodeChange): string {
  return compareIdentityKey(change.node);
}

export function edgeChangeSortKey(change: EdgeChange): string {
  return canonicalJson([
    change.changeType,
    change.kind,
    compareIdentityKey(change.from),
    compareIdentityKey(change.to),
  ]);
}

export function renameSortKey(match: RenameMatch | UncertainMatch): string {
  return canonicalJson([
    compareIdentityKey(match.from),
    compareIdentityKey(match.to),
  ]);
}
