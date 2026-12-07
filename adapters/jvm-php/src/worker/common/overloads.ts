/**
 * Overloads that a call is selected from by the types of its arguments. A member a type declares itself keeps
 * its level only when nothing else of the same name and argument count is a member of the same type: the
 * members of a class include what it inherits, and an inherited method is overridden only by a method with the
 * same signature (JLS 8.4.8.1, 8.4.9); every other one is an overload, and the call picks among all the
 * potentially applicable methods by argument types (JLS 15.12.2, Kotlin specification, Overload resolution),
 * which the worker does not model. The signature is compared by the erased parameter types as written.
 */
import type { ImplicitMember, SymbolDecl } from "../types.js";

/** A parameter type that the outline could not read: it equals nothing, not even itself. */
export const UNREADABLE_PARAMETER = "?";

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

/** The members of `kotlin.Any` (Kotlin specification, Built-in types), as lists of parameter types. */
const ANY_SIGNATURES: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  ["equals", [["Any"]]],
  ["hashCode", [[]]],
  ["toString", [[]]],
]);

/** True when both declarations have readable parameter lists that are equal: one overrides or redeclares the other. */
export function sameSignature(left: SymbolDecl, right: SymbolDecl): boolean {
  const first = left.parameters;
  const second = right.parameters;
  if (first === undefined || second === undefined || first.length !== second.length) return false;
  return first.every((type, at) => type !== UNREADABLE_PARAMETER && type === second[at]);
}

/**
 * True when a member that `type` has without declaring it (an `Enum` method, `Object` or `Any` member) takes
 * `arity` arguments and is not replaced by one of the declarations `own` (same parameter types): the call may
 * select it instead. A record accessor and the `copy` of a data class are replaced by a declaration of their name.
 */
export function implicitRival(language: string, implicit: readonly ImplicitMember[], own: readonly SymbolDecl[], name: string, arity: number): boolean {
  const replaced = (types: readonly string[]): boolean => own.some((decl) => decl.parameters !== undefined && decl.parameters.length === types.length && decl.parameters.every((type, at) => type === types[at]));
  for (const member of implicit) {
    if (member.replaceable === true) continue;
    if (member.arity === arity || member.arity < 0) return true;
  }
  const signatures = (language === "java" ? OBJECT_SIGNATURES : language === "kotlin" ? ANY_SIGNATURES : undefined)?.get(name);
  return signatures?.some((types) => types.length === arity && !replaced(types)) === true;
}
