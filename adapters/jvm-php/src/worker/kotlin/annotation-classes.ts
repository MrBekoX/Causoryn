/**
 * An annotation class declared with annotations in front of it and no other modifier (`@Target(AnnotationTarget.FUNCTION) @Test annotation class MyTest`). tree-sitter-kotlin reads the
 * soft modifier `annotation` there as an identifier, so the whole declaration is an annotated infix expression (`annotation class MyTest`) and no class. The simple form, three words and no
 * body or parameters, is read back as the class it is, so the annotations it carries (a composed test or mapping annotation) are followed. When the declaration that follows it is a one-line
 * class (`class Clock { fun now() = 1L }`), or a function after stacked annotations, the parser reads that too into the same expression, with no error node: the declarations are hidden, so the
 * file is damaged and says so (`readMisreadAnnotation`).
 */
import { unnamedDamage } from "../common/damaged-headers.js";
import { codeChild, codeChildCount } from "../extras.js";
import type { TreeNodeLike } from "../types.js";
import { readAnnotation, routeAnnotations, type AnnotationInfo } from "./annotations.js";
import type { KotlinState } from "./state.js";
import { MAX_CHILDREN, kids, nameOf, spanOf } from "./shapes.js";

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

/** Most nodes of an annotated expression that are looked at for a declaration keyword. */
const MAX_KEYWORD_SCAN = 256;

/** The words that start a declaration and are never a name: when the parser reads one as an identifier, a declaration was read as an expression. */
const DECLARATION_KEYWORDS: ReadonlySet<string> = new Set(["class", "interface", "object"]);

/**
 * True when a declaration keyword is an operand or a function name of an infix expression in the annotated expression (`@Target(X) annotation class A` and `class B { fun f() = 1 }` read as infix
 * calls ending in a lambda). The `class` of a class literal (`@OptIn(X::class)`) is not one: it is not a child of an infix expression.
 */
function hidesDeclaration(node: TreeNodeLike): boolean {
  const stack: TreeNodeLike[] = [node];
  for (let seen = 0; stack.length > 0; seen += 1) {
    const current = stack.pop() as TreeNodeLike;
    if (seen >= MAX_KEYWORD_SCAN) return true;
    const children = kids(current, MAX_CHILDREN);
    if (current.type === "infix_expression" && children.some((child) => child.type === "identifier" && DECLARATION_KEYWORDS.has(child.text))) return true;
    for (const child of children) stack.push(child);
  }
  return false;
}

/** Most nested annotated expressions that are followed down to the expression at their end. */
const MAX_NESTED_ANNOTATIONS = 64;

/**
 * True when the annotations in `node` end in nothing but the argument list of the last one (`@A @B("x")`): the grammar reads that argument list as the expression the annotations are on, and the
 * declaration after it is read as a declaration of its own, with the annotations in front of it. Anything else at the end (a name, an infix expression, a call) is a declaration swallowed by the
 * annotations.
 */
function endsInArguments(node: TreeNodeLike): boolean {
  let current: TreeNodeLike | null = node;
  for (let hops = 0; current !== null && current.type === "annotated_expression" && hops < MAX_NESTED_ANNOTATIONS; hops += 1) current = codeChild(current, codeChildCount(current) - 1);
  return current !== null && current.type === "parenthesized_expression";
}

/**
 * Reads the annotated expression at the top level of a file: an annotation class when it has the simple shape; otherwise damage. A top-level expression is not valid Kotlin outside a
 * script, so an annotated expression there is annotations that swallowed the declaration after them (`@A @B internal fun f()`): the declaration and the calls in it are missing, and a call
 * that resolves past it may resolve to the wrong function. The exceptions are annotations that end in an argument list (the declaration after them is read as a declaration), the annotations in
 * front of a `context(...)` on its own line, which the worker reads back as the declaration that follows (`readBack`), and a script (`.kts`), where an expression is valid and only a swallowed declaration keyword is damage.
 */
export function readMisreadAnnotation(state: KotlinState, node: TreeNodeLike, readBack: boolean): void {
  if (declareMisreadAnnotationClass(state, node) || readBack || endsInArguments(node)) return;
  if (state.file.path.endsWith(".kts") && !hidesDeclaration(node)) return;
  unnamedDamage();
  state.warn("annotations and the declaration after them are read by the parser as one expression; declarations and calls in the damaged region may be missing");
}
