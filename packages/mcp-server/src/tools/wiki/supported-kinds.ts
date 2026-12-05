import type { SnapshotGraph } from "@causoryn/domain";
import type { IndexedAdapterInfo } from "@causoryn/domain/ports";
import { WikiPageKindSchema, type WikiPageKind } from "@causoryn/wiki";

import { DEFAULT_INDEXED_ADAPTERS } from "../../composition/index.js";

/**
 * Page kinds the wiki can honestly produce for a graph snapshot (WP4, B12;
 * TŞ §16A.1 unsupported rule), derived from the real adapter capabilities.
 *
 * Rule: route/endpoint extraction is a framework-linker capability (TŞ L3),
 * so the `api` kind needs at least one adapter, among those whose language is
 * present in the snapshot, that declares a framework linker. Every other kind
 * is derived from graph structure or from the graph/history engines and does
 * not depend on an adapter capability. When no node of the snapshot carries
 * a language (older graphs), all default adapters are considered present.
 * With the five shipped adapters this returns every kind; the function exists
 * so that a build with a linker-less adapter set degrades the `api` root to
 * `unsupported` instead of silently emitting an empty endpoint list.
 */

const FRAMEWORK_LINKER_NONE = "none";

function adaptersPresent(
  graph: SnapshotGraph,
  adapters: readonly IndexedAdapterInfo[],
): readonly IndexedAdapterInfo[] {
  const languages = new Set<string>();
  for (const node of graph.nodes) {
    if (node.language !== undefined) languages.add(node.language.toLowerCase());
  }
  if (languages.size === 0) return adapters;
  return adapters.filter((adapter) => languages.has(adapter.language));
}

export function wikiSupportedPageKinds(
  graph: SnapshotGraph,
  adapters: readonly IndexedAdapterInfo[] = DEFAULT_INDEXED_ADAPTERS,
): readonly WikiPageKind[] {
  const present = adaptersPresent(graph, adapters);
  const hasLinker = present.some(
    (adapter) => adapter.levels.frameworkLinkers.trim().toLowerCase() !== FRAMEWORK_LINKER_NONE,
  );
  return WikiPageKindSchema.options.filter((kind) => kind !== "api" || hasLinker);
}
