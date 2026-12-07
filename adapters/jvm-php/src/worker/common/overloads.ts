/**
 * Overloads that a call is selected from by the types of its arguments. A member a type declares itself keeps
 * its level only when nothing else of the same name and argument count is a member of the same type: the
 * members of a class include what it inherits, and an inherited method is overridden only by a method with the
 * same signature (JLS 8.4.8.1, 8.4.9); every other one is an overload, and the call picks among all the
 * potentially applicable methods by argument types (JLS 15.12.2, Kotlin specification, Overload resolution),
 * which the worker does not model. The signature is compared by the erased parameter types as written.
 */
import type { ImplicitMember, SymbolDecl } from "../types.js";
import { isPlatformType } from "./platform-types.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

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

/**
 * The members of `kotlin.Any` (Kotlin specification, Built-in types; https://kotlinlang.org/api/core/kotlin-stdlib/kotlin/-any/ lists
 * `equals`, `hashCode` and `toString`), as lists of parameter types. A record has no more: `java.lang.Record` declares `equals`,
 * `hashCode` and `toString` only (https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Record.html).
 */
const ANY_SIGNATURES: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  ["equals", [["Any"]]],
  ["hashCode", [[]]],
  ["toString", [[]]],
]);

const PRIMITIVES: ReadonlySet<string> = new Set(["boolean", "byte", "short", "int", "long", "char", "float", "double"]);

/** The written type split into its name and the number of array dims (`String[][]`). */
function splitDims(written: string): { readonly base: string; readonly dims: number } {
  let base = written;
  let dims = 0;
  while (base.endsWith("[]")) {
    base = base.slice(0, -2);
    dims += 1;
  }
  return { base, dims };
}

/**
 * True when two parameter types written in the declarations `left` and `right` are provably one type: the same primitive, or
 * names that each resolve, in the scope of their own declaration, to the same type of the request, to the same type that an
 * import names, or (a name no import or declaration binds) to the same type of the packages every file imports, with the same
 * array dims. A name that is none of these (a type variable, an inherited member type, a type of a file that was not analyzed) may
 * be two types.
 */
function sameType(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): boolean {
  if (first === UNREADABLE_PARAMETER || second === UNREADABLE_PARAMETER) return false;
  const one = splitDims(first);
  const other = splitDims(second);
  if (one.dims !== other.dims || one.base !== other.base) return false;
  if (PRIMITIVES.has(one.base)) return true;
  const a = index.resolveTypeName(left, one.base);
  const b = index.resolveTypeName(right, other.base);
  if (a.kind !== "external" || b.kind !== "external") {
    return a.kind === "inset" && b.kind === "inset" && entryKey(a.entry) === entryKey(b.entry) && a.byWildcard !== true && b.byWildcard !== true;
  }
  if (a.name !== b.name) return false;
  if (a.established && b.established) return true;
  // Neither side is bound by an import or a declaration: a qualified name stands for itself, and a simple name for the type of the default imports.
  return !a.established && !b.established && (a.name.includes(index.settings.separator) || (!index.settings.incomplete && isPlatformType(index.settings.language ?? "", a.name)));
}

/**
 * True when both declarations have readable parameter lists whose types are provably the same, so one overrides or redeclares the
 * other (JLS 8.4.2, 8.4.8.1). Equal text is not enough: the same simple name can stand for two types (see `sameType`).
 */
export function sameSignature(index: SymbolIndex, left: SymbolEntry, right: SymbolEntry): boolean {
  const first = left.symbol.parameters;
  const second = right.symbol.parameters;
  if (first === undefined || second === undefined || first.length !== second.length) return false;
  return first.every((type, at) => sameType(index, left, type, right, second[at] as string));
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
