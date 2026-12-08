/**
 * An annotation class declared with annotations in front of it and no other modifier (`@Target(AnnotationTarget.FUNCTION) @Test annotation class MyTest`). tree-sitter-kotlin reads the
 * soft modifier `annotation` there as an identifier, so the whole declaration is an annotated infix expression (`annotation class MyTest`) and no class. The simple form, three words and no
 * body or parameters, is read back as the class it is, so the annotations it carries (a composed test or mapping annotation) are followed. A longer form (with parameters, a body or a type
 * parameter list) is damaged by the parser and says so.
 */
import type { TreeNodeLike } from "../types.js";
import { readAnnotation, routeAnnotations, type AnnotationInfo } from "./annotations.js";
import type { KotlinState } from "./state.js";
import { kids, nameOf, spanOf } from "./shapes.js";

/** Most annotations in front of the declaration that are read. */
const MAX_ANNOTATIONS = 32;

/** Declares the annotation class that `node` (an annotated expression at the top level) is read from, when it has the simple shape; returns true when it did. */
export function declareMisreadAnnotationClass(state: KotlinState, node: TreeNodeLike): boolean {
  const infos: AnnotationInfo[] = [];
  let current: TreeNodeLike = node;
  for (let hops = 0; current.type === "annotated_expression" && hops < MAX_ANNOTATIONS; hops += 1) {
    const parts = kids(current, 4).filter((part) => part.isNamed);
    const annotation = parts[0];
    const next = parts[1];
    if (annotation?.type !== "annotation" || next === undefined) return false;
    const read = readAnnotation(annotation);
    if (read === "unread") return false;
    if (read !== "skipped") infos.push(read);
    current = next;
  }
  if (current.type !== "infix_expression") return false;
  const words = kids(current, 6).filter((part) => part.isNamed);
  const [modifier, keyword, name] = words;
  if (words.length !== 3 || modifier?.type !== "identifier" || modifier.text !== "annotation" || keyword?.type !== "identifier" || keyword.text !== "class" || name?.type !== "identifier") return false;
  const simple = nameOf(name);
  if (simple === undefined) return false;
  const annotations = routeAnnotations(infos);
  state.symbols.push({
    decl: {
      kind: "Class",
      qualifiedName: state.namespace === "" ? simple : `${state.namespace}.${simple}`,
      name: simple,
      span: spanOf(node),
      annotationType: true,
      ...(annotations.length === 0 ? {} : { annotations }),
      libraryBases: ["Annotation"],
    },
    body: undefined,
  });
  state.topLevelNames.add(simple);
  return true;
}
