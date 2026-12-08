/**
 * Small helpers over the Java syntax tree. Everything here works on a cursor or on a node that is
 * already small (a name, a type): none of it recurses, and none of it reads all children of a node
 * that may have thousands of them by index (`namedChild(i)` costs `i`), so a very wide node costs one
 * pass, not a quadratic one.
 */
import { codeKids } from "../extras.js";
import { withoutComments } from "../names.js";
import type { SourceSpan, TreeCursorLike, TreeNodeLike } from "../types.js";

/** Node types of comments; they carry no facts. */
export const COMMENT_TYPES: ReadonlySet<string> = new Set(["line_comment", "block_comment"]);

/** Longest source text (in UTF-16 units) of a node that is read as a name. */
const MAX_NAME_SOURCE = 1_024;
/** Most segments followed in a qualified name. */
const MAX_NAME_SEGMENTS = 256;

/** The 1-based inclusive line range of a node. */
export function spanOf(node: TreeNodeLike): SourceSpan {
  return { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 };
}

/** The text of a node when it is short enough to be a name, without whitespace and comments (a comment is an extra that may stand between any two tokens); otherwise `undefined`. */
export function compactText(node: TreeNodeLike): string | undefined {
  if (node.endIndex - node.startIndex > MAX_NAME_SOURCE) return undefined;
  return withoutComments(node.text, "java").replace(/\s+/gu, "");
}

/** Removes balanced `<...>` type arguments from a compact type name (`Map.Entry<K,V>` -> `Map.Entry`). */
export function stripTypeArguments(name: string): string {
  let depth = 0;
  let result = "";
  for (const character of name) {
    if (character === "<") depth += 1;
    else if (character === ">") depth = Math.max(0, depth - 1);
    else if (depth === 0) result += character;
  }
  return result;
}

/**
 * The dotted name a `scoped_identifier` or `identifier` stands for (`a.b.C`). The tree is followed
 * from the last segment to the first by a loop, so a hostile chain costs time, not stack.
 */
export function scopedName(node: TreeNodeLike | null): string | undefined {
  const parts: string[] = [];
  let current: TreeNodeLike | null = node;
  for (let step = 0; current !== null && step < MAX_NAME_SEGMENTS; step += 1) {
    if (current.type === "identifier" || current.type === "type_identifier") {
      const text = compactText(current);
      if (text === undefined) return undefined;
      parts.push(text);
      return parts.reverse().join(".");
    }
    if (current.type !== "scoped_identifier" && current.type !== "scoped_type_identifier") return undefined;
    const name: TreeNodeLike | null = current.childForFieldName("name");
    const text = name === null ? undefined : compactText(name);
    if (text === undefined) return undefined;
    parts.push(text);
    current = current.childForFieldName("scope");
  }
  return undefined;
}

/**
 * The simple or qualified type name a type node writes, without generic arguments. Primitive types,
 * arrays, `void` and the literal `var` have no class name and give `undefined`.
 */
export function typeNameOf(node: TreeNodeLike | null): string | undefined {
  let current: TreeNodeLike | null = node;
  for (let step = 0; current !== null && step < 8; step += 1) {
    switch (current.type) {
      case "type_identifier": {
        const text = compactText(current);
        return text === "var" ? undefined : text;
      }
      case "scoped_type_identifier": {
        const text = compactText(current);
        return text === undefined ? undefined : stripTypeArguments(text);
      }
      case "generic_type":
      case "annotated_type": {
        current = firstTypeChild(current);
        break;
      }
      default:
        return undefined;
    }
  }
  return undefined;
}

function firstTypeChild(node: TreeNodeLike): TreeNodeLike | null {
  return codeKids(node, 12).find((child) => child.isNamed && child.type !== "annotation" && child.type !== "marker_annotation" && child.type !== "type_arguments") ?? null;
}

/**
 * Calls `visit` for every direct child of the node under `cursor`, with the cursor on the child. The
 * cursor is back on the node afterwards. `visit` may return `false` to stop early.
 */
export function eachChild(cursor: TreeCursorLike, visit: (cursor: TreeCursorLike) => boolean | void): void {
  if (!cursor.gotoFirstChild()) return;
  try {
    do {
      if (visit(cursor) === false) break;
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.gotoParent();
  }
}

/** The first direct child of the node under `cursor` whose type is `type`, as a node. */
export function childOfType(cursor: TreeCursorLike, type: string): TreeNodeLike | null {
  let found: TreeNodeLike | null = null;
  eachChild(cursor, (child) => {
    if (child.nodeType !== type) return true;
    found = child.currentNode;
    return false;
  });
  return found;
}

/** Number of named children of `node` under `cursor`'s node, comments excluded (argument counting). */
export function namedChildCount(cursor: TreeCursorLike): number {
  let count = 0;
  eachChild(cursor, (child) => {
    if (child.nodeIsNamed && !COMMENT_TYPES.has(child.nodeType)) count += 1;
  });
  return count;
}

/** Number of arguments of the invocation under `cursor` (its `argument_list` child). */
export function argumentCount(cursor: TreeCursorLike): number {
  let count = 0;
  eachChild(cursor, (child) => {
    if (child.nodeType !== "argument_list") return true;
    count = namedChildCount(child);
    return false;
  });
  return count;
}
