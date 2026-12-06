/**
 * The supertypes of the top-level types of one file, read before the walk that builds the outline.
 * Whether a class may be a Kotest spec decides how its `init` blocks and constructor lambdas are read,
 * and that decision must not depend on whether a base class is declared before or after the class. An
 * unqualified supertype of a top-level class names a top-level type (of this file, of the package or
 * an import), so only the top-level types of the file are recorded: a nested type or a type inside a
 * function is not visible at the class and never stands in for it. The scan visits the file's
 * declarations only, never a body or an expression; it has its own work budget, so the budget of the
 * walk is not spent twice.
 */
import type { TreeCursorLike, WalkLimits } from "../types.js";
import { newWalkOutcome, walkPreOrder } from "../walk.js";
import { readHeritage } from "./heritage.js";
import { nameOf } from "./shapes.js";
import type { KotlinState } from "./state.js";

/** Nodes that declare a type with supertypes. */
const TYPE_NODES: ReadonlySet<string> = new Set(["class_declaration", "object_declaration"]);

/**
 * Records `state.typeSupers` for every top-level type declaration of the file; a name two of them
 * share has no single answer (`null`). The cursor ends on the node it started on.
 */
export function prescanSupertypes(root: TreeCursorLike, limits: WalkLimits, state: KotlinState): void {
  const own: WalkLimits = {
    maxDepth: limits.maxDepth,
    maxWork: limits.maxWork,
    ...(limits.shouldStop === undefined ? {} : { shouldStop: limits.shouldStop }),
    outcome: newWalkOutcome(),
  };
  walkPreOrder(root, own, (cursor) => {
    const type = cursor.nodeType;
    if (type === "source_file") return true;
    if (!TYPE_NODES.has(type)) return false;
    const node = cursor.currentNode;
    const name = nameOf(node.childForFieldName("name"));
    if (name !== undefined) state.typeSupers.set(name, state.typeSupers.has(name) ? null : readHeritage(node, "", false).names);
    return false;
  });
  // A walk that stopped early leaves the cursor anywhere: the main walk starts from the root.
  while (root.gotoParent()) {
    // climbing
  }
  if (own.outcome.stopped) limits.outcome.stopped = true;
}
