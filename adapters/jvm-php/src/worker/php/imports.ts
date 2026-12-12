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
/** Constants of one `const A = 1, B = 2;` statement that are read. */
const MAX_CONSTANTS_PER_STATEMENT = 64;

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
      // WordPress `plugin_dir_path( __FILE__ )` is `trailingslashit( dirname( $file ) )`; only the include map reads it.
      if (state.wordpressPaths && called === "plugin_dir_path" && args !== null && codeChildCount(args) === 1) {
        const wrapper = codeChild(args, 0);
        const given = wrapper === null ? null : codeChild(wrapper, 0);
        return given?.type === "name" && given.text === "__FILE__" ? `${directoryOf(state)}/`.replace(/^\.\//u, "") : undefined;
      }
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

/** The workspace path that a path value names for the include map (the value of a constant joined with the literal end of the expression), or `undefined` for a path outside the workspace. */
export function includePathOf(value: string): string | undefined {
  const target = workspacePath(value);
  return target === undefined ? undefined : boundedQualifiedName(target);
}

/** Reads an include expression operand once, returning both workspace path and whether it starts with a bare relative literal. */
function readIncludeTarget(state: PhpState, node: TreeNodeLike, wordpress = false): { readonly target: string | undefined; readonly bareRelative: boolean } {
  const operand = codeChild(node, 0);
  state.wordpressPaths = wordpress;
  const value = operand === null ? undefined : pathValue(state, operand, 0);
  state.wordpressPaths = false;
  const raw = value === undefined || value.startsWith(ROOT_MARK) ? undefined : workspacePath(value);
  const target = raw === undefined ? undefined : boundedQualifiedName(raw);
  return { target, bareRelative: target !== undefined && operand !== null && startsWithLiteral(operand) };
}

/** The workspace path of the file an include expression names, or `undefined` when the path is not known from the source (the one reading that gives the IMPORTS edge and the include map). */
export function includeTarget(state: PhpState, node: TreeNodeLike, wordpress = false): string | undefined {
  return readIncludeTarget(state, node, wordpress).target;
}

/** The operands of a chain `a . b . c`, from left to right; `undefined` when the expression is another operation or the chain is too long. A node that is not a concatenation is a chain of one. */
function concatenationParts(node: TreeNodeLike): TreeNodeLike[] | undefined {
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
  return [current, ...rights.reverse()];
}

/** The text at the end of an interpolated string that no variable follows (`"{$dir}/x.php"` gives `/x.php`); the escapes are not read. */
function trailingContent(node: TreeNodeLike): string {
  let tail = "";
  for (let index = node.namedChildCount - 1; index >= 0; index -= 1) {
    const part = node.namedChild(index);
    if (part === null || part.type !== "string_content") break;
    tail = part.text + tail;
  }
  return tail;
}

/**
 * What the include map reads from an include expression (`include-map.ts`):
 * - `target`: the workspace path of the file, when the path starts at a place that PHP knows (`__DIR__`, `__FILE__`, `dirname( __FILE__ )`, `plugin_dir_path( __FILE__ )`), as the IMPORTS edge reads it.
 *   A path that starts with a literal (`'lib/x.php'`, `'./lib/x.php'`, `'../lib/x.php'`) has none: PHP reads a relative path through `include_path` (the working directory by default) and then the
 *   directory of the calling script, and `./` and `../` are relative to the working directory (PHP manual, `include`), so the root of the workspace is only one of the places it may name;
 * - `constant`: the expression is `NAME . 'literal'` for a constant `NAME`: the map resolves the constant after every file is read, from the files that define it;
 * - `tail`: the literal text at the end of an expression whose beginning is not read (`'lib/x.php'`, `$dir . '/x.php'`, `"{$dir}/x.php"`): a file name is known, the directory is not;
 * - `uses`: the constants the expression names anywhere (`$base . ACME_DIR . 'x.php'`, `trailingslashit( ACME_DIR ) . 'x.php'`, `ACME_DIR . 'x.php'`).
 */
export interface IncludeShape {
  readonly target: string | undefined;
  readonly constant?: { readonly name: string; readonly tail: string };
  readonly tail?: string;
  readonly uses?: readonly string[];
}

/** Names that are no constant of the project: the magic constants and the separator of the platform. */
const NOT_PROJECT_CONSTANTS: ReadonlySet<string> = new Set(["__DIR__", "__FILE__", "__LINE__", "__NAMESPACE__", "__CLASS__", "__FUNCTION__", "__METHOD__", "__TRAIT__", "DIRECTORY_SEPARATOR", "PATH_SEPARATOR", "PHP_EOL"]);
/** Constants one include expression names that are kept, and nodes of one expression that are looked at. */
const MAX_USED_CONSTANTS = 8;
const MAX_EXPRESSION_NODES = 128;

/** The names of the constants that an expression uses, in the order they are written, without the callee of a call and the members of a class. */
function constantNames(root: TreeNodeLike): string[] {
  const found: string[] = [];
  const stack: TreeNodeLike[] = [root];
  let looked = 0;
  while (stack.length > 0 && looked < MAX_EXPRESSION_NODES) {
    const node = stack.pop() as TreeNodeLike;
    looked += 1;
    if (node.type === "name" || node.type === "qualified_name") {
      const written = node.text.replace(/^\\/u, "");
      if (!written.includes("\\") && !NOT_PROJECT_CONSTANTS.has(written) && !found.includes(written)) found.push(written);
      if (found.length >= MAX_USED_CONSTANTS) break;
      continue;
    }
    if (node.type === "string" || node.type === "encapsed_string" || node.type === "variable_name" || node.type === "member_access_expression" || node.type === "class_constant_access_expression") continue;
    const callee = node.type === "function_call_expression" ? node.childForFieldName("function") : null;
    for (let at = node.namedChildCount - 1; at >= 0; at -= 1) {
      const child = node.namedChild(at);
      if (child !== null && child.type !== "comment" && (callee === null || child.startIndex !== callee.startIndex)) stack.push(child);
    }
  }
  return found;
}

/** True when the expression starts with a string literal (the left end of a chain of `.`, through parentheses): the path is then relative to something PHP decides at run time. */
function startsWithLiteral(node: TreeNodeLike): boolean {
  let current: TreeNodeLike | null = node;
  for (let steps = 0; current !== null && steps < MAX_CONCATENATION_PARTS + MAX_EXPRESSION_DEPTH; steps += 1) {
    if (current.type === "string" || current.type === "encapsed_string") return true;
    if (current.type === "parenthesized_expression") current = codeChild(current, 0);
    else if (current.type === "binary_expression" && current.childForFieldName("operator")?.type === ".") current = current.childForFieldName("left");
    else return false;
  }
  return false;
}

/** Reads an include expression for the map of which file loads which. */
export function includeShape(state: PhpState, node: TreeNodeLike): IncludeShape {
  const operand = codeChild(node, 0);
  if (operand === null) return { target: undefined };
  const names = constantNames(operand);
  const uses = names.length === 0 ? {} : { uses: names };
  const target = startsWithLiteral(operand) ? undefined : includeTarget(state, node, true);
  if (target !== undefined) return { target, ...uses };
  const parts = concatenationParts(operand);
  if (parts === undefined) return { target, ...uses };
  let tail = "";
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index] as TreeNodeLike;
    const literal = literalString(part);
    if (literal !== undefined) {
      tail = literal + tail;
      continue;
    }
    if (part.type === "encapsed_string") tail = trailingContent(part) + tail;
    break;
  }
  const first = parts[0] as TreeNodeLike;
  if (parts.length > 1 && first.type === "name" && first.text !== "__DIR__" && first.text !== "__FILE__" && parts.slice(1).every((part) => literalString(part) !== undefined)) {
    return { target, constant: { name: first.text, tail }, ...(tail === "" ? {} : { tail }), ...uses };
  }
  return { target, ...(tail === "" ? {} : { tail }), ...uses };
}

/** A constant that a statement defines: its name, and its value when it is a path the map reads, or the constant and the literal that it is made of (`undefined` for any other value). */
export interface DefinedConstant {
  readonly name: string;
  readonly value: string | undefined;
  readonly via?: { readonly name: string; readonly tail: string };
}

/** The value of a constant that holds a path, as the include map reads it (`__DIR__ . '/'`, `dirname( __FILE__ ) . '/'`, `plugin_dir_path( __FILE__ )`). */
function constantValue(state: PhpState, node: TreeNodeLike | null | undefined): string | undefined {
  if (node === null || node === undefined) return undefined;
  state.wordpressPaths = true;
  const value = pathValue(state, node, 0);
  state.wordpressPaths = false;
  return value === undefined || value.startsWith(ROOT_MARK) ? undefined : value;
}

/** The value of a constant as the map keeps it: a path, or another constant followed by literals (`ACME_PATH . 'includes/'`), which the map resolves with the constants of the request. */
function constantDefinition(state: PhpState, name: string, node: TreeNodeLike | null | undefined): DefinedConstant {
  const value = constantValue(state, node);
  if (value !== undefined || node === null || node === undefined) return { name, value };
  const parts = concatenationParts(node);
  const first = parts?.[0];
  if (parts === undefined || first === undefined || parts.length < 2 || first.type !== "name" || NOT_PROJECT_CONSTANTS.has(first.text)) return { name, value };
  let tail = "";
  for (const part of parts.slice(1)) {
    const literal = literalString(part);
    if (literal === undefined) return { name, value };
    tail += literal;
  }
  return { name, value, via: { name: first.text, tail } };
}

/**
 * The constants that a `define( 'NAME', value )` call or a `const NAME = value;` statement at the top of a file defines. A `define` whose name is not a literal defines nothing that is
 * known. A `const` in a namespace defines a namespaced constant: it is listed with no value, so it keeps a global constant of the same name from being resolved.
 */
export function definedConstants(state: PhpState, node: TreeNodeLike): DefinedConstant[] {
  if (node.type === "function_call_expression") {
    const callee = node.childForFieldName("function");
    const args = node.childForFieldName("arguments");
    if (callee === null || args === null || callee.text.replace(/^\\/u, "").toLowerCase() !== "define" || codeChildCount(args) < 2) return [];
    const nameWrapper = codeChild(args, 0);
    const name = literalString(nameWrapper === null ? undefined : codeChild(nameWrapper, 0));
    if (name === undefined || name === "") return [];
    const valueWrapper = codeChild(args, 1);
    return [constantDefinition(state, name, valueWrapper === null ? undefined : codeChild(valueWrapper, 0))];
  }
  const found: DefinedConstant[] = [];
  const count = Math.min(codeChildCount(node), MAX_CONSTANTS_PER_STATEMENT);
  for (let index = 0; index < count; index += 1) {
    const element = codeChild(node, index);
    const name = element === null ? null : codeChild(element, 0);
    if (element === null || name === null || name.type !== "name") continue;
    found.push(state.block > 0 ? { name: name.text, value: undefined } : constantDefinition(state, name.text, codeChild(element, 1)));
  }
  return found;
}

/** Records one `require` / `include` statement; the cursor is on the include expression. */
export function collectInclude(state: PhpState, cursor: TreeCursorLike): void {
  const node = cursor.currentNode;
  // PHP manual (`include`): a bare relative string literal searches include_path, calling script dir, and CWD — never proven to resolve from workspace root.
  const { target, bareRelative } = readIncludeTarget(state, node);
  const line = node.startPosition.row + 1;
  state.imports.push(
    target === undefined
      ? { form: "file", target: "", dynamic: true, line }
      : { form: "file", target, ...(bareRelative ? { bareRelative: true as const } : {}), line },
  );
}
