/**
 * Tree-sitter extras. A grammar lists node types that may stand between any two tokens of any rule without being part of it; the three grammars of the worker list comments only
 * (verified on the pinned grammars with `Node.isExtra`: Java and Kotlin `line_comment` and `block_comment`, PHP `comment`). A comment is a named node, so it is counted by
 * `namedChildCount`, it is the child `namedChild(i)` returns, and it moves every position behind it: `f(/* c *\/ x)` has two named children in its argument list. A decision that reads a
 * child count or a child by position reads these helpers instead, so a comment never changes it.
 *
 * Each helper reads at most `MAX_SCAN` children (`namedChild(i)` costs `i` in the node API), so a node with a flood of comments costs a bounded scan and answers `undefined`.
 */
import type { TreeNodeLike } from "./types.js";

/** The types of the extras of the Java, Kotlin and PHP grammars. */
const EXTRA_TYPES: ReadonlySet<string> = new Set(["line_comment", "block_comment", "comment"]);

/** Most children of one node that a positional read scans. */
export const MAX_SCAN = 256;

/** True for a node type that is an extra (a comment). */
export function isExtraType(type: string): boolean {
  return EXTRA_TYPES.has(type);
}

/** The `index`-th named child of `node` that is not an extra, or `null` when there is none (or it lies past the `MAX_SCAN` children read). */
export function codeChild(node: TreeNodeLike, index: number): TreeNodeLike | null {
  const count = Math.min(node.namedChildCount, MAX_SCAN);
  let seen = 0;
  for (let at = 0; at < count; at += 1) {
    const child = node.namedChild(at);
    if (child === null || EXTRA_TYPES.has(child.type)) continue;
    if (seen === index) return child;
    seen += 1;
  }
  return null;
}

/** How many named children of `node` are not extras; `MAX_SCAN + 1` when the node has more children than are scanned (a count that is not exact). */
export function codeChildCount(node: TreeNodeLike): number {
  if (node.namedChildCount > MAX_SCAN) return MAX_SCAN + 1;
  let seen = 0;
  for (let at = 0; at < node.namedChildCount; at += 1) {
    const child = node.namedChild(at);
    if (child !== null && !EXTRA_TYPES.has(child.type)) seen += 1;
  }
  return seen;
}

/** The `index`-th child of `node` (named or not) that is not an extra, or `null`; reads at most `MAX_SCAN` children. */
export function nthChild(node: TreeNodeLike, index: number): TreeNodeLike | null {
  const count = Math.min(node.childCount, MAX_SCAN);
  let seen = 0;
  for (let at = 0; at < count; at += 1) {
    const child = node.child(at);
    if (child === null || EXTRA_TYPES.has(child.type)) continue;
    if (seen === index) return child;
    seen += 1;
  }
  return null;
}

/**
 * The children of `node` (named or not) that are not extras, at most `limit` of them. Extras are not counted against `limit`, so a comment never pushes a child out of the read;
 * at most `limit + MAX_SCAN` children are read, so a node with a flood of comments costs a bounded scan.
 */
export function codeKids(node: TreeNodeLike, limit: number): TreeNodeLike[] {
  const out: TreeNodeLike[] = [];
  const count = Math.min(node.childCount, limit + MAX_SCAN);
  for (let index = 0; index < count && out.length < limit; index += 1) {
    const child = node.child(index);
    if (child !== null && !EXTRA_TYPES.has(child.type)) out.push(child);
  }
  return out;
}
