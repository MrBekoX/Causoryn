/**
 * Tree-sitter extras. A grammar lists node types that may stand between any two tokens of any rule without being part of it; the three grammars of the worker list comments only
 * (verified on the pinned grammars with `Node.isExtra`: Java and Kotlin `line_comment` and `block_comment`, PHP `comment`). A comment is a named node, so it is counted by
 * `namedChildCount`, it is the child `namedChild(i)` returns, and it moves every position behind it: `f(/* c *\/ x)` has two named children in its argument list. A decision that reads a
 * child count or a child by position reads these helpers instead, so a comment never changes it.
 *
 * Each helper reads at most `MAX_SCAN` children (`namedChild(i)` costs `i` in the node API), so a node with a flood of comments costs a bounded scan. A scan that stops before the end
 * says so, and the answer that depends on the part it did not read is unknown, never absent: `scanKids` returns `complete: false`, and every other helper counts the stop in the
 * `scanLedger`, which the driver reads after each file (a file whose reads were cut is unreadable: its calls are capped, see `markUnreadable`).
 */
import type { TreeNodeLike } from "./types.js";

/**
 * The count of scans that ended before the end of a node's children and could not say so to their caller: a read that answers "absent" or a short list although children were
 * left unread. The driver reads it before and after a file is outlined; a file with a difference has an unknown part (`markUnreadable`).
 */
export const scanLedger = { unreadScans: 0 };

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
  // Children past the window were not read: the answer `null` is "unknown" and not "there is none".
  if (node.namedChildCount > count) scanLedger.unreadScans += 1;
  return null;
}

/** How many named children of `node` are not extras; `MAX_SCAN + 1` when the node has more children than are scanned (a count that is not exact). */
export function codeChildCount(node: TreeNodeLike): number {
  if (node.namedChildCount > MAX_SCAN) {
    scanLedger.unreadScans += 1;
    return MAX_SCAN + 1;
  }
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
  if (node.childCount > count) scanLedger.unreadScans += 1;
  return null;
}

/** What a bounded scan of the children of a node read. */
export interface KidScan {
  /** The children that are not extras, at most `limit` of them, in order. */
  readonly kids: TreeNodeLike[];
  /** True when every child of the node was examined: `kids` is then the whole list. False when the scan stopped first (`limit` code children were found, or the window of extras ended), so a child may stand past `kids`. */
  readonly complete: boolean;
}

/**
 * The children of `node` (named or not) that are not extras, at most `limit` of them, and whether that is all of them. Extras are not counted against `limit`, so a comment never
 * pushes a child out of the read; at most `limit + MAX_SCAN` children are read, so a node with a flood of comments costs a bounded scan. A caller that must know that there is no
 * further child asks for `limit + 1` and reads `complete`: `kids.length <= limit && complete`.
 */
export function scanKids(node: TreeNodeLike, limit: number): KidScan {
  const out: TreeNodeLike[] = [];
  const count = Math.min(node.childCount, limit + MAX_SCAN);
  let index = 0;
  for (; index < count && out.length < limit; index += 1) {
    const child = node.child(index);
    if (child !== null && !EXTRA_TYPES.has(child.type)) out.push(child);
  }
  return { kids: out, complete: index >= node.childCount };
}

/**
 * The children of `node` (named or not) that are not extras, at most `limit` of them (see `scanKids`). A scan that ended in the window of extras before it found `limit` children,
 * with children left unread, returns a list that looks complete and is not: it is counted in the `scanLedger`. A caller that needs the exact list uses `scanKids`.
 */
export function codeKids(node: TreeNodeLike, limit: number): TreeNodeLike[] {
  const scan = scanKids(node, limit);
  if (!scan.complete && scan.kids.length < limit) scanLedger.unreadScans += 1;
  return scan.kids;
}
