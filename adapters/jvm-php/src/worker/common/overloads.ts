/**
 * Overloads that a call is selected from by the types of its arguments. A member a type declares itself keeps
 * its level only when nothing else of the same name and argument count is a member of the same type: the
 * members of a class include what it inherits, and an inherited method is overridden only by a method with the
 * same signature (JLS 8.4.8.1, 8.4.9); every other one is an overload, and the call picks among all the
 * potentially applicable methods by argument types (JLS 15.12.2, Kotlin specification, Overload resolution),
 * which the worker does not model. The signature is compared by the erased parameter types, each read in the scope that declares it
 * (`type-identity.ts`).
 */
import type { ImplicitMember, SymbolDecl } from "../types.js";
import { sameParameterType } from "./type-identity.js";
import type { Selection, SymbolEntry, SymbolIndex } from "./symbols.js";

export { UNREADABLE_PARAMETER } from "./type-identity.js";

/** The methods that `java.lang.Object` gives every class and interface (JLS 4.3.2, 9.2), as lists of parameter types. */
const OBJECT_SIGNATURES: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  ["equals", [["Object"]]],
  ["hashCode", [[]]],
  ["toString", [[]]],
  ["getClass", [[]]],
  ["clone", [[]]],
  ["finalize", [[]]],
  ["notify", [[]]],
  ["notifyAll", [[]]],
  ["wait", [[], ["long"], ["long", "int"]]],
]);

/** The methods of `java.lang.Object` that are protected: members of a class, and no members of an interface (JLS 9.2). */
const PROTECTED_OBJECT_METHODS: ReadonlySet<string> = new Set(["clone", "finalize"]);

/**
 * The members of `kotlin.Any` (Kotlin specification, Built-in types; https://kotlinlang.org/api/core/kotlin-stdlib/kotlin/-any/ lists
 * `equals`, `hashCode` and `toString`), as lists of parameter types. A record has no more: `java.lang.Record` declares `equals`,
 * `hashCode` and `toString` only (https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Record.html).
 */
const ANY_SIGNATURES: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  ["equals", [["Any?"]]],
  ["hashCode", [[]]],
  ["toString", [[]]],
]);

/**
 * True when the language gives every type a member named `name` that takes `arity` arguments without a declaration (`arity` below zero: any number): the methods of `Object` in
 * Java (JLS 4.3.2, 8.2: every class has them as members; JLS 9.2: an interface has the public ones, and the protected `clone` and `finalize` are no members of an interface),
 * the members of `Any` in Kotlin. A member of the name shadows what an import supplies under it (JLS 6.4.1, 15.12.1; Kotlin specification, Overload resolution: a member of
 * an implicit receiver binds before a top-level function), so a call that finds no declaration of the name in the type is not a call of the import. PHP has no universal
 * root class: a class has only the members it declares, inherits or takes from a trait.
 */
export function universalMember(language: string, kind: SymbolDecl["kind"], name: string, arity: number): boolean {
  const signatures = (language === "java" ? OBJECT_SIGNATURES : language === "kotlin" ? ANY_SIGNATURES : undefined)?.get(name);
  if (signatures === undefined) return false;
  if (language === "java" && kind === "Interface" && PROTECTED_OBJECT_METHODS.has(name)) return false;
  return arity < 0 || signatures.some((types) => types.length === arity);
}

/**
 * True when both declarations have readable parameter lists whose types are provably the same, so one overrides or redeclares the
 * other (JLS 8.4.2, 8.4.8.1). Equal text is not enough: the same simple name can stand for two types (see `sameType`).
 */
export function sameSignature(index: SymbolIndex, left: SymbolEntry, right: SymbolEntry): boolean {
  const first = left.symbol.parameters;
  const second = right.symbol.parameters;
  if (first === undefined || second === undefined || first.length !== second.length) return false;
  return first.every((type, at) => sameParameterType(index, left, type, right, second[at] as string));
}

/**
 * True when a member that `type` has without declaring it (an `Enum` method, `Object` or `Any` member) takes
 * `arity` arguments and is not replaced by one of the declarations `own` (same parameter types): the call may
 * select it instead. A member marked `replaceable` is replaced only by a declaration of its name with the same
 * signature, which for a record accessor (JLS 8.10.3) and a `componentN` of a data class is a function with no
 * parameter that is not variable-arity: any other declaration of the name is an overload, and the call selects
 * among the candidates by their kind (JLS 15.12.2.2 to 15.12.2.4: the strict and loose phases come before the
 * variable-arity phase; Kotlin specification, Overload resolution: a function with no variable arity and no
 * default value is more specific), so the implicit member stays a rival.
 */
export function implicitRival(language: string, implicit: readonly ImplicitMember[], own: readonly SymbolDecl[], name: string, arity: number): boolean {
  const replaced = (types: readonly string[]): boolean => own.some((decl) => decl.parameters !== undefined && decl.parameters.length === types.length && decl.parameters.every((type, at) => type === types[at]));
  const sameSignatureDeclared = (member: ImplicitMember): boolean => own.some((decl) => decl.arity === member.arity && decl.variadic !== true);
  for (const member of implicit) {
    if (member.replaceable === true && sameSignatureDeclared(member)) continue;
    if (member.arity === arity || member.arity < 0) return true;
  }
  const signatures = (language === "java" ? OBJECT_SIGNATURES : language === "kotlin" ? ANY_SIGNATURES : undefined)?.get(name);
  return signatures?.some((types) => types.length === arity && !replaced(types)) === true;
}

/** Java: true when `type` is a record whose implicit canonical constructor takes `arity` arguments and none of the constructors `found` is the canonical one or a compact one. */
export function recordMayUseImplicit(language: string | undefined, type: SymbolEntry, arity: number, found: Selection): boolean {
  const canonical = type.symbol.canonicalConstructor;
  if (language !== "java" || canonical === undefined || (canonical.variadic === true ? arity < canonical.arity - 1 : canonical.arity !== arity)) return false;
  return !found.first.some((entry) => {
    const parameters = entry.symbol.parameters;
    return entry.symbol.arity === undefined || (parameters !== undefined && parameters.length === canonical.parameters.length && parameters.every((text, at) => text === canonical.parameters[at]));
  });
}
