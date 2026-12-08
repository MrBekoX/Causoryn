/**
 * tree-sitter-kotlin 1.1.0 inserts a zero-width hidden `MISSING _class_member_semi` right before the closing brace of a one-line class body that holds a member (`class A { fun b() = 1 }`,
 * `object O { fun z() = 2 }`, `interface I { fun f() }`, `class A { val x = 1 }`). The tree is otherwise correct, and Kotlin allows a class member to end at the closing brace without a
 * semicolon (Kotlin grammar: classMemberDeclarations is `(classMemberDeclaration semis?)*`), so that one node does not damage the file. Every other `MISSING` or `ERROR` node does:
 * two members on one line (`class E { fun f() {} fun g() {} }`) give a real `ERROR`.
 */
import type { TreeNodeLike } from "../types.js";

/** Longest class body (in characters) that is checked for the node; a longer one on one line is damaged. */
const MAX_BODY_CHARS = 4_096;
/** Most children of a node that is looked through for an error. */
const MAX_CHILDREN = 100_000;
/** The S-expression ending of a body whose only fault is the missing semicolon before its closing brace. */
const TAIL = "(MISSING _class_member_semi))";

/** True when the error of `body` (a `class_body`) is the one benign missing semicolon, and nothing else. */
function isBenignBody(body: TreeNodeLike): boolean {
  if (body.type !== "class_body" || body.startPosition.row !== body.endPosition.row || body.endIndex - body.startIndex > MAX_BODY_CHARS) return false;
  const count = body.childCount;
  if (count < 3 || body.child(count - 1)?.type !== "}") return false;
  for (let at = 0; at < count; at += 1) {
    const child = body.child(at);
    if (child === null || child.hasError || child.type === "ERROR") return false;
  }
  const shape = body.toString();
  return shape.endsWith(TAIL) && shape.indexOf("MISSING") === shape.length - TAIL.length + 1;
}

/** The S-expression of the empty list `[]` as the parser reads it: a collection literal around one missing identifier. */
const EMPTY_LIST = "(collection_literal (MISSING identifier))";

/**
 * True when `node` is the empty list `[]` (an annotation argument or the default of an annotation parameter, `val path: Array<String> = []`). tree-sitter-kotlin 1.1.0 has no rule for a
 * collection literal without an element, so it inserts a zero-width missing identifier; the tree is otherwise correct and the code is valid Kotlin.
 */
function isEmptyList(node: TreeNodeLike): boolean {
  return node.type === "collection_literal" && node.childCount === 3 && node.toString() === EMPTY_LIST && node.child(0)?.type === "[" && node.child(2)?.type === "]";
}

/**
 * True when the tree holds a syntax error other than the benign ones (the missing semicolon of a one-line class body, the empty list `[]`). Only the nodes that lead to an error are looked at.
 */
export function hasRealError(root: TreeNodeLike): boolean {
  if (!root.hasError) return false;
  const stack: TreeNodeLike[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as TreeNodeLike;
    if (node.type === "ERROR") return true;
    if (isBenignBody(node) || isEmptyList(node)) continue;
    if (node.childCount > MAX_CHILDREN) return true;
    let below = false;
    for (let at = 0; at < node.childCount; at += 1) {
      const child = node.child(at);
      if (child === null) continue;
      if (child.type === "ERROR" || child.hasError) {
        below = true;
        stack.push(child);
      }
    }
    // The error is in this node itself (a missing token among its children): nothing below it explains it.
    if (!below) return true;
  }
  return false;
}
