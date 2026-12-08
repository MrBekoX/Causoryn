/**
 * The elements of an `annotation class`: the constructor parameters, each with its default value and its `@AliasFor`. A Kotlin annotation class cannot carry `@AliasFor` on the parameter
 * itself (the annotation targets methods), so it is written with a use-site target (`@get:AliasFor(...)`, `@property:AliasFor(...)`); one without a target is read too. A composed Spring
 * annotation written in Kotlin is read from these.
 */
import type { AnnotationElement, AnnotationItem, TreeNodeLike } from "../types.js";
import { aliasOf } from "../common/annotation-evidence.js";
import { argumentsOf, itemsOf } from "./annotations.js";
import { MAX_CHILDREN, dottedText, kidOfType, kids, kidsScan, nameOf } from "./shapes.js";

/** Most elements of one annotation class that are kept. */
const MAX_ELEMENTS = 128;

/** The `@AliasFor` on a parameter, from its modifier list; `undefined` when it has none. */
function aliasOfModifiers(modifiers: TreeNodeLike | undefined): AnnotationElement["alias"] | undefined {
  if (modifiers === undefined) return undefined;
  for (const child of kidsScan(modifiers, MAX_CHILDREN).kids) {
    if (child.type !== "annotation") continue;
    const invocation = kidOfType(child, ["constructor_invocation"], 4);
    const typeNode = kidOfType(invocation ?? child, ["user_type"], 4);
    const name = typeNode === undefined ? undefined : dottedText(typeNode);
    if (name === undefined || name.slice(name.lastIndexOf(".") + 1) !== "AliasFor") continue;
    const args = argumentsOf(invocation === undefined ? undefined : kidOfType(invocation, ["value_arguments"], 4));
    // `RequestMapping::class` is read as a name; the class literal of Kotlin is a class reference.
    const classes = Object.fromEntries(Object.entries(args).map(([key, items]): [string, readonly AnnotationItem[]] => [key, items.map((item) => (item.kind === "name" && item.value.endsWith("::class") ? { kind: "class" as const, value: item.value.slice(0, -"::class".length) } : item))]));
    return aliasOf(classes);
  }
  return undefined;
}

/** The default value of a `class_parameter`: the expression after its `=`; `undefined` when it has none. */
function defaultOf(parameter: TreeNodeLike): readonly AnnotationItem[] | undefined {
  const parts = kids(parameter, 32);
  const at = parts.findIndex((part) => !part.isNamed && part.type === "=");
  const value = at < 0 ? undefined : parts.slice(at + 1).find((part) => part.isNamed);
  return value === undefined ? undefined : itemsOf(value);
}

/** The elements of the annotation class whose `class_parameters` node is `list`, and whether there are more than are kept. */
export function annotationElementsOf(list: TreeNodeLike | undefined): { readonly elements: AnnotationElement[]; readonly cut: boolean } {
  const elements: AnnotationElement[] = [];
  if (list === undefined) return { elements, cut: false };
  const scan = kidsScan(list, MAX_ELEMENTS * 2 + 4);
  let cut = !scan.complete;
  for (const part of scan.kids) {
    if (part.type !== "class_parameter") continue;
    const name = nameOf(kidOfType(part, ["identifier"], 8));
    if (name === undefined || elements.length >= MAX_ELEMENTS) {
      cut = true;
      continue;
    }
    const alias = aliasOfModifiers(kidOfType(part, ["modifiers"], 8));
    const given = defaultOf(part);
    elements.push({ name, ...(given === undefined ? {} : { default: given }), ...(alias === undefined ? {} : { alias }) });
  }
  return { elements, cut };
}
