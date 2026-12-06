import type { GraphNode } from "@causoryn/domain";

/**
 * Two small helpers every module of the preflight core shares: the string order all output is
 * sorted by, and the path convention of a File node. They live here, neutral, so the manifest,
 * the contract-link and the test-plan modules depend on one definition and not on each other.
 * Internal: not exported from the package entry.
 */

/** Code-unit string order (locale independent), the total order of every sorted output. */
export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The path a File node stands for: its qualifiedName when that is a path (TS adapter convention,
 * takes precedence), else its location's relativePath, else the qualifiedName.
 */
export function filePathOf(node: GraphNode): string {
  return node.qualifiedName.includes("/")
    ? node.qualifiedName
    : (node.location?.relativePath ?? node.qualifiedName);
}
