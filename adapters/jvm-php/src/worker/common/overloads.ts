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

/** The package of the types every Java file imports, which the erasure of a type variable is written in. */
export const LANG = "java.lang.";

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

/** True when two written names are the same text, or one is a `java.lang` type written in full (the erasure of a type variable) and the other is its simple name. */
function sameWritten(first: string, second: string): boolean {
  return first === second || first === `${LANG}${second}` || second === `${LANG}${first}`;
}

/**
 * The name that an unbound simple name of a platform type stands for in Java: a type of `java.lang` is the type of that package, so it is
 * the same type as the same name written in full, which the erasure of an unbounded type variable is (JLS 4.6, 7.3, 7.5.5). Only a
 * request that is complete can say so: a file that was not analyzed may declare the name in the package.
 */
function canonical(index: SymbolIndex, resolved: { readonly name: string; readonly established: boolean }): string {
  const platform = !resolved.established && !index.settings.incomplete && index.settings.language === "java" && isPlatformType("java", resolved.name);
  return platform ? `${LANG}${resolved.name}` : resolved.name;
}

/**
 * True when a name with no declaration or import binding it stands for itself: a name written in full (its first segment is a package),
 * or one whose first segment is a type of the packages every file imports. A first segment that is a type name may come from an
 * on-demand import outside the request (`Map` of `import c.*`), and two files with different imports then name two types (JLS 7.5.2).
 */
function standsForItself(index: SymbolIndex, name: string): boolean {
  const separator = index.settings.separator;
  const head = name.split(separator, 1)[0] ?? name;
  if (name.includes(separator) && /^[a-z]/u.test(head)) return true;
  return !index.settings.incomplete && isPlatformType(index.settings.language ?? "", head);
}

/**
 * True when two parameter types written in the declarations `left` and `right` are provably one type: the same primitive, or
 * names that each resolve, in the scope of their own declaration, to the same type of the request, to the same type that an
 * import names, or (a name no import or declaration binds) to the same type of the packages every file imports, with the same
 * array dims. A name that is none of these (a type variable, an inherited member type, a type of a file that was not analyzed) may
 * be two types, and so is one that a supertype outside the request may hide with a member type (`open`).
 */
function sameType(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): boolean {
  if (first === UNREADABLE_PARAMETER || second === UNREADABLE_PARAMETER) return false;
  const one = splitDims(first);
  const other = splitDims(second);
  if (one.dims !== other.dims || !sameWritten(one.base, other.base)) return false;
  if (PRIMITIVES.has(one.base)) return true;
  const a = index.resolveTypeName(left, one.base);
  const b = index.resolveTypeName(right, other.base);
  if (a.open === true || b.open === true) return false;
  if (a.kind !== "external" || b.kind !== "external") {
    return a.kind === "inset" && b.kind === "inset" && entryKey(a.entry) === entryKey(b.entry) && a.byWildcard !== true && b.byWildcard !== true;
  }
  const name = canonical(index, a);
  if (name !== canonical(index, b)) return false;
  if (a.established && b.established) return true;
  return !a.established && !b.established && standsForItself(index, name);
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
