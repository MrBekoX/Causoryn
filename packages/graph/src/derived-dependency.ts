import { DERIVATION_EVIDENCE_KIND_PREFIX, EDGE_KIND_SET, type EdgeKind } from "@causoryn/domain";

/**
 * Derivation record of a derived `Module -> Module DEPENDS_ON` edge (the Package/Module layer).
 *
 * A graph edge has no attribute bag, so the file-level kinds an edge was folded from travel as a
 * content-addressed evidence record: `kind` is `module-layer:<KIND>[+<KIND>...]` (kinds sorted,
 * for example `module-layer:CALLS+IMPORTS`). The indexer writes one record per distinct kind set
 * and lists it first in the edge's `evidenceIds`; a `scope: modules` rule reads it back to keep
 * the exact meaning of its own `edgeKinds`.
 */

/** `module-layer:CALLS+IMPORTS` for a set of folded kinds (sorted, de-duplicated). */
export function derivedDependencyEvidenceKind(kinds: Iterable<EdgeKind>): string {
  return `${DERIVATION_EVIDENCE_KIND_PREFIX}${[...new Set(kinds)].sort().join("+")}`;
}

/**
 * The kinds recorded by a derivation evidence kind, or `undefined` when `evidenceKind` is not a
 * derivation record (or lists something that is not an edge kind).
 */
export function derivedDependencyKinds(evidenceKind: string): readonly EdgeKind[] | undefined {
  if (!evidenceKind.startsWith(DERIVATION_EVIDENCE_KIND_PREFIX)) return undefined;
  const parts = evidenceKind.slice(DERIVATION_EVIDENCE_KIND_PREFIX.length).split("+");
  if (parts.some((part) => !EDGE_KIND_SET.has(part))) return undefined;
  return parts as EdgeKind[];
}
