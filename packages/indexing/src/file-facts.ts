import {
  canonicalJson,
  type JsonValue,
  type SnapshotEdgeInput,
  type SnapshotEvidenceInput,
  type SnapshotNodeInput,
} from "@causoryn/domain";
import type { GraphRepository } from "@causoryn/domain/ports";

import { nodeRefKey } from "./graph-assembly.js";
import {
  isFileFactStore,
  type AdapterOutput,
  type BuildLeaseStore,
  type FileFactRecord,
  type IndexDiagnostic,
} from "./index-service-types.js";
import { computePublicInterfaceHash } from "./interface-hash.js";
import type { InventoryEntry } from "./inventory.js";

function edgeOwnerPath(edge: SnapshotEdgeInput): string | undefined {
  if (edge.from.relativePath !== undefined) return edge.from.relativePath;
  const firstSpanPath = edge.evidence?.[0]?.span?.relativePath;
  if (firstSpanPath !== undefined) return firstSpanPath;
  return edge.to.relativePath;
}

export interface ParsedFileFactPayload {
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
  readonly importedPaths: readonly string[];
}

export function parseFileFactPayload(record: FileFactRecord): ParsedFileFactPayload | undefined {
  try {
    const nodes = JSON.parse(record.nodesJson) as SnapshotNodeInput[];
    const edges = JSON.parse(record.edgesJson) as SnapshotEdgeInput[];
    const evidence = JSON.parse(record.evidenceJson) as SnapshotEvidenceInput[];
    const importedPaths = JSON.parse(record.importedPathsJson) as string[];
    if (
      !Array.isArray(nodes) ||
      !Array.isArray(edges) ||
      !Array.isArray(evidence) ||
      !Array.isArray(importedPaths)
    ) {
      return undefined;
    }
    return { nodes, edges, evidence, importedPaths };
  } catch {
    return undefined;
  }
}

/**
 * Partitions an adapter output into per-file `FileFactRecord` entries for `targetEntries`.
 * External nodes (`relativePath === undefined`) referenced by a file's edges are attached
 * to that file's fact so merging cached + dirty facts preserves 100% of external nodes.
 */
export function partitionAdapterOutputByFile(input: {
  readonly workspaceId: string;
  readonly analyzerFingerprint: string;
  readonly language: string;
  readonly updatedAt: string;
  readonly targetEntries: readonly InventoryEntry[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}): Map<string, FileFactRecord> {
  const targetByPath = new Map(
    input.targetEntries.map((entry) => [entry.relativePath, entry]),
  );
  const externalNodeByKey = new Map<string, SnapshotNodeInput>();
  const buckets = new Map<
    string,
    {
      readonly ownNodes: SnapshotNodeInput[];
      readonly edges: SnapshotEdgeInput[];
      readonly evidence: SnapshotEvidenceInput[];
      readonly importedPaths: Set<string>;
      readonly externalNodeKeys: Set<string>;
    }
  >();

  for (const entry of input.targetEntries) {
    buckets.set(entry.relativePath, {
      ownNodes: [],
      edges: [],
      evidence: [],
      importedPaths: new Set(),
      externalNodeKeys: new Set(),
    });
  }

  for (const node of input.nodes) {
    if (node.relativePath === undefined) {
      externalNodeByKey.set(nodeRefKey(node), node);
      continue;
    }
    const bucket = buckets.get(node.relativePath);
    if (bucket !== undefined) {
      bucket.ownNodes.push(node);
    }
  }

  for (const edge of input.edges) {
    const owner = edgeOwnerPath(edge);
    if (owner === undefined) continue;
    const bucket = buckets.get(owner);
    if (bucket === undefined) continue;
    bucket.edges.push(edge);
    if (edge.from.relativePath === undefined) {
      bucket.externalNodeKeys.add(nodeRefKey(edge.from));
    }
    if (edge.to.relativePath === undefined) {
      bucket.externalNodeKeys.add(nodeRefKey(edge.to));
    }
    if (edge.to.relativePath !== undefined && edge.to.relativePath !== owner) {
      bucket.importedPaths.add(edge.to.relativePath);
    }
  }

  for (const ev of input.evidence) {
    const owner = ev.span?.relativePath;
    if (owner === undefined) continue;
    const bucket = buckets.get(owner);
    if (bucket !== undefined) {
      bucket.evidence.push(ev);
    }
  }

  const facts = new Map<string, FileFactRecord>();
  for (const [relativePath, bucket] of buckets) {
    const entry = targetByPath.get(relativePath)!;
    const externalNodes: SnapshotNodeInput[] = [];
    for (const key of [...bucket.externalNodeKeys].sort()) {
      const extNode = externalNodeByKey.get(key);
      if (extNode !== undefined) {
        externalNodes.push(extNode);
      }
    }
    const allFileNodes = [...bucket.ownNodes, ...externalNodes];
    const importedPaths = [...bucket.importedPaths].sort();
    const publicInterfaceHash = computePublicInterfaceHash(
      input.language,
      entry.content,
      bucket.ownNodes,
    );
    facts.set(relativePath, {
      workspaceId: input.workspaceId,
      relativePath,
      contentHash: entry.contentHash,
      analyzerFingerprint: input.analyzerFingerprint,
      language: input.language,
      publicInterfaceHash,
      nodesJson: JSON.stringify(allFileNodes),
      edgesJson: JSON.stringify(bucket.edges),
      evidenceJson: JSON.stringify(bucket.evidence),
      importedPathsJson: JSON.stringify(importedPaths),
      updatedAt: input.updatedAt,
    });
  }
  return facts;
}

const RESOLUTION_RANK: Readonly<Record<SnapshotEdgeInput["resolution"], number>> = {
  verified: 3,
  heuristic: 2,
  unresolved: 1,
};

/**
 * Reconstructs a merged `AdapterOutput` from per-file `FileFactRecord`s in canonical
 * path order, deduplicating shared external nodes and identical edges cleanly.
 */
export function mergeFileFactOutputs(
  facts: readonly FileFactRecord[],
  meta: {
    readonly analyzerId: string;
    readonly analyzerVersion: string;
    readonly state: "ready" | "partial";
  },
): AdapterOutput | undefined {
  const sortedFacts = [...facts].sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  const nodeByKey = new Map<string, SnapshotNodeInput>();
  const edgeByKey = new Map<
    string,
    {
      edge: SnapshotEdgeInput;
      evidenceByCanon: Map<string, SnapshotEvidenceInput>;
    }
  >();
  const topEvidenceByCanon = new Map<string, SnapshotEvidenceInput>();

  for (const fact of sortedFacts) {
    const parsed = parseFileFactPayload(fact);
    if (parsed === undefined) return undefined;

    for (const node of parsed.nodes) {
      const key = nodeRefKey(node);
      if (!nodeByKey.has(key)) {
        nodeByKey.set(key, node);
      }
    }

    for (const edge of parsed.edges) {
      const key = canonicalJson([
        edge.kind,
        edge.from.kind,
        edge.from.qualifiedName,
        edge.from.relativePath ?? null,
        edge.to.kind,
        edge.to.qualifiedName,
        edge.to.relativePath ?? null,
      ]);
      const existing = edgeByKey.get(key);
      if (existing === undefined) {
        const evidenceByCanon = new Map<string, SnapshotEvidenceInput>();
        for (const ev of edge.evidence ?? []) {
          evidenceByCanon.set(canonicalJson(ev as unknown as JsonValue), ev);
        }
        edgeByKey.set(key, { edge, evidenceByCanon });
      } else {
        for (const ev of edge.evidence ?? []) {
          existing.evidenceByCanon.set(canonicalJson(ev as unknown as JsonValue), ev);
        }
        if (RESOLUTION_RANK[edge.resolution] > RESOLUTION_RANK[existing.edge.resolution]) {
          existing.edge = edge;
        }
      }
    }

    for (const ev of parsed.evidence) {
      topEvidenceByCanon.set(canonicalJson(ev as unknown as JsonValue), ev);
    }
  }

  const mergedEdges: SnapshotEdgeInput[] = [];
  for (const entry of edgeByKey.values()) {
    if (
      !nodeByKey.has(nodeRefKey(entry.edge.from)) ||
      !nodeByKey.has(nodeRefKey(entry.edge.to))
    ) {
      return undefined;
    }
    const mergedEvidence = [...entry.evidenceByCanon.values()];
    mergedEdges.push({
      ...entry.edge,
      ...(mergedEvidence.length === 0 ? {} : { evidence: mergedEvidence }),
    });
  }

  return {
    analyzerId: meta.analyzerId,
    analyzerVersion: meta.analyzerVersion,
    state: meta.state,
    nodes: [...nodeByKey.values()],
    edges: mergedEdges,
    evidence: [...topEvidenceByCanon.values()],
  };
}

/** No diagnostic without a file was attributed to a language. */
export const NO_PATHLESS_DIAGNOSTICS: ReadonlyMap<string, number> = new Map();

/**
 * Counts a diagnostic that names no file (a worker's RESPONSE_TRUNCATED: its
 * response or node budget was reached) against the language of the adapter
 * that reported it (see factCacheExclusionsOf).
 */
export function countPathlessDiagnostic(
  counts: Map<string, number>,
  language: string,
  diagnostic: { readonly relativePath: string },
): void {
  if (diagnostic.relativePath !== "") return;
  counts.set(language, (counts.get(language) ?? 0) + 1);
}

/** Which facts of a run stay out of the per-file cache (persistFileFacts). */
interface FactCacheExclusions {
  /** Files a diagnostic names. */
  readonly paths: ReadonlySet<string>;
  /** Languages whose adapter reported a diagnostic that names no file: none of their files is cached. */
  readonly languages: ReadonlySet<string>;
  /** A diagnostic that names no file and that no language was charged with: no file of the run is cached. */
  readonly wholeRun: boolean;
}

/**
 * A diagnostic that names no file means the facts of any file of the response
 * that carried it may be incomplete. When the caller charged it to a language
 * (`pathlessByLanguage`, counted per adapter) only that language's files are
 * excluded; any such diagnostic left uncharged excludes the whole run.
 */
function factCacheExclusionsOf(
  diagnostics: readonly IndexDiagnostic[],
  pathlessByLanguage: ReadonlyMap<string, number>,
): FactCacheExclusions {
  const paths = new Set<string>();
  let pathless = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.relativePath === "") pathless += 1;
    else paths.add(diagnostic.relativePath);
  }
  const languages = new Set<string>();
  let charged = 0;
  for (const [language, count] of pathlessByLanguage) {
    if (count <= 0) continue;
    languages.add(language);
    charged += count;
  }
  return { paths, languages, wholeRun: pathless > charged };
}

export function persistFileFacts(input: {
  readonly repository: GraphRepository;
  readonly workspaceId: string;
  readonly hasCancelCheck: boolean;
  readonly throwIfCancelled: (step: string) => void;
  readonly withTransaction: <T>(fn: () => T) => T;
  readonly currentLanguagePaths: ReadonlySet<string>;
  readonly factMaps: readonly ReadonlyMap<string, FileFactRecord>[];
  readonly diagnostics: readonly IndexDiagnostic[];
  readonly pathlessByLanguage?: ReadonlyMap<string, number>;
}): void {
  if (!isFileFactStore(input.repository)) return;
  input.throwIfCancelled("persisting file facts");
  const store = input.repository;
  const pathlessByLanguage = input.pathlessByLanguage ?? NO_PATHLESS_DIAGNOSTICS;
  // A diagnostic that names no file (a worker's RESPONSE_TRUNCATED: response
  // or node budget reached) means any file of that response may have
  // incomplete facts: none of them is cached, and their cached facts are
  // dropped, so the next incremental run analyses them again instead of
  // reporting a truncated analysis as complete. The files of the language
  // whose adapter reported it are excluded; when the caller could not tell
  // which adapter that was, the whole run is (factCacheExclusionsOf).
  const exclusions = factCacheExclusionsOf(input.diagnostics, pathlessByLanguage);
  const uncached = (fact: { readonly relativePath: string; readonly language: string }): boolean =>
    exclusions.wholeRun ||
    exclusions.languages.has(fact.language) ||
    exclusions.paths.has(fact.relativePath);
  const toUpsert: FileFactRecord[] = [];
  for (const map of input.factMaps) {
    for (const record of map.values()) {
      if (!uncached(record)) {
        toUpsert.push(record);
      }
    }
  }
  const write = (): void => {
    // With a cancel check (an index job worker) this runs in a BEGIN IMMEDIATE
    // transaction and checks again inside it, as publishUnlessCancelled does:
    // the job manager sets the flag before it releases the build lease, and
    // the release needs the write lock, so a job cancelled before it holds the
    // lock writes nothing.
    if (input.hasCancelCheck) {
      input.throwIfCancelled("persisting file facts");
    }
    const existingFacts = store.listFileFacts(input.workspaceId);
    input.withTransaction(() => {
      if (toUpsert.length > 0) {
        store.upsertFileFacts(toUpsert);
      }
      for (const existing of existingFacts) {
        if (!input.currentLanguagePaths.has(existing.relativePath) || uncached(existing)) {
          store.deleteFileFact(input.workspaceId, existing.relativePath);
        }
      }
    });
  };
  const leaseStore = input.repository as GraphRepository & Partial<BuildLeaseStore>;
  if (input.hasCancelCheck && typeof leaseStore.withImmediateTransaction === "function") {
    leaseStore.withImmediateTransaction(write);
    return;
  }
  write();
}
