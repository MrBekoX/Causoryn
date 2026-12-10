/**
 * The only way the worker walks a parse tree: an explicit-stack pre-order walk over a tree-sitter
 * cursor. It never recurses and never reads `node.children`, so a tree 300,000 levels deep costs
 * time, not stack. A depth cap and a work counter bound it; what was cut is reported through the
 * `WalkLimits.outcome` the caller shares between its walks.
 */
import { DEFAULT_LIMITS } from "./limits.js";
import type { TreeCursorLike, WalkLimits, WalkOutcome } from "./types.js";

/** Called when the walk enters a node; return `false` to skip the node's children. */
export type EnterVisitor = (cursor: TreeCursorLike, depth: number) => boolean;
/** Called when the walk leaves a node whose enter visitor ran (also for a skipped subtree). */
export type LeaveVisitor = (cursor: TreeCursorLike, depth: number) => void;

/** `shouldStop` is asked once per 4,096 visited nodes (whenever the count's low twelve bits are zero). */
const STOP_CHECK_MASK = 0xfff;

/** A fresh, empty outcome. */
export function newWalkOutcome(): WalkOutcome {
  return { visited: 0, depthExceeded: false, workExceeded: false, stopped: false };
}

/** Limits for the walks of one file; the production caps unless overridden. */
export function newWalkLimits(
  maxDepth: number = DEFAULT_LIMITS.maxWalkDepth,
  maxWork: number = DEFAULT_LIMITS.maxWalkWork,
  shouldStop?: () => boolean,
): WalkLimits {
  return { maxDepth, maxWork, ...(shouldStop === undefined ? {} : { shouldStop }), outcome: newWalkOutcome() };
}

/**
 * Walks the subtree under `cursor` in pre-order. The cursor ends on the node it started on (or
 * wherever the work budget stopped it). `enter` runs for every node before its children, `leave`
 * after them.
 */
export function walkPreOrder(
  cursor: TreeCursorLike,
  limits: WalkLimits,
  enter: EnterVisitor,
  leave?: LeaveVisitor,
): void {
  const outcome = limits.outcome;
  if (outcome.stopped) return;
  let depth = 0;
  for (;;) {
    outcome.visited += 1;
    if (outcome.visited > limits.maxWork) {
      outcome.workExceeded = true;
      return;
    }
    if ((outcome.visited & STOP_CHECK_MASK) === 0 && limits.shouldStop?.() === true) {
      outcome.stopped = true;
      return;
    }
    let descended = false;
    if (enter(cursor, depth)) {
      if (depth < limits.maxDepth) {
        descended = cursor.gotoFirstChild();
      } else if (cursor.gotoFirstChild()) {
        // Below the cap: the subtree is skipped, and the caller is told.
        outcome.depthExceeded = true;
        cursor.gotoParent();
      }
    }
    if (descended) {
      depth += 1;
      continue;
    }
    leave?.(cursor, depth);
    // Climb until a sibling is found; reaching the start node again ends the walk, so a walk that
    // starts below the root never leaves its subtree.
    for (;;) {
      if (depth === 0) return;
      if (cursor.gotoNextSibling()) break;
      if (!cursor.gotoParent()) return;
      depth -= 1;
      leave?.(cursor, depth);
    }
  }
}
