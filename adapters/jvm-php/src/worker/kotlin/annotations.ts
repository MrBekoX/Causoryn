/**
 * Annotations of a declaration: their names, and the literal arguments of the Spring mapping
 * annotations in the language-neutral `RouteAnnotation` shape. A path that is a constant, a template
 * or any other expression is read as `dynamic`, never guessed.
 */
import type { AnnotationItem, RouteAnnotation } from "../java/spring-routes.js";
import { nthChild, scanLedger } from "../extras.js";
import { compactCode } from "../names.js";
import type { TreeNodeLike } from "../types.js";
import { MAX_CHILDREN, dottedText, endLine, kidOfType, kids, kidsScan, startLine } from "./shapes.js";

/** Most arguments and array items read from one annotation. */
const MAX_ARGUMENTS = 64;
/** Children of an argument list or a collection literal that hold that many entries: the brackets and a comma between two entries. */
const ENTRY_CHILDREN = MAX_ARGUMENTS * 2 + 2;
/** The arguments that a route reads: an argument past the entries that were read may be any of them. */
const ROUTE_ARGUMENTS: readonly string[] = ["value", "path", "method"];
/** Longest name or qualified name read from an annotation argument. */
const MAX_NAME_SOURCE = 512;
/** Longest string literal read as a path. */
const MAX_LITERAL_SOURCE = 1_024;

/** Annotations whose arguments are read: the Spring mappings. */
const MAPPING_ANNOTATIONS: ReadonlySet<string> = new Set([
  "RequestMapping",
  "GetMapping",
  "PostMapping",
  "PutMapping",
  "DeleteMapping",
  "PatchMapping",
]);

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

/** The annotations of a declaration (use-site targeted ones such as `@field:Inject` are skipped). */
export function annotationsOf(declaration: TreeNodeLike): AnnotationInfo[] {
  const modifiers = modifiersOf(declaration);
  if (modifiers === undefined) return [];
  const found: AnnotationInfo[] = [];
  // Every child of the list is read up to the children the reader keeps; a list that is longer has annotations that are not read, so they are not absent (see `markUnreadable`).
  const scan = kidsScan(modifiers, MAX_CHILDREN);
  if (!scan.complete) scanLedger.unreadScans += 1;
  for (const child of scan.kids) {
    if (child.type !== "annotation") continue;
    if (kidOfType(child, ["use_site_target"], 4) !== undefined) continue;
    const invocation = kidOfType(child, ["constructor_invocation"], 4);
    const typeNode = kidOfType(invocation ?? child, ["user_type"], 4);
    const name = typeNode === undefined ? undefined : dottedText(typeNode);
    if (name === undefined) continue;
    found.push({ name, node: child, args: invocation === undefined ? undefined : kidOfType(invocation, ["value_arguments"], 4) });
  }
  return found;
}

/** The text of a string literal without templates or escapes; `undefined` when it has either. */
export function literalText(node: TreeNodeLike): string | undefined {
  if (node.type !== "string_literal" || node.endIndex - node.startIndex > MAX_LITERAL_SOURCE) return undefined;
  let text = "";
  for (const child of kids(node, 16)) {
    if (child.type === "string_content") text += child.text;
    else if (child.isNamed) return undefined;
  }
  return text.includes("$") ? undefined : text;
}

function itemsOf(node: TreeNodeLike, depth = 0): readonly AnnotationItem[] {
  switch (node.type) {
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
      return scan.complete ? scan.kids.flatMap((child) => (child.isNamed ? itemsOf(child, depth + 1) : [])) : DYNAMIC;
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
function argumentsOf(args: TreeNodeLike | undefined): Record<string, readonly AnnotationItem[]> {
  const result: Record<string, readonly AnnotationItem[]> = {};
  if (args === undefined) return result;
  let position = 0;
  const scan = kidsScan(args, ENTRY_CHILDREN);
  for (const argument of scan.kids) {
    if (argument.type !== "value_argument") continue;
    const named = kids(argument, 6).filter((child) => child.isNamed);
    const [first, second] = named;
    if (first === undefined) continue;
    if (second !== undefined && first.type === "identifier") {
      result[first.text] = itemsOf(second);
    } else if (position === 0) {
      result["value"] = itemsOf(first);
    }
    position += 1;
  }
  // Arguments past the ones that were read may be any of the arguments of a route: the ones not found are unknown, not absent (the route is not emitted, with a warning).
  if (!scan.complete) for (const name of ROUTE_ARGUMENTS) result[name] ??= DYNAMIC;
  return result;
}

/** The annotations as route annotation data (arguments are read for the mapping annotations only). */
export function routeAnnotations(infos: readonly AnnotationInfo[]): RouteAnnotation[] {
  return infos.map((info) => {
    const simple = info.name.slice(info.name.lastIndexOf(".") + 1);
    return {
      name: info.name,
      arguments: MAPPING_ANNOTATIONS.has(simple) ? argumentsOf(info.args) : {},
      line: startLine(info.node),
      endLine: endLine(info.node),
    };
  });
}
