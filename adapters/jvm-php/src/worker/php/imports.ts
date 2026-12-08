/**
 * IMPORTS facts of a PHP file: `use` declarations (single, aliased, grouped, `use function`,
 * `use const`) and `require` / `include` of a path that can be known from the source. A path is
 * known when it is a string literal without interpolation, optionally joined with `__DIR__`
 * (also through `dirname(__DIR__)` or `__FILE__`) by the `.` operator. Anything else is a dynamic
 * include: the resolver emits no edge and says so in a warning.
 */
import path from "node:path";
import { boundedQualifiedName } from "../names.js";
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import type { PhpState } from "./state.js";
import { asciiLower, compact, eachChild, lastSegment, literalString, ROOT_MARK, stripLeading } from "./syntax.js";
import { codeChild, codeChildCount } from "../extras.js";

/** Nesting levels followed in an include expression (parentheses, concatenations in parentheses). */
const MAX_EXPRESSION_DEPTH = 8;
/** Operands of one concatenation chain that are read. */
const MAX_CONCATENATION_PARTS = 32;

function clauseName(cursor: TreeCursorLike): { name: string; alias: string | undefined; kind: string | undefined } {
  const read: { name: string; alias: string | undefined; kind: string | undefined } = {
    name: "",
    alias: undefined,
    kind: undefined,
  };
  eachChild(cursor, (part) => {
    const field = part.currentFieldName;
    const type = part.nodeType;
    if (field === "alias") read.alias = part.nodeText;
    else if (field === "type") read.kind = part.nodeText;
    else if (read.name === "" && (type === "name" || type === "qualified_name")) read.name = compact(part.nodeText);
  });
  return read;
}

function addUse(state: PhpState, prefix: string, cursor: TreeCursorLike, declarationKind: string | undefined): void {
  const clause = clauseName(cursor);
  if (clause.name === "") {
    // A clause that names nothing the worker can read still imports something.
    state.unreadableImport = true;
    return;
  }
  const target = stripLeading(prefix === "" ? clause.name : `${prefix}\\${stripLeading(clause.name)}`);
  // The kind keywords are case-insensitive (manual, Language reference, Keywords).
  const kind = (clause.kind ?? declarationKind)?.toLowerCase();
  const alias = clause.alias === undefined ? undefined : boundedQualifiedName(clause.alias);
  // PHP manual, Namespaces, Using namespaces: classes, functions and constants are imported into separate namespaces.
  state.imports.push({
    form: "type",
    target: boundedQualifiedName(target),
    ...(alias === undefined ? {} : { alias }),
    ...(kind === "function" || kind === "const" ? { importKind: kind } : {}),
    ...(state.block > 0 ? { block: state.block } : {}),
    line: cursor.startPosition.row + 1,
    at: cursor.startIndex,
  });
  // Only class-like imports bind names for attribute and facade identification. A class alias is not case-sensitive (PHP manual, Namespaces, Using namespaces), so the key is folded.
  if (kind === undefined) state.uses.set(asciiLower(alias ?? lastSegment(target)), target);
}

/** Records the imports of one `use` declaration; the cursor is on the declaration. */
export function collectUse(state: PhpState, cursor: TreeCursorLike): void {
  let declarationKind: string | undefined;
  let prefix = "";
  eachChild(cursor, (part) => {
    if (part.currentFieldName === "type") declarationKind = part.nodeText;
    else if (part.nodeType === "namespace_name") prefix = stripLeading(compact(part.nodeText));
  });
  eachChild(cursor, (part) => {
    if (part.nodeType === "namespace_use_clause") {
      addUse(state, "", part, declarationKind);
    } else if (part.nodeType === "namespace_use_group") {
      eachChild(part, (clause) => {
        if (clause.nodeType === "namespace_use_clause") addUse(state, prefix, clause, declarationKind);
      });
    }
  });
}

/** The directory of the file as a workspace-relative path (`.` for the root). */
function directoryOf(state: PhpState): string {
  return path.posix.dirname(state.file.path);
}

/**
 * The value of a path expression, or `undefined` when it is not known from the source. `__DIR__`
 * and `__FILE__` stand for the position of this file.
 */
export function pathValue(state: PhpState, node: TreeNodeLike, depth: number): string | undefined {
  if (depth > MAX_EXPRESSION_DEPTH) return undefined;
  switch (node.type) {
    case "string":
    case "encapsed_string":
      return literalString(node);
    case "parenthesized_expression": {
      const inner = codeChild(node, 0);
      return inner === null ? undefined : pathValue(state, inner, depth + 1);
    }
    case "name":
      if (node.text === "__DIR__") return directoryOf(state);
      if (node.text === "__FILE__") return state.file.path;
      return undefined;
    case "function_call_expression": {
      const callee = node.childForFieldName("function");
      const args = node.childForFieldName("arguments");
      const called = callee?.text.replace(/^\\/u, "");
      if (callee === null || args === null || (called !== "dirname" && called !== "base_path") || codeChildCount(args) > 1) return undefined;
      const wrapper = codeChild(args, 0);
      const argument = wrapper === null ? undefined : codeChild(wrapper, 0);
      // `base_path()` is the project root, `base_path('x')` a path in it: a mark in front of the path tells it from a path of the workspace.
      if (called === "base_path") {
        const inner = argument === null || argument === undefined ? "" : pathValue(state, argument, depth + 1);
        return inner === undefined ? undefined : `${ROOT_MARK}${inner.replace(/^\/+/u, "")}`;
      }
      const inner = argument === null || argument === undefined ? undefined : pathValue(state, argument, depth + 1);
      return inner === undefined ? undefined : path.posix.dirname(inner);
    }
    case "binary_expression":
      return concatenation(state, node, depth);
    default:
      return undefined;
  }
}

/** A chain `a . b . c` read from its operands; the left spine is followed with a loop, never recursion. */
function concatenation(state: PhpState, node: TreeNodeLike, depth: number): string | undefined {
  const rights: TreeNodeLike[] = [];
  let current: TreeNodeLike = node;
  while (current.type === "binary_expression") {
    if (current.childForFieldName("operator")?.type !== ".") return undefined;
    const right = current.childForFieldName("right");
    const left = current.childForFieldName("left");
    if (right === null || left === null || rights.length >= MAX_CONCATENATION_PARTS) return undefined;
    rights.push(right);
    current = left;
  }
  const first = pathValue(state, current, depth + 1);
  if (first === undefined) return undefined;
  let value = first;
  for (let index = rights.length - 1; index >= 0; index -= 1) {
    const part = pathValue(state, rights[index] as TreeNodeLike, depth + 1);
    if (part === undefined) return undefined;
    value += part;
  }
  return value;
}

/** A workspace-relative POSIX path, or `undefined` for an absolute path or one that leaves the workspace. */
function workspacePath(value: string): string | undefined {
  if (value === "" || value.startsWith("/") || /^[A-Za-z]:/u.test(value) || value.includes("\\")) return undefined;
  const normalized = path.posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return undefined;
  return normalized;
}

/** Records one `require` / `include` statement; the cursor is on the include expression. */
export function collectInclude(state: PhpState, cursor: TreeCursorLike): void {
  const node = cursor.currentNode;
  const operand = codeChild(node, 0);
  const value = operand === null ? undefined : pathValue(state, operand, 0);
  const target = value === undefined || value.startsWith(ROOT_MARK) ? undefined : workspacePath(value);
  const line = node.startPosition.row + 1;
  state.imports.push(
    target === undefined
      ? { form: "file", target: "", dynamic: true, line }
      : { form: "file", target: boundedQualifiedName(target), line },
  );
}
