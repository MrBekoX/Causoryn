/**
 * Annotations of a declaration: their names, and the literal arguments of the Spring mapping
 * annotations in the language-neutral `RouteAnnotation` shape. A path that is a constant, a template
 * or any other expression is read as `dynamic`, never guessed.
 */
import { UNREAD_ANNOTATION, type AnnotationItem, type RouteAnnotation } from "../common/annotation-evidence.js";
import { nthChild, scanLedger } from "../extras.js";
import { compactCode } from "../names.js";
import type { TreeNodeLike } from "../types.js";
import { MAX_CHILDREN, dottedText, endLine, kidOfType, kids, kidsScan, startLine } from "./shapes.js";

/** Most arguments and array items read from one annotation. */
const MAX_ARGUMENTS = 64;
/** Children of an argument list or a collection literal that hold that many entries: the brackets and a comma between two entries. */
const ENTRY_CHILDREN = MAX_ARGUMENTS * 2 + 2;
/** The arguments that a route reads: an argument past the entries that were read may be any of them. */
const ROUTE_ARGUMENTS: readonly string[] = ["value", "path", "url", "method"];
/** Longest name or qualified name read from an annotation argument. */
const MAX_NAME_SOURCE = 512;
/** Longest string literal read as a path. */
const MAX_LITERAL_SOURCE = 1_024;
/** Most children of a string literal that are read: the parts of a literal of at most `MAX_LITERAL_SOURCE` characters. */
const MAX_LITERAL_PARTS = 1_024;

const COLLECTION_CALLS: ReadonlySet<string> = new Set(["arrayOf", "listOf", "setOf"]);
const DYNAMIC: readonly AnnotationItem[] = [{ kind: "dynamic" }];

/** One annotation of a declaration. */
export interface AnnotationInfo {
  /** The name as written, without `@` (`Test`, `org.junit.Test`). */
  readonly name: string;
  readonly node: TreeNodeLike;
  /** The `value_arguments` node, when the annotation has arguments. */
  readonly args: TreeNodeLike | undefined;
}

/** The modifiers node of a declaration, if it has one. */
export function modifiersOf(declaration: TreeNodeLike): TreeNodeLike | undefined {
  return kidOfType(declaration, ["modifiers"], 4);
}

/** One `annotation` node: its name and arguments, `"skipped"` for a use-site targeted one, `"unread"` when its name cannot be read (it may be a mapping). */
export function readAnnotation(child: TreeNodeLike): AnnotationInfo | "skipped" | "unread" {
  if (kidOfType(child, ["use_site_target"], 4) !== undefined) return "skipped";
  const invocation = kidOfType(child, ["constructor_invocation"], 4);
  const typeNode = kidOfType(invocation ?? child, ["user_type"], 4);
  const name = typeNode === undefined ? undefined : dottedText(typeNode);
  if (name === undefined) return "unread";
  return { name, node: child, args: invocation === undefined ? undefined : kidOfType(invocation, ["value_arguments"], 4) };
}

/** Most annotation names read from the parameters of one declaration; past it the list has an unread part. */
const MAX_PARAMETER_ANNOTATIONS = 32;

/**
 * The names of the annotations in the modifier list `modifiers` of a parameter, use-site targeted ones included (`@param:PathParam`), added to `into`. A name that cannot be read, a list
 * that is longer than the reader keeps, or more names than `MAX_PARAMETER_ANNOTATIONS` leave the marker of an unread part (see `UNREAD_ANNOTATION`).
 */
export function noteParameterAnnotations(modifiers: TreeNodeLike, into: string[]): void {
  const scan = kidsScan(modifiers, MAX_CHILDREN);
  let unread = !scan.complete;
  if (unread) scanLedger.unreadScans += 1;
  for (const child of scan.kids) {
    if (child.type !== "annotation") continue;
    const invocation = kidOfType(child, ["constructor_invocation"], 4);
    const typeNode = kidOfType(invocation ?? child, ["user_type"], 4);
    const name = typeNode === undefined ? undefined : dottedText(typeNode);
    if (name === undefined || into.length >= MAX_PARAMETER_ANNOTATIONS) unread = true;
    else if (!into.includes(name)) into.push(name);
  }
  if (unread && !into.includes(UNREAD_ANNOTATION)) into.push(UNREAD_ANNOTATION);
}

/** The annotations of a declaration (use-site targeted ones such as `@field:Inject` are skipped). */
export function annotationsOf(declaration: TreeNodeLike): AnnotationInfo[] {
  const modifiers = modifiersOf(declaration);
  if (modifiers === undefined) return [];
  const found: AnnotationInfo[] = [];
  // Every child of the list is read up to the children the reader keeps; a list that is longer has annotations that are not read, so they are not absent (see `markUnreadable`).
  const scan = kidsScan(modifiers, MAX_CHILDREN);
  let unread = !scan.complete;
  if (unread) scanLedger.unreadScans += 1;
  for (const child of scan.kids) {
    if (child.type !== "annotation") continue;
    const read = readAnnotation(child);
    if (read === "skipped") continue;
    if (read === "unread") unread = true;
    else found.push(read);
  }
  // Annotations that were not read are unknown, never absent: the list ends with the marker of an unread part (see `UNREAD_ANNOTATION`).
  if (unread) found.push({ name: UNREAD_ANNOTATION, node: modifiers, args: undefined });
  return found;
}

/** The escapes of a Kotlin string literal that stand for one character (specification, Lexical grammar, String literals: `\t \b \n \r \' \" \\ \$`). */
const KOTLIN_ESCAPES: Readonly<Record<string, string>> = { t: "\t", b: "\b", n: "\n", r: "\r", "'": "'", '"': '"', "\\": "\\", $: "$" };

/**
 * The value of the body of a string literal as the language reads it, or `undefined` when a part of it is not a character that the reader knows: an escape that is not in the
 * grammar (`\x66` is an error in Kotlin, never `f`), a `\uXXXX` that is no scalar value or is NUL, a `$` that may start a template. `\uXXXX` is decoded here from the written text,
 * because the parser does not make an escape of it (tree-sitter-kotlin 1.1.0 leaves `\u` and the digits as text).
 */
function decodeBody(body: string): string | undefined {
  let value = "";
  for (let at = 0; at < body.length; at += 1) {
    const char = body.charAt(at);
    if (char === "$") return undefined;
    if (char !== "\\") {
      value += char;
      continue;
    }
    const next = body.charAt(at + 1);
    if (next === "u") {
      const digits = body.slice(at + 2, at + 6);
      if (!/^[0-9A-Fa-f]{4}$/u.test(digits)) return undefined;
      const unit = Number.parseInt(digits, 16);
      if (unit === 0) return undefined;
      value += String.fromCharCode(unit);
      at += 5;
      continue;
    }
    const decoded = KOTLIN_ESCAPES[next];
    if (decoded === undefined) return undefined;
    value += decoded;
    at += 1;
  }
  // A lone surrogate is no text (a pair written as two `\u` escapes is one character), and a control character is no character of a name or a path (the graph drops it, which would
  // make two different literals one name): the value is unknown.
  return /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|[\u0000-\u001f\u007f]/u.test(value) ? undefined : value;
}

/**
 * The text of a string literal, decoded by the escapes of the language; `undefined` when it has a template, or a part that it does not know (see `decodeBody`), or when the reader
 * did not read all of its parts (a literal that has more children than are kept is unknown, never a prefix of itself).
 */
export function literalText(node: TreeNodeLike): string | undefined {
  if (node.type !== "string_literal" || node.endIndex - node.startIndex > MAX_LITERAL_SOURCE) return undefined;
  const scan = kidsScan(node, MAX_LITERAL_PARTS);
  if (!scan.complete) return undefined;
  for (const child of scan.kids) {
    if (child.isNamed && child.type !== "string_content" && child.type !== "escape_sequence") return undefined;
  }
  const text = node.text;
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? decodeBody(text.slice(1, -1)) : undefined;
}

/** The value of a raw string literal (`"""..."""`): no escape means anything in it, and a `$` may start a template, so the value is unknown then. */
function rawLiteralText(node: TreeNodeLike): string | undefined {
  if (node.endIndex - node.startIndex > MAX_LITERAL_SOURCE) return undefined;
  const scan = kidsScan(node, MAX_LITERAL_PARTS);
  if (!scan.complete || scan.kids.some((child) => child.isNamed && child.type !== "string_content")) return undefined;
  const text = node.text;
  const body = text.length >= 6 && text.startsWith('"""') && text.endsWith('"""') ? text.slice(3, -3) : undefined;
  return body === undefined || body.includes("$") || body.includes('"""') || /[\ud800-\udfff\u0000-\u001f\u007f]/u.test(body) ? undefined : body;
}

export function itemsOf(node: TreeNodeLike, depth = 0): readonly AnnotationItem[] {
  switch (node.type) {
    case "multiline_string_literal": {
      const text = rawLiteralText(node);
      return text === undefined ? DYNAMIC : [{ kind: "string", value: text }];
    }
    case "string_literal": {
      const text = literalText(node);
      return text === undefined ? DYNAMIC : [{ kind: "string", value: text }];
    }
    case "identifier":
    case "navigation_expression": {
      if (node.endIndex - node.startIndex > MAX_NAME_SOURCE) return DYNAMIC;
      const text = node.type === "identifier" ? node.text : compactCode(node.text, "kotlin");
      return text.length > 128 ? DYNAMIC : [{ kind: "name", value: text }];
    }
    case "collection_literal": {
      if (depth > 1) return DYNAMIC;
      // More items than are read: the list is not a shorter list but unknown.
      const scan = kidsScan(node, ENTRY_CHILDREN);
      // The parser reads the empty list `[]` as a list with one missing identifier (a zero-width node): that is no item.
      return scan.complete ? scan.kids.flatMap((child) => (child.isNamed && !(child.type === "identifier" && child.startIndex === child.endIndex) ? itemsOf(child, depth + 1) : [])) : DYNAMIC;
    }
    case "call_expression": {
      const callee = nthChild(node, 0);
      const args = kidOfType(node, ["value_arguments"], 4);
      if (depth > 1 || callee === null || callee.type !== "identifier" || !COLLECTION_CALLS.has(callee.text) || args === undefined) return DYNAMIC;
      const scan = kidsScan(args, ENTRY_CHILDREN);
      if (!scan.complete) return DYNAMIC;
      return scan.kids.flatMap((argument) => {
        const value = kids(argument, 4).filter((child) => child.isNamed).pop();
        return value === undefined ? [] : itemsOf(value, depth + 1);
      });
    }
    default:
      return DYNAMIC;
  }
}

/** The arguments of a mapping annotation by name; the single unnamed argument is stored as `value`. */
export function argumentsOf(args: TreeNodeLike | undefined): Record<string, readonly AnnotationItem[]> {
  const result: Record<string, readonly AnnotationItem[]> = {};
  if (args === undefined) return result;
  const scan = kidsScan(args, ENTRY_CHILDREN);
  for (const argument of scan.kids) {
    if (argument.type !== "value_argument") continue;
    const named = kids(argument, 6).filter((child) => child.isNamed);
    const [first, second] = named;
    if (first === undefined) continue;
    if (second !== undefined && first.type === "identifier") {
      result[first.text] = itemsOf(second);
    } else {
      // The positional arguments of an annotation are the values of its vararg `value`: every one of them counts, none is dropped.
      result["value"] = [...(result["value"] ?? []), ...itemsOf(first)];
    }
  }
  // Arguments past the ones that were read may be any of the arguments of a route: the ones not found are unknown, not absent (the route is not emitted, with a warning).
  if (!scan.complete) for (const name of ROUTE_ARGUMENTS) result[name] ??= DYNAMIC;
  return result;
}

/** The annotations as route annotation data (arguments are read for the mapping annotations only). */
export function routeAnnotations(infos: readonly AnnotationInfo[]): RouteAnnotation[] {
  return infos.map((info) => {
    return {
      name: info.name,
      // The name may be an import alias of a mapping (`import ...GetMapping as Get`), so the arguments of every annotation are read.
      arguments: argumentsOf(info.args),
      line: startLine(info.node),
      endLine: endLine(info.node),
    };
  });
}
