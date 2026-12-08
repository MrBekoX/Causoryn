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
import { isPlatformParameter, parameterRelation, sameParameterType } from "./type-identity.js";
import type { Selection, SymbolEntry, SymbolIndex } from "./symbols.js";

export { UNREADABLE_PARAMETER } from "./type-identity.js";

/** The methods that `java.lang.Object` gives every class and interface (JLS 4.3.2, 9.2), as lists of parameter types (a type of the platform by its qualified name). */
const OBJECT_SIGNATURES: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  ["equals", [["java.lang.Object"]]],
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
  ["equals", [["kotlin.Any?"]]],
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

/** How two declarations of one name and arity relate: one overrides or redeclares the other, they are provably two overloads, or the worker cannot tell. */
export type SignatureRelation = "same" | "different" | "maybe";

/**
 * How the declarations `left` and `right`, which have one name and one arity, relate by their parameter types. Frameworks that read the annotations of a method through the methods
 * it overrides (Spring's merged annotations, Jersey's `AnnotatedMethod`) match them by the parameter types, never by the name and the arity alone.
 */
export function signatureRelation(index: SymbolIndex, left: SymbolEntry, right: SymbolEntry): SignatureRelation {
  const first = left.symbol.parameters;
  const second = right.symbol.parameters;
  if (first === undefined || second === undefined || first.length !== second.length) return "maybe";
  const relations = first.map((type, at) => parameterRelation(index, left, type, right, second[at] as string));
  if (relations.includes("different")) return "different";
  return relations.every((relation) => relation === "same") ? "same" : "maybe";
}

/**
 * True when the declaration `decl` is of a shape that can take the place of a member the language gives the type: a method of the type that is not generic, not static, not a
 * constructor and not an extension (`constructor` asks for a constructor instead, which the canonical constructor of a record is). A generic declaration has a signature of its own: it is an overload of the implicit member even when the value parameters read the same
 * (JLS 8.4.2: two methods have the same signature only with the same type parameters, and 8.4.8.1 overrides only by a subsignature; Kotlin specification, Overload
 * resolution, Choosing the most specific candidate: a callable that is not parameterized is more specific than a parameterized one, so the implicit member wins the call and
 * the generic declaration is never called by it). A static method never overrides an instance one (JLS 8.4.8.2), and an extension is no member of the type.
 */
function mayReplace(decl: SymbolDecl, constructor = false): boolean {
  return decl.isStatic !== true && (decl.isConstructor === true) === constructor && decl.receiver === undefined && decl.typeVariables === undefined && (decl.typeParameters ?? 0) === 0;
}

/**
 * True when a member that `type` has without declaring it (an `Enum` method, `Object` or `Any` member, a generated member) takes
 * `arity` arguments and is not replaced by one of the declarations `own` (same parameter types): the call may
 * select it instead. A member marked `replaceable` (a record accessor) is replaced only by a declaration of its name
 * with the same signature: a function with no parameter that is not variable-arity, not generic and not static
 * (JLS 8.10.3: an explicit accessor is public, not generic and not static, and has no formal parameter); any other
 * declaration of the name is an overload, and the call selects among the candidates by their kind (JLS 15.12.2.2 to
 * 15.12.2.4: the strict and loose phases come before the variable-arity phase), so the implicit member stays a rival.
 * `from` is the type the lookup starts at, whether it asks for static members only, and whether the type itself is searched (a `super.` call is not). The `componentN` and `copy` of a Kotlin data class are never replaced: the specification says they cannot be explicified
 * (Declarations, Data class declaration), so any declaration of the name that compiles is an overload of them. The members
 * of `Object` and `Any` are replaced only by a declaration whose parameter types are provably the ones of the member, each read
 * where it is written (`isPlatformParameter`: an `Object` that a type of the package, a member type or an import names is another type), and that `mayReplace`
 * accepts (an override).
 *
 * A member that the type generates (`generated`: the `equals`, `hashCode` and `toString` of a Kotlin data class or data object) overrides an open or abstract function of a supertype that has
 * the same signature. It is no rival of a declaration of the type's own body with that signature (the member is not generated then), nor of a `final` declaration of a supertype with it
 * (Kotlin specification, Declarations, Data class declaration); the open or abstract declaration of a supertype is not the member the call binds, so the generated member stays a rival of it.
 */
export function implicitRival(
  index: SymbolIndex,
  implicit: readonly ImplicitMember[],
  own: readonly SymbolEntry[],
  name: string,
  arity: number,
  from: { readonly start: SymbolEntry; readonly staticOnly: boolean; readonly includeSelf: boolean },
): boolean {
  const language = index.settings.language;
  const signatures = (language === "java" ? OBJECT_SIGNATURES : language === "kotlin" ? ANY_SIGNATURES : undefined)?.get(name);
  const sameTypes = (entry: SymbolEntry, types: readonly string[]): boolean => {
    const parameters = entry.symbol.parameters;
    return mayReplace(entry.symbol) && parameters !== undefined && parameters.length === types.length && parameters.every((written, at) => isPlatformParameter(index, entry, written, types[at] as string));
  };
  const replaced = (types: readonly string[]): boolean => own.some((entry) => sameTypes(entry, types));
  // The declaration of the body of the type, or a final one of a supertype, with the signature of a generated member: the member is not generated.
  const generatedAway = (): boolean => signatures?.filter((types) => types.length === arity).some((types) => own.some((entry) => (entry.symbol.parent === from.start.symbol.qualifiedName || entry.symbol.isFinal === true) && sameTypes(entry, types))) === true;
  const sameSignatureDeclared = (member: ImplicitMember): boolean => own.some((entry) => mayReplace(entry.symbol) && entry.symbol.arity === member.arity && entry.symbol.variadic !== true);
  for (const member of implicit) {
    if (member.generated === true) {
      if (!from.includeSelf || !(member.arity === arity || member.arity < 0)) continue;
      if (member.replaceable === true && generatedAway()) continue;
      return true;
    }
    if (member.replaceable === true && sameSignatureDeclared(member)) continue;
    if (member.arity === arity || member.arity < 0) return true;
  }
  // The methods of `Object` and `Any` are instance members: a lookup of static members (a static import) never reaches them, and an interface has only the public ones (JLS 9.2).
  if (from.staticOnly || (language === "java" && from.start.symbol.kind === "Interface" && PROTECTED_OBJECT_METHODS.has(name))) return false;
  return signatures?.some((types) => types.length === arity && !replaced(types)) === true;
}

/** Java: true when `type` is a record whose implicit canonical constructor takes `arity` arguments and none of the constructors `found` is the canonical one or a compact one. */
export function recordMayUseImplicit(language: string | undefined, type: SymbolEntry, arity: number, found: Selection): boolean {
  const canonical = type.symbol.canonicalConstructor;
  if (language !== "java" || canonical === undefined || (canonical.variadic === true ? arity < canonical.arity - 1 : canonical.arity !== arity)) return false;
  // A constructor that declares type variables is no canonical constructor (JLS 8.10.4; javac: it must not declare type variables), so it does not take the place of the implicit one.
  return !found.first.some((entry) => {
    const parameters = entry.symbol.parameters;
    return entry.symbol.arity === undefined || (mayReplace(entry.symbol, true) && parameters !== undefined && parameters.length === canonical.parameters.length && parameters.every((text, at) => text === canonical.parameters[at]));
  });
}
