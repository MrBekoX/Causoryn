/**
 * The supertypes of the types of one file, read before the walk that builds the outline. Whether a
 * class may be a Kotest spec decides how its `init` blocks and constructor lambdas are read, and that
 * decision must not depend on whether a base class is declared before or after the class. The scan
 * visits only the type declarations (top-level and nested in class bodies), never a function body or
 * an expression; it has its own work budget, so the budget of the walk is not spent twice.
 */
import type { TreeCursorLike, WalkLimits } from "../types.js";
import { newWalkOutcome, walkPreOrder } from "../walk.js";
import { readHeritage } from "./heritage.js";
import { nameOf } from "./shapes.js";
import type { KotlinState } from "./state.js";

/** Nodes the scan descends into: the file and the bodies of types. */
const CONTAINERS: ReadonlySet<string> = new Set(["source_file", "class_body", "enum_class_body"]);
/** Nodes that declare a type with supertypes. */
const TYPE_NODES: ReadonlySet<string> = new Set(["class_declaration", "object_declaration", "companion_object"]);

/**
 * Records `state.typeSupers` for every type declaration the scan reaches. A type declared inside a
 * function stays unknown until the walk reaches it. The cursor ends on the node it started on.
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
    if (CONTAINERS.has(type)) return true;
    if (!TYPE_NODES.has(type)) return false;
    const node = cursor.currentNode;
    const name = nameOf(node.childForFieldName("name")) ?? (type === "companion_object" ? "Companion" : undefined);
    if (name !== undefined) {
      state.typeSupers.set(name, state.typeSupers.has(name) ? null : readHeritage(node, "", false).names);
      state.prescannedTypes.add(node.startIndex);
    }
    return true;
  });
  // A walk that stopped early leaves the cursor anywhere: the main walk starts from the root.
  while (root.gotoParent()) {
    // climbing
  }
  if (own.outcome.stopped) limits.outcome.stopped = true;
}
