/**
 * Small readers over the PHP parse tree that several modules share. Lists of children of unknown
 * length (arguments, parameters, members) are read with the cursor, which is linear; the node API
 * `namedChild(i)` is only used for children that are bounded by the grammar or by an explicit cap.
 */
import { boundedName, boundedQualifiedName, withoutComments } from "../names.js";
import type { SourceSpan, TreeCursorLike, TreeNodeLike } from "../types.js";

/** Longest list read through the node API (`namedChild(i)` costs `i`). */
export const SMALL_LIST = 32;

export function spanOf(node: TreeNodeLike): SourceSpan {
  return { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 };
}

/** The text of a name node without whitespace or comments in between (`A \ B` is `A\B`; a comment is an extra that may stand between any two tokens). */
export function compact(text: string): string {
  return withoutComments(text, "php").replace(/\s+/gu, "");
}

/** A qualified name as written, without whitespace; a leading backslash is kept (it marks an absolute name). */
export function nameOf(node: TreeNodeLike): string {
  return boundedQualifiedName(compact(node.text));
}

/**
 * A class-like name as written, whitespace removed. A name relative to the namespace
 * (`namespace\Foo`) becomes absolute (`\Ns\Foo`) so the resolver does not read it twice.
 */
export function writtenName(node: TreeNodeLike, namespace: string): string {
  const text = compact(node.text);
  if (node.type !== "relative_name") return boundedQualifiedName(text);
  const rest = text.replace(/^namespace\\/iu, "");
  return boundedQualifiedName(namespace === "" ? `\\${rest}` : `\\${namespace}\\${rest}`);
}

/** The name without a leading backslash. */
export function stripLeading(name: string): string {
  return name.startsWith("\\") ? name.slice(1) : name;
}

/** The last segment of a qualified name. */
export function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf("\\") + 1);
}

/** A simple name for graph nodes. */
export function simpleName(node: TreeNodeLike): string {
  return boundedName(node.text);
}

/**
 * Runs `visit` for every direct child of the node the cursor is on, in order, and leaves the cursor
 * on that node again. `visit` returns `false` to stop early.
 */
export function eachChild(cursor: TreeCursorLike, visit: (cursor: TreeCursorLike) => boolean | void): void {
  if (!cursor.gotoFirstChild()) return;
  try {
    do {
      if (visit(cursor) === false) return;
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.gotoParent();
  }
}

/** Value of a PHP escape sequence inside a string literal, for the sequences that can occur in a path. */
function unescape(text: string): string {
  switch (text) {
    case "\\'":
      return "'";
    case '\\"':
      return '"';
    case "\\\\":
      return "\\";
    case "\\$":
      return "$";
    default:
      return text;
  }
}

/** Longest literal read from source (a route path or an include path). */
const MAX_LITERAL_PARTS = 64;

/**
 * The value of a string literal without interpolation, or `undefined` for anything else (a variable,
 * a concatenation, a string with `$name` or `{$expr}` parts, a very long literal).
 */
export function literalString(node: TreeNodeLike | null | undefined): string | undefined {
  if (node === null || node === undefined) return undefined;
  if (node.type !== "string" && node.type !== "encapsed_string") return undefined;
  if (node.namedChildCount > MAX_LITERAL_PARTS) return undefined;
  let value = "";
  for (let index = 0; index < node.namedChildCount; index += 1) {
    const part = node.namedChild(index);
    if (part === null) continue;
    if (part.type === "string_content") value += part.text;
    else if (part.type === "escape_sequence") value += unescape(part.text);
    else return undefined;
  }
  return value;
}

/** True for the PHP names that stand for the class itself or its parent in type and call positions. */
export function isRelativeScopeName(text: string): boolean {
  return text === "self" || text === "static" || text === "parent";
}

/** The first named child of `node` whose type is one of `types`, among the first `SMALL_LIST` children. */
export function firstNamedChild(node: TreeNodeLike, types: ReadonlySet<string>): TreeNodeLike | undefined {
  const count = Math.min(node.namedChildCount, SMALL_LIST);
  for (let index = 0; index < count; index += 1) {
    const child = node.namedChild(index);
    if (child !== null && types.has(child.type)) return child;
  }
  return undefined;
}

export const NAME_TYPES: ReadonlySet<string> = new Set(["name", "qualified_name", "relative_name"]);
