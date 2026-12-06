/**
 * Reads the annotations of a declaration into the language-neutral `RouteAnnotation` shape that the
 * test and route logic works on. Argument values are read only for the annotations that name a route
 * path or an HTTP method; all other annotations keep just their name.
 */
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import { compactText, eachChild, scopedName } from "./syntax.js";
import type { AnnotationItem, RouteAnnotation } from "./spring-routes.js";

/** Annotations whose arguments are read: Spring mappings and JAX-RS `@Path`. */
const ARGUMENT_ANNOTATIONS: ReadonlySet<string> = new Set([
  "RequestMapping",
  "GetMapping",
  "PostMapping",
  "PutMapping",
  "DeleteMapping",
  "PatchMapping",
  "Path",
]);

/** Most annotations read from one declaration. */
const MAX_ANNOTATIONS = 64;
/** Most argument entries and array items read from one annotation. */
const MAX_ARGUMENT_ENTRIES = 64;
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

function itemsOf(node: TreeNodeLike, depth = 0): readonly AnnotationItem[] {
  switch (node.type) {
    case "string_literal":
      return [stringItem(node)];
    case "identifier":
    case "field_access":
    case "scoped_identifier": {
      const text = compactText(node);
      return text === undefined ? DYNAMIC : [{ kind: "name", value: text }];
    }
    case "element_value_array_initializer": {
      if (depth > MAX_ARRAY_DEPTH || node.childCount > MAX_ARGUMENT_ENTRIES * 2) return DYNAMIC;
      const items: AnnotationItem[] = [];
      for (let index = 0; index < node.childCount; index += 1) {
        const child = node.child(index);
        if (child === null || !child.isNamed || child.type === "line_comment" || child.type === "block_comment") continue;
        items.push(...itemsOf(child, depth + 1));
      }
      return items;
    }
    default:
      return DYNAMIC;
  }
}

function argumentsOf(node: TreeNodeLike): Readonly<Record<string, readonly AnnotationItem[]>> {
  const list = node.childForFieldName("arguments");
  if (list === null) return NO_ARGUMENTS;
  // No prototype: an annotation argument named `__proto__` is just a key.
  const values = Object.create(null) as Record<string, readonly AnnotationItem[]>;
  const limit = Math.min(list.childCount, MAX_ARGUMENT_ENTRIES);
  for (let index = 0; index < limit; index += 1) {
    const child = list.child(index);
    if (child === null || !child.isNamed) continue;
    if (child.type === "element_value_pair") {
      const key = child.childForFieldName("key");
      const value = child.childForFieldName("value");
      const name = key === null ? undefined : compactText(key);
      if (name !== undefined && value !== null) values[name] = itemsOf(value);
    } else if (child.type !== "line_comment" && child.type !== "block_comment") {
      values["value"] = itemsOf(child);
    }
  }
  return values;
}

/** The annotation at `node` (`marker_annotation` or `annotation`), or `undefined` when its name is unreadable. */
export function readAnnotation(node: TreeNodeLike): RouteAnnotation | undefined {
  const name = scopedName(node.childForFieldName("name"));
  if (name === undefined) return undefined;
  const simple = name.slice(name.lastIndexOf(".") + 1);
  return {
    name,
    arguments: node.type === "annotation" && ARGUMENT_ANNOTATIONS.has(simple) ? argumentsOf(node) : NO_ARGUMENTS,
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
  const take = (child: TreeCursorLike): boolean => {
    if (found.length >= MAX_ANNOTATIONS) return false;
    if (child.nodeType === "marker_annotation" || child.nodeType === "annotation") {
      const annotation = readAnnotation(child.currentNode);
      if (annotation !== undefined) found.push(annotation);
    }
    return true;
  };
  eachChild(cursor, (child) => {
    if (child.nodeType === "modifiers") {
      eachChild(child, take);
      return found.length < MAX_ANNOTATIONS;
    }
    return take(child);
  });
  return found;
}
