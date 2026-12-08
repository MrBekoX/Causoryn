/**
 * Reads the annotations of a declaration into the language-neutral `RouteAnnotation` shape that the
 * test and route logic works on. Argument values are read only for the annotations that name a route
 * path or an HTTP method; all other annotations keep just their name.
 */
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import { scanKids, scanLedger } from "../extras.js";
import { compactText, eachChild, scopedName } from "./syntax.js";
import { UNREAD_ANNOTATION, type AnnotationItem, type RouteAnnotation } from "../common/annotation-evidence.js";

/**
 * Annotations whose arguments decide a route or a test, read strictly (a list that was cut marks the file as having an unread part): Spring mappings and exchanges, `@AliasFor`, JAX-RS `@Path`, and TestNG `@Test` (its `enabled` flag).
 * The arguments of every other annotation are read too, without that mark, because the name may stand for one of these (a composed annotation of the request, an import alias).
 */
const ARGUMENT_ANNOTATIONS: ReadonlySet<string> = new Set([
  "RequestMapping",
  "GetMapping",
  "PostMapping",
  "PutMapping",
  "DeleteMapping",
  "PatchMapping",
  "HttpExchange",
  "GetExchange",
  "PostExchange",
  "PutExchange",
  "DeleteExchange",
  "PatchExchange",
  "AliasFor",
  "Path",
  "Test",
]);

/** Most annotations read from one declaration. */
const MAX_ANNOTATIONS = 64;
/** Most argument entries and array items read from one annotation. */
const MAX_ARGUMENT_ENTRIES = 64;
/** Children of an argument list that hold that many entries: the parentheses and a comma between two entries. */
const ARGUMENT_CHILDREN = MAX_ARGUMENT_ENTRIES * 2 + 2;
/** The arguments that a route reads: an argument past the entries that were read may be any of them. */
const ROUTE_ARGUMENTS: readonly string[] = ["value", "path", "url", "method", "enabled", "annotation", "attribute"];
/** Longest string literal read as a path. */
const MAX_LITERAL_SOURCE = 1_024;
/** Deepest array initializer nesting that is read; a deeper one is dynamic (annotation values nest once at most). */
const MAX_ARRAY_DEPTH = 1;

const NO_ARGUMENTS: Readonly<Record<string, readonly AnnotationItem[]>> = {};
const DYNAMIC: readonly AnnotationItem[] = [{ kind: "dynamic" }];

function stringItem(node: TreeNodeLike): AnnotationItem {
  if (node.endIndex - node.startIndex > MAX_LITERAL_SOURCE) return { kind: "dynamic" };
  const text = node.text;
  if (text.startsWith('"""') || !text.startsWith('"') || !text.endsWith('"') || text.length < 2) return { kind: "dynamic" };
  const content = text.slice(1, -1);
  // Escape sequences are not decoded: a path that needs one is reported as not a literal.
  return content.includes("\\") ? { kind: "dynamic" } : { kind: "string", value: content };
}

/** `strict`: a list that was cut also marks the file as having an unread part (for the annotations whose arguments decide a route or a test); a composed annotation of the request only makes the list unknown. */
export function itemsOf(node: TreeNodeLike, strict: boolean, depth = 0): readonly AnnotationItem[] {
  switch (node.type) {
    case "string_literal":
      return [stringItem(node)];
    case "identifier":
    case "field_access":
    case "scoped_identifier": {
      const text = compactText(node);
      return text === undefined ? DYNAMIC : [{ kind: "name", value: text }];
    }
    case "true":
    case "false":
      return [{ kind: "name", value: node.type }];
    case "class_literal": {
      const text = compactText(node);
      return text === undefined || !text.endsWith(".class") ? DYNAMIC : [{ kind: "class", value: text.slice(0, -".class".length) }];
    }
    case "element_value_array_initializer": {
      if (depth > MAX_ARRAY_DEPTH) return DYNAMIC;
      // A list that was read only in part (more items than are kept, or a scan that ended in a flood of comments) is unknown: it is not a shorter list.
      const scan = scanKids(node, MAX_ARGUMENT_ENTRIES * 2 + 1);
      if (!scan.complete || scan.kids.length > MAX_ARGUMENT_ENTRIES * 2) {
        if (strict) scanLedger.unreadScans += 1;
        return DYNAMIC;
      }
      const items: AnnotationItem[] = [];
      for (const child of scan.kids) {
        if (!child.isNamed) continue;
        items.push(...itemsOf(child, strict, depth + 1));
      }
      return items;
    }
    default:
      return DYNAMIC;
  }
}

function argumentsOf(node: TreeNodeLike, strict: boolean): Readonly<Record<string, readonly AnnotationItem[]>> {
  const list = node.childForFieldName("arguments");
  if (list === null) return NO_ARGUMENTS;
  // No prototype: an annotation argument named `__proto__` is just a key.
  const values = Object.create(null) as Record<string, readonly AnnotationItem[]>;
  const scan = scanKids(list, ARGUMENT_CHILDREN);
  for (const child of scan.kids) {
    if (!child.isNamed) continue;
    if (child.type === "element_value_pair") {
      const key = child.childForFieldName("key");
      const value = child.childForFieldName("value");
      const name = key === null ? undefined : compactText(key);
      if (name !== undefined && value !== null) values[name] = itemsOf(value, strict);
    } else if (child.type !== "line_comment" && child.type !== "block_comment") {
      values["value"] = itemsOf(child, strict);
    }
  }
  // Entries past the ones that were read may be any of the arguments of a route: the ones not found are unknown, not absent (the route is not emitted, with a warning).
  if (!scan.complete) for (const name of ROUTE_ARGUMENTS) values[name] ??= DYNAMIC;
  return values;
}

/** The annotation at `node` (`marker_annotation` or `annotation`), or `undefined` when its name is unreadable. */
export function readAnnotation(node: TreeNodeLike): RouteAnnotation | undefined {
  const name = scopedName(node.childForFieldName("name"));
  if (name === undefined) return undefined;
  const simple = name.slice(name.lastIndexOf(".") + 1);
  return {
    name,
    arguments: node.type === "annotation" ? argumentsOf(node, ARGUMENT_ANNOTATIONS.has(simple)) : NO_ARGUMENTS,
    line: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
  };
}

/**
 * The annotations of the declaration under `cursor`: those inside its `modifiers` and those that
 * stand directly among its children. The cursor is back on the declaration afterwards.
 */
export function annotationsOf(cursor: TreeCursorLike): RouteAnnotation[] {
  const found: RouteAnnotation[] = [];
  let overflow = false;
  let unnamed = false;
  const take = (child: TreeCursorLike): boolean => {
    if (child.nodeType !== "marker_annotation" && child.nodeType !== "annotation") return true;
    if (found.length >= MAX_ANNOTATIONS) {
      // An annotation past the cap is not read, so it is not absent: the file has an unknown part (see `markUnreadable`).
      overflow = true;
      scanLedger.unreadScans += 1;
      return false;
    }
    const annotation = readAnnotation(child.currentNode);
    // An annotation whose name cannot be read (too long, or not a name) is an annotation that was not read, not an absent one.
    if (annotation !== undefined) found.push(annotation);
    else unnamed = true;
    return true;
  };
  eachChild(cursor, (child) => {
    if (child.nodeType === "modifiers") {
      eachChild(child, take);
      return !overflow;
    }
    return take(child);
  });
  // The annotations past the cap are not absent: the list ends with the marker of an unread part (see `UNREAD_ANNOTATION`).
  if (overflow || unnamed) found.push({ name: UNREAD_ANNOTATION, arguments: NO_ARGUMENTS, line: 0, endLine: 0 });
  return found;
}
