/**
 * Small readers of the arguments of a Laravel route call: the argument at a position (or the one with a name), a literal path or a list of literal strings, and the class
 * that `X::class` names, resolved by the rules of PHP so that the router never sees a name as written.
 */
import { boundedQualifiedName } from "../names.js";
import { codeChild, codeChildCount } from "../extras.js";
import type { TreeNodeLike } from "../types.js";
import { resolveWritten } from "./attributes.js";
import type { PhpState } from "./state.js";
import { compact, isRelativeScopeName, literalString, writtenName } from "./syntax.js";

/** Most elements of a literal list (verbs, `only`/`except` names, resource names) that are read; a longer list is unknown. */
export const MAX_LIST = 64;

/** The lower-cased method name of a call, or `undefined` when it is not a plain name. */
export function methodName(node: TreeNodeLike): string | undefined {
  return writtenMethod(node)?.toLowerCase();
}

/** The method name of a call as written. */
export function writtenMethod(node: TreeNodeLike): string | undefined {
  const name = node.childForFieldName("name");
  return name?.type === "name" ? name.text : undefined;
}

/**
 * The values of the arguments of a call in order, or `undefined` when they cannot be read by position: a named argument (`uri: '/x'`) may stand in any position, an unpacked one
 * (`...$args`) may supply any number of them, and a list longer than the window read is cut. A route call whose arguments are not read is not emitted, never guessed.
 */
export function positionalArguments(node: TreeNodeLike): readonly TreeNodeLike[] | undefined {
  const list = node.childForFieldName("arguments");
  if (list === null) return undefined;
  const count = codeChildCount(list);
  if (count > MAX_LIST) return undefined;
  const values: TreeNodeLike[] = [];
  for (let at = 0; at < count; at += 1) {
    const item = codeChild(list, at);
    if (item === null || item.type !== "argument" || item.childForFieldName("name") !== null) return undefined;
    const value = codeChild(item, 0);
    if (value === null || value.type === "variadic_unpacking") return undefined;
    values.push(value);
  }
  return values;
}

/** The argument at `index`, or `null` when the call has fewer arguments or its arguments are not read by position. */
export function argument(node: TreeNodeLike, index: number): TreeNodeLike | null {
  return positionalArguments(node)?.[index] ?? null;
}

function trimSlashes(text: string): string {
  return text.replace(/^\/+/u, "").replace(/\/+$/u, "");
}

/** The path of the parts joined as Laravel joins a group prefix and a route uri: each part is trimmed of `/` at both ends, empty parts vanish, the result starts with `/`. */
export function joinPath(parts: readonly string[]): string {
  const segments = parts.map(trimSlashes).filter((part) => part !== "");
  return `/${segments.join("/")}`;
}

/**
 * The class that `owner::class` names, as PHP's `::class` yields it (without a leading backslash), or `undefined` for any other expression. The name is resolved by the rules of PHP
 * (an import wins over the namespace, an import alias is not case-sensitive, `namespace\X` is relative to the namespace of the file), so the same name written in the namespace
 * block of another file or of another block of the file is another class. `self::class`, `static::class` and `parent::class` stand for no class in a routes file.
 */
export function classConstant(state: PhpState, node: TreeNodeLike | null): string | undefined {
  if (node === null || node.type !== "class_constant_access_expression" || codeChildCount(node) !== 2) return undefined;
  const owner = codeChild(node, 0);
  if (owner === null || codeChild(node, 1)?.text.toLowerCase() !== "class") return undefined;
  if (owner.type !== "name" && owner.type !== "qualified_name" && owner.type !== "relative_name") return undefined;
  const written = compact(owner.text);
  if (isRelativeScopeName(written.toLowerCase())) return undefined;
  if (owner.type === "relative_name") return writtenName(owner, state.namespace).replace(/^\\/u, "");
  return boundedQualifiedName(resolveWritten(state, written).qualified);
}

/** The strings of a literal array (`['get', 'post']`) or of a single literal string, or `undefined` when a part is not a literal, a key is written, or the list is too long. */
export function stringList(node: TreeNodeLike | null): string[] | undefined {
  if (node === null) return undefined;
  const single = literalString(node);
  if (single !== undefined) return [single];
  if (node.type !== "array_creation_expression") return undefined;
  const count = codeChildCount(node);
  if (count > MAX_LIST) return undefined;
  const found: string[] = [];
  for (let at = 0; at < count; at += 1) {
    const element = codeChild(node, at);
    if (element === null || element.type !== "array_element_initializer" || codeChildCount(element) !== 1) return undefined;
    const value = literalString(codeChild(element, 0));
    if (value === undefined) return undefined;
    found.push(value);
  }
  return found;
}

/** The value of the argument written with the name `label` (`health: '/up'`), or `undefined` when the call has none. */
export function namedArgument(node: TreeNodeLike, label: string): TreeNodeLike | undefined {
  const list = node.childForFieldName("arguments");
  if (list === null) return undefined;
  const count = codeChildCount(list);
  if (count > MAX_LIST) return undefined;
  for (let at = 0; at < count; at += 1) {
    const item = codeChild(list, at);
    if (item === null || item.type !== "argument") continue;
    if (item.childForFieldName("name")?.text === label) return codeChild(item, 1) ?? undefined;
  }
  return undefined;
}
