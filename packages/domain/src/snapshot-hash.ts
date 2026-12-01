import { canonicalJson, type JsonValue } from "./canonical-json.js";
import { DomainError } from "./errors.js";
import type {
  Evidence,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  RevisionRef,
  SourceSpan,
} from "./graph-types.js";
import { sha256Hex } from "./sha256.js";
import type { SnapshotGraph } from "./snapshot-types.js";
import { StreamingSha256 } from "./streaming-sha256.js";
import { utf8Encode } from "./utf8.js";

/**
 * Rastgele bir değeri JSON uyumlu kanonik temsile çevirir. JSON dışı
 * değerler (undefined, fonksiyon, sembol, bigint) sessiz düşürülmez;
 * determinizm ihlali olarak reddedilir.
 */
function asJsonValue(value: unknown): JsonValue {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new DomainError(
          "domain/non-finite-number",
          `Cannot write a non-finite number to snapshot JSON: ${String(value)}`,
        );
      }
      return value;
    case "object": {
      if (Array.isArray(value)) {
        return value.map(asJsonValue);
      }
      const record = value as Record<string, unknown>;
      const out: Record<string, JsonValue> = {};
      for (const [key, child] of Object.entries(record)) {
        // `out[key] = value` yerine defineProperty: `key === "__proto__"`
        // olduğunda normal atama Object.prototype'ın inherited setter'ına
        // gider ve own anahtar sessizce düşer (veri kaybı). defineProperty
        // setter çağırmaz; anahtar adı ne olursa olsun own data property
        // olarak yazılır.
        Object.defineProperty(out, key, {
          configurable: true,
          enumerable: true,
          value: asJsonValue(child),
          writable: true,
        });
      }
      return out;
    }
    default:
      throw new DomainError(
        "domain/non-json-value",
        `Value cannot be serialized to snapshot JSON: ${typeof value}`,
      );
  }
}

function spanJsonValue(span: SourceSpan): JsonValue {
  return {
    relativePath: span.relativePath,
    startLine: span.startLine,
    endLine: span.endLine,
    sourceHash: span.sourceHash,
  };
}

function nodeJsonValue(node: GraphNode): JsonValue {
  return {
    id: node.id,
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.language === undefined ? {} : { language: node.language }),
    ...(node.location === undefined
      ? {}
      : { location: spanJsonValue(node.location) }),
    attributes: asJsonValue(node.attributes),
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

function evidenceItemJsonValue(item: Evidence): JsonValue {
  return {
    id: item.id,
    kind: item.kind,
    ...(item.span === undefined ? {} : { span: spanJsonValue(item.span) }),
    analyzerId: item.analyzerId,
    analyzerVersion: item.analyzerVersion,
    rationale: item.rationale,
  };
}

function nodesJsonValue(nodes: readonly GraphNode[]): JsonValue {
  return nodes.map(nodeJsonValue);
}

function edgesJsonValue(edges: readonly GraphEdge[]): JsonValue {
  return edges.map(edgeJsonValue);
}

function evidenceJsonValue(evidence: readonly Evidence[]): JsonValue {
  return evidence.map(evidenceItemJsonValue);
}

/**
 * Streams canonical JSON bytes of sorted edges, evidence, and nodes directly into
 * an incremental SHA-256 hasher (one record at a time). Produces the exact bit-for-bit
 * digest of `canonicalJson({ edges, evidence, nodes })` without allocating a giant string.
 */
export function computeStreamingContentHash(
  sortedNodes: readonly GraphNode[],
  sortedEdges: readonly GraphEdge[],
  sortedEvidence: readonly Evidence[],
): string {
  const hasher = new StreamingSha256();
  hasher.updateUtf8('{"edges":[');
  for (let i = 0; i < sortedEdges.length; i += 1) {
    if (i > 0) hasher.updateUtf8(",");
    hasher.updateUtf8(canonicalJson(edgeJsonValue(sortedEdges[i]!)));
  }
  hasher.updateUtf8('],"evidence":[');
  for (let i = 0; i < sortedEvidence.length; i += 1) {
    if (i > 0) hasher.updateUtf8(",");
    hasher.updateUtf8(canonicalJson(evidenceItemJsonValue(sortedEvidence[i]!)));
  }
  hasher.updateUtf8('],"nodes":[');
  for (let i = 0; i < sortedNodes.length; i += 1) {
    if (i > 0) hasher.updateUtf8(",");
    hasher.updateUtf8(canonicalJson(nodeJsonValue(sortedNodes[i]!)));
  }
  hasher.updateUtf8("]}");
  return hasher.digestHex();
}

/** Computes the deterministic `snapshot:<64-hex>` ID via streaming SHA-256. */
export function computeStreamingSnapshotId(input: {
  readonly workspaceId: string;
  readonly revision: RevisionRef;
  readonly configHash: string;
  readonly analyzerFingerprint: string;
  readonly sortedNodes: readonly GraphNode[];
  readonly sortedEdges: readonly GraphEdge[];
  readonly sortedEvidence: readonly Evidence[];
}): string {
  const contentHash = computeStreamingContentHash(
    input.sortedNodes,
    input.sortedEdges,
    input.sortedEvidence,
  );
  return `snapshot:${sha256Hex(
    utf8Encode(
      canonicalJson([
        input.workspaceId,
        input.revision.id,
        input.revision.sequence,
        input.configHash,
        input.analyzerFingerprint,
        contentHash,
      ]),
    ),
  )}`;
}

function metaJsonValue(meta: GraphSnapshot): JsonValue {
  return {
    id: meta.id,
    workspaceId: meta.workspaceId,
    revision: {
      id: meta.revision.id,
      sequence: meta.revision.sequence,
    },
    configHash: meta.configHash,
    analyzerFingerprint: meta.analyzerFingerprint,
    state: meta.state,
    createdAt: meta.createdAt,
  };
}

/** Snapshot'ın meta + içerik kümelerinin kanonik JSON'u (invariant vi). */
export function snapshotCanonicalJson(snapshot: SnapshotGraph): string {
  return canonicalJson({
    meta: metaJsonValue(snapshot.meta),
    nodes: nodesJsonValue(snapshot.nodes),
    edges: edgesJsonValue(snapshot.edges),
    evidence: evidenceJsonValue(snapshot.evidence),
  });
}
