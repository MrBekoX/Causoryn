import {
  isLayerEdge,
  isStructuralContainment,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";
import type { SnapshotRead, WorkspaceSummaryMeta } from "@causoryn/domain/ports";

import { DEFAULT_INDEXED_ADAPTERS } from "../../composition/index.js";
import type { Coverage, LanguageCoverage } from "../../envelope.js";

const L2_LANGUAGES: ReadonlySet<string> = new Set([
  "typescript",
  "javascript",
  "csharp",
  "python",
  "java",
  "kotlin",
  "php",
]);
const L1_LANGUAGES: ReadonlySet<string> = new Set(["go", "rust"]);
const ADAPTER_LANGUAGE_ORDER: ReadonlyMap<string, number> = new Map(
  DEFAULT_INDEXED_ADAPTERS.map((adapter, index) => [adapter.language, index]),
);

function isAstOrSymbolNode(node: GraphNode): boolean {
  return (
    node.kind !== "Workspace" &&
    node.kind !== "File" &&
    node.kind !== "UnknownExternal"
  );
}

/**
 * Computes deterministic snapshot coverage statistics including per-language
 * breakdown (`byLanguage`) in sorted language key order.
 */
export function coverageOf(snapshot: SnapshotGraph): Coverage {
  const nodeById = new Map<string, GraphNode>(snapshot.nodes.map((node) => [node.id, node] as const));
  // The headline counts what the analyzers produced: an edge with a derived Package/Module
  // endpoint is structure and is left out, so the figures read the same with and without the layer
  // (kept in step with the in-memory summary of graph and the SQL aggregation of storage-sqlite).
  let totalEdges = 0;
  let unresolvedEdges = 0;
  for (const edge of snapshot.edges) {
    if (isLayerEdge(edge, nodeById)) continue;
    totalEdges += 1;
    if (edge.resolution === "unresolved") unresolvedEdges += 1;
  }
  const resolvedEdges = totalEdges - unresolvedEdges;
  const hasL2AstNodes = snapshot.nodes.some(
    (node) =>
      isAstOrSymbolNode(node) &&
      typeof node.language === "string" &&
      L2_LANGUAGES.has(node.language),
  );
  const hasL1AstNodes = snapshot.nodes.some(
    (node) =>
      isAstOrSymbolNode(node) &&
      typeof node.language === "string" &&
      L1_LANGUAGES.has(node.language),
  );
  const tier: Coverage["tier"] = hasL2AstNodes ? "L2" : hasL1AstNodes ? "L1" : "L0";
  const coverageRatio =
    totalEdges === 0 ? 0 : Math.round((resolvedEdges / totalEdges) * 10_000) / 10_000;

  interface MutableLangBucket {
    files: number;
    hasAstSymbols: boolean;
    verifiedEdges: number;
    heuristicEdges: number;
    unresolvedEdges: number;
  }
  const buckets = new Map<string, MutableLangBucket>();
  const ensureBucket = (lang: string): MutableLangBucket => {
    let bucket = buckets.get(lang);
    if (bucket === undefined) {
      bucket = {
        files: 0,
        hasAstSymbols: false,
        verifiedEdges: 0,
        heuristicEdges: 0,
        unresolvedEdges: 0,
      };
      buckets.set(lang, bucket);
    }
    return bucket;
  };

  for (const node of snapshot.nodes) {
    if (typeof node.language === "string" && node.language.length > 0) {
      const bucket = ensureBucket(node.language);
      if (node.kind === "File") {
        bucket.files += 1;
      } else if (isAstOrSymbolNode(node)) {
        bucket.hasAstSymbols = true;
      }
    }
  }

  for (const edge of snapshot.edges) {
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    // Structural containment (Workspace, Package and Module -> child) says nothing about what an
    // analyzer resolved, so it never counts towards a language bucket. Kept in step with the
    // in-memory summary (graph) and the SQL aggregation (storage-sqlite).
    if (isStructuralContainment(edge, nodeById)) continue;
    const lang =
      typeof fromNode?.language === "string" && fromNode.language.length > 0
        ? fromNode.language
        : typeof toNode?.language === "string" && toNode.language.length > 0
          ? toNode.language
          : undefined;
    if (lang === undefined) continue;
    const bucket = ensureBucket(lang);
    if (edge.resolution === "verified") {
      bucket.verifiedEdges += 1;
    } else if (edge.resolution === "heuristic") {
      bucket.heuristicEdges += 1;
    } else {
      bucket.unresolvedEdges += 1;
    }
  }

  const byLanguage: Record<string, LanguageCoverage> = {};
  const sortedLanguages = [...buckets.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const lang of sortedLanguages) {
    const bucket = buckets.get(lang) as MutableLangBucket;
    const langTier: LanguageCoverage["tier"] = !bucket.hasAstSymbols
      ? "L0"
      : L2_LANGUAGES.has(lang)
        ? "L2"
        : "L1";
    const langTotal = bucket.verifiedEdges + bucket.heuristicEdges + bucket.unresolvedEdges;
    const langResolved = bucket.verifiedEdges + bucket.heuristicEdges;
    const langRatio =
      langTotal === 0 ? 0 : Math.round((langResolved / langTotal) * 10_000) / 10_000;
    byLanguage[lang] = {
      tier: langTier,
      files: bucket.files,
      verifiedEdges: bucket.verifiedEdges,
      heuristicEdges: bucket.heuristicEdges,
      unresolvedEdges: bucket.unresolvedEdges,
      coverageRatio: langRatio,
    };
  }

  return {
    tier,
    resolvedEdges,
    unresolvedEdges,
    totalEdges,
    coverageRatio,
    byLanguage,
  };
}

export function staleWarningFromState(state: string, stale: boolean): string[] {
  const warnings: string[] = [];
  if (stale) {
    warnings.push("the published snapshot is stale (stale=true); re-indexing is recommended");
  }
  if (state === "partial") {
    warnings.push(
      "snapshot is partial; coverage may be incomplete (empty sources, parse diagnostics, or out-of-scope files)",
    );
  }
  return warnings;
}

export function envelopeStatusFromState(state: string): "ok" | "partial" {
  return state === "partial" ? "partial" : "ok";
}

export function compareLanguageOrder(a: string, b: string): number {
  const rankA = ADAPTER_LANGUAGE_ORDER.get(a);
  const rankB = ADAPTER_LANGUAGE_ORDER.get(b);
  if (rankA !== undefined && rankB !== undefined) {
    return rankA - rankB;
  }
  if (rankA !== undefined) return -1;
  if (rankB !== undefined) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Zero-hydration `Coverage` builder matching `coverageOf(snapshot)` bit-for-bit
 * from aggregated `WorkspaceSummaryMeta`.
 */
export function coverageFromSummaryMeta(meta: WorkspaceSummaryMeta): Coverage {
  // Headline figures leave out the structure layer's edges (see `coverageOf`); the raw
  // `edgeCount` and `resolutions` of the summary keep them.
  const totalEdges = meta.edgeCount - (meta.layerEdges?.total ?? 0);
  const unresolvedEdges = meta.resolutions.unresolved - (meta.layerEdges?.unresolved ?? 0);
  const resolvedEdges = totalEdges - unresolvedEdges;
  const hasL2AstNodes = meta.languageCoverage.some(
    (entry) => entry.hasNonFileSymbols && L2_LANGUAGES.has(entry.language),
  );
  const hasL1AstNodes = meta.languageCoverage.some(
    (entry) => entry.hasNonFileSymbols && L1_LANGUAGES.has(entry.language),
  );
  const tier: Coverage["tier"] = hasL2AstNodes ? "L2" : hasL1AstNodes ? "L1" : "L0";
  const coverageRatio =
    totalEdges === 0 ? 0 : Math.round((resolvedEdges / totalEdges) * 10_000) / 10_000;

  const byLanguage: Record<string, LanguageCoverage> = {};
  const sortedCoverage = [...meta.languageCoverage].sort((a, b) =>
    a.language < b.language ? -1 : a.language > b.language ? 1 : 0,
  );
  for (const entry of sortedCoverage) {
    const langTier: LanguageCoverage["tier"] = !entry.hasNonFileSymbols
      ? "L0"
      : L2_LANGUAGES.has(entry.language)
        ? "L2"
        : "L1";
    const langTotal = entry.verifiedEdges + entry.heuristicEdges + entry.unresolvedEdges;
    const langResolved = entry.verifiedEdges + entry.heuristicEdges;
    const langRatio =
      langTotal === 0 ? 0 : Math.round((langResolved / langTotal) * 10_000) / 10_000;
    byLanguage[entry.language] = {
      tier: langTier,
      files: entry.files,
      verifiedEdges: entry.verifiedEdges,
      heuristicEdges: entry.heuristicEdges,
      unresolvedEdges: entry.unresolvedEdges,
      coverageRatio: langRatio,
    };
  }

  return {
    tier,
    resolvedEdges,
    unresolvedEdges,
    totalEdges,
    coverageRatio,
    byLanguage,
  };
}

export function staleWarningOf(read: SnapshotRead): string[] {
  return staleWarningFromState(read.snapshot.meta.state, read.stale);
}

export function envelopeStatusOf(read: SnapshotRead): "ok" | "partial" {
  return envelopeStatusFromState(read.snapshot.meta.state);
}

export function countEdgesByKind(snapshot: SnapshotGraph): Record<string, number> {
  const counts = new Map<string, number>();
  for (const edge of snapshot.edges) {
    counts.set(edge.kind, (counts.get(edge.kind) ?? 0) + 1);
  }
  const out: Record<string, number> = {};
  for (const key of [...counts.keys()].sort()) {
    out[key] = counts.get(key) ?? 0;
  }
  return out;
}
