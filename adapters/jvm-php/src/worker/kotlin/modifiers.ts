/**
 * What the modifiers and the signature of a Kotlin declaration say: its visibility and kind (`modifiersOf`) and whether it returns nothing (`returnShape`).
 */
import type { AccessLevel, TreeNodeLike } from "../types.js";
import { MAX_CHILDREN, kidOfType, kids, kidsScan } from "./shapes.js";

/** The visibility and the `inner` marker of a declaration, read from its modifiers (Kotlin spec, Declarations, Declaration visibility). */
export function modifiersOf(node: TreeNodeLike): {
  readonly access: AccessLevel | undefined;
  readonly inner: boolean;
  readonly enumClass: boolean;
  readonly dataClass: boolean;
  readonly annotationClass: boolean;
  /** True for a `suspend` function: it takes a continuation, so a test framework may not run it. */
  readonly suspend: boolean;
  readonly final: boolean;
  /** True for an `open` class or member declaration. */
  readonly open: boolean;
  /** True for an overridable member (`open`, `abstract`, or `override` without `final`). */
  readonly overridable: boolean;
  /** True for an `abstract` or `sealed` class: it is never instantiated by itself, a subclass is. */
  readonly abstract: boolean;
  /** True for a value class (`value class`, or the older `inline class`): its members are static methods on the JVM, and a function that takes one has a mangled name. */
  readonly valueClass: boolean;
  /** True for a declaration with the `override` modifier and no visibility modifier at all (not even `public`): it takes the visibility of the member it overrides. */
  readonly inheritsAccess: boolean;
  /** True when the list has more children than are read: a modifier may stand past them, so none of the fields above is known to be what it reads. */
  readonly unread: boolean;
} {
  const list = kidOfType(node, ["modifiers"], 4);
  let access: AccessLevel | undefined;
  let inner = false;
  let enumClass = false;
  let dataClass = false;
  let annotationClass = false;
  let suspend = false;
  let final = false;
  let open = false;
  let abstract = false;
  let valueClass = false;
  let override = false;
  let written = false;
  const scan = list === undefined ? undefined : kidsScan(list, MAX_CHILDREN);
  for (const modifier of scan?.kids ?? []) {
    if (modifier.type === "inheritance_modifier" && modifier.text === "final") final = true;
    else if (modifier.type === "inheritance_modifier" && modifier.text === "open") open = true;
    else if ((modifier.type === "inheritance_modifier" && modifier.text === "abstract") || (modifier.type === "class_modifier" && modifier.text === "sealed")) abstract = true;
    else if (modifier.type === "class_modifier" && modifier.text === "inner") inner = true;
    else if (modifier.type === "class_modifier" && modifier.text === "enum") enumClass = true;
    else if (modifier.type === "class_modifier" && modifier.text === "data") dataClass = true;
    else if (modifier.type === "class_modifier" && modifier.text === "annotation") annotationClass = true;
    else if (modifier.type === "class_modifier" && modifier.text === "value") valueClass = true;
    else if (modifier.type === "function_modifier" && modifier.text === "inline" && node.type === "class_declaration") valueClass = true;
    else if (modifier.type === "function_modifier" && modifier.text === "suspend") suspend = true;
    else if (modifier.type === "member_modifier" && modifier.text === "override") override = true;
    else if (modifier.type === "visibility_modifier") {
      written = true;
      if (modifier.text === "private" || modifier.text === "protected" || modifier.text === "internal") access = modifier.text;
    }
  }
  return { access, inner, enumClass, dataClass, annotationClass, suspend, final, open, overridable: !final && (open || abstract || override), abstract, valueClass, inheritsAccess: override && !written, unread: scan !== undefined && !scan.complete };
}

/**
 * What a function's return type is, when that decides whether it is `void`: a block body without a declared type, or the declared type `Unit`, returns nothing; an expression body without a declared
 * type returns what the expression is, which the outline does not infer (`inferredReturn`); any other declared type returns a value.
 */
export function returnShape(node: TreeNodeLike, body: TreeNodeLike | undefined): { readonly voidReturn?: true; readonly inferredReturn?: true } {
  const parts = kids(node, 24);
  const parameters = parts.findIndex((part) => part.type === "function_value_parameters");
  const declared = parts.slice(parameters + 1).find((part) => part.isNamed && part.type !== "function_body" && part.type !== "type_constraints");
  if (declared !== undefined) {
    const text = declared.text.replace(/\s+/gu, "");
    return text === "Unit" || text === "kotlin.Unit" ? { voidReturn: true } : {};
  }
  if (body === undefined) return {};
  const first = kids(body, 4).find((part) => part.isNamed);
  return first?.type === "block" ? { voidReturn: true } : { inferredReturn: true };
}

/** The `jvmMethod` of a function (see `SymbolDecl.jvmMethod`) from the names of its annotations and its type parameters. */
export function jvmMethodOf(node: TreeNodeLike, annotationNames: readonly string[]): { readonly jvmMethod?: "absent" | "renamed" } {
  const simple = (name: string): string => name.slice(name.lastIndexOf(".") + 1);
  if (annotationNames.some((name) => simple(name) === "JvmSynthetic")) return { jvmMethod: "absent" };
  const parameters = kids(node, 24).find((part) => part.type === "type_parameters");
  const reified = parameters !== undefined && kids(parameters, 32).some((parameter) => parameter.type === "type_parameter" && kids(parameter, 8).some((part) => part.type === "type_parameter_modifiers" && part.text.includes("reified")));
  if (reified) return { jvmMethod: "absent" };
  return annotationNames.some((name) => simple(name) === "JvmName") ? { jvmMethod: "renamed" } : {};
}

/** Whether the modifier list of a constructor node writes `private` or `protected` (a constructor that is not public in the bytecode; `internal` is public there). */
function closedConstructor(constructor: TreeNodeLike): boolean {
  const list = kidOfType(constructor, ["modifiers"], 4);
  return list !== undefined && kids(list, MAX_CHILDREN).some((part) => part.type === "visibility_modifier" && (part.text === "private" || part.text === "protected"));
}

/** Whether a constructor node takes parameters (`class_parameters` of a primary one, `function_value_parameters` of a secondary one). */
function takesParameters(constructor: TreeNodeLike): boolean {
  const list = kidOfType(constructor, ["class_parameters", "function_value_parameters"], 4);
  return list === undefined || kids(list, 2).some((part) => part.type === "class_parameter" || part.type === "parameter");
}

/**
 * `other` for a class that does not have exactly one public constructor without parameters, `undefined` for one that does (`SymbolDecl.constructorShape`): a class with no constructor written (the
 * implicit one), a primary constructor with no parameters, or one secondary constructor with none and no primary one. Any parameter (a default value included: Kotlin then writes a second, public
 * constructor without parameters), a `private` or `protected` constructor, or a second constructor of any kind makes it `other`. `unread` is true when the class body has more members than are read.
 */
export function constructorShape(primary: TreeNodeLike | undefined, members: readonly TreeNodeLike[], unread: boolean): "other" | undefined {
  if (unread) return "other";
  const secondary = members.filter((member) => member.type === "secondary_constructor");
  const written = primary === undefined ? secondary : [primary, ...secondary];
  if (written.length === 0) return undefined;
  const only = written[0];
  return written.length === 1 && only !== undefined && !takesParameters(only) && !closedConstructor(only) ? undefined : "other";
}
