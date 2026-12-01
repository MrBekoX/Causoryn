import type { EdgeKind, NodeKind, Resolution } from "./graph-kinds.js";
import type {
  Evidence,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  RevisionRef,
  SourceSpan,
} from "./graph-types.js";

/** Node kimlik referansı: kurucuya ham (ID'siz) node kimliği. */
export interface NodeRef {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

/** Snapshot'a eklenecek node tanımı (TŞ §8 GraphNode, ID'siz). */
export interface SnapshotNodeInput extends NodeRef {
  readonly language?: string;
  readonly location?: SourceSpan;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

/** Snapshot'a eklenecek kanıt tanımı (TŞ §8 Evidence, ID'siz). */
export interface SnapshotEvidenceInput {
  readonly kind: string;
  readonly span?: SourceSpan;
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly rationale: string;
}

/** Snapshot'a eklenecek kenar tanımı; uçlar NodeRef ile çözülür. */
export interface SnapshotEdgeInput {
  readonly kind: EdgeKind;
  readonly from: NodeRef;
  readonly to: NodeRef;
  readonly resolution: Resolution;
  readonly evidence?: readonly SnapshotEvidenceInput[];
  readonly ambiguity?: {
    readonly candidates: readonly string[];
    readonly reason: string;
  };
}

/** createSnapshot girdisi. `createdAt` zorunludur: domain saat okumaz. */
export interface SnapshotInput {
  readonly workspaceId: string;
  readonly revision: RevisionRef;
  readonly configHash: string;
  readonly analyzerFingerprint: string;
  readonly state: GraphSnapshot["state"];
  readonly createdAt: string;
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence?: readonly SnapshotEvidenceInput[];
}

/**
 * Bütün snapshot içerik kümesi: TŞ §8 GraphSnapshot üst verisi (`meta`) +
 * node/edge/evidence dizileri. Sprint-1 görev 3 kompozitidir; `meta`
 * bire bir TŞ §8 GraphSnapshot arayüzüdür.
 */
export interface SnapshotGraph {
  readonly meta: GraphSnapshot;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly evidence: readonly Evidence[];
}
