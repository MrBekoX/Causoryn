/**
 * Type identity of parameter types: two written types are the same type only when both are read, each in the scope that declares it, to the
 * same type through a binding the worker models completely. Anything else is "maybe different", and a declaration whose parameter types
 * are maybe different from the ones of another is a rival of it, never a replacement (JLS 8.4.2, 8.4.8.1; Kotlin specification, Overload
 * resolution).
 *
 * - No spelling decides. A name is bound by the scope that declares it: a local class, a type variable, a member type declared or inherited,
 *   a single-type or single-static import, a type of the package, an import on demand (JLS 6.4.1, 6.5.5.2, 7.5). A bound that is written
 *   `Number` is `java.lang.Number` only when no declaration or import binds the name and the request is complete (JLS 7.5.5).
 * - A Java type variable stands for its erasure, the erasure of its leftmost bound read in the scope of the declaration that has the
 *   type variable (JLS 4.6): a method's own scope for a method, the scope around the class for a class. A member type that is nearer than
 *   the type variable, or a type variable that is nearer than a member type, wins as javac's `Resolve.findType` has it: at each enclosing
 *   class, a member type declared there beats the type variables of the class, the type variables beat the member types it inherits.
 * - A Kotlin parameter type keeps its nullability and its type arguments (`String?` is not `String`, `List<Int>` is not `List<String>`;
 *   Kotlin specification, Types).
 *
 * A framework that reads the annotations of an overridden method (Spring, Jersey) matches the methods by their erased parameter classes, however the types are spelled
 * (`parameterRelation`): the same class is the same type when it is imported (`List`) and when it is written in full (`java.util.List`); two types are provably two types only when both
 * resolve to qualified names that differ, and in Kotlin only when no type alias can stand between the name and the class.
 */
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";
import type { SymbolDecl, TypeVariableDecl } from "../types.js";
import { isPlatformType } from "./platform-types.js";
import { otherUnseenStar } from "./unseen-imports.js";

/** A parameter type that the outline could not read: it equals nothing, not even itself. */
export const UNREADABLE_PARAMETER = "?";

const PRIMITIVES: ReadonlySet<string> = new Set(["boolean", "byte", "short", "int", "long", "char", "float", "double"]);

/** Most type variables followed from a bound to another (`<T extends U, U extends V>`); a cycle or a longer chain is unknown. */
const MAX_BOUND_HOPS = 8;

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
 * The name that an unbound simple name of a platform type stands for in Java: a type of `java.lang` is the type of that package (JLS 4.6,
 * 7.3, 7.5.5). Only a request that is complete can say so: a file that was not analyzed may declare the name in the package.
 */
function canonical(index: SymbolIndex, resolved: { readonly name: string; readonly established: boolean }): string {
  const platform = !resolved.established && !index.settings.incomplete && index.settings.language === "java" && isPlatformType("java", resolved.name);
  return platform ? `java.lang.${resolved.name}` : resolved.name;
}

/**
 * True when a name with no declaration or import binding it stands for itself: a name written in full (its first segment is a package),
 * or one whose first segment is a type of the packages every file imports. A first segment that is a type name may come from an
 * on-demand import outside the request (`Map` of `import c.*`), and two files with different imports then name two types (JLS 7.5.2).
 */
function standsForItself(index: SymbolIndex, from: SymbolEntry, name: string): boolean {
  const separator = index.settings.separator;
  const head = name.split(separator, 1)[0] ?? name;
  if (name.includes(separator) && /^[a-z]/u.test(head)) return true;
  if (index.settings.incomplete === true || !isPlatformType(index.settings.language ?? "", head)) return false;
  // Kotlin: an explicit star import has a higher priority than the default imports (Kotlin specification, Packages and imports), so a
  // package outside the request that the file imports with a star may declare the name (`import q.*` and an `Error` of `q`).
  return index.settings.language !== "kotlin" || !otherUnseenStar(index, index.scopeOf(from.file.path, from.symbol.block).wildcards);
}

/** The type variable a name stands for where `from` reads it, with the declaration that has it; `undefined` when a type or nothing does. */
interface BoundVariable {
  readonly owner: SymbolEntry;
  readonly bound: string;
}

/** Most declarations followed from a declaration out to the ones around it. */
const MAX_SCOPE_HOPS = 64;

/**
 * Kotlin: a type parameter of a function or of a class shadows a classifier of the same name in the scope of the declaration (Kotlin
 * specification, Declarations, Type parameters); the nearest declaration that has one of the name owns it. The scope of a declaration is
 * its own body and what the code inside it sees: a member function sees the type parameters of its class, and a local class sees the type
 * parameters of the functions it is declared in (`enclosingVariables`) and of the class around them. A nested class that is not `inner`, an
 * object and a companion object have no instance of the class around them, so they do not see its type parameters (Kotlin specification,
 * Declarations, Classifier declaration: nested and inner classifiers): the name there is a classifier. A local class of the name is not
 * told apart from a type parameter, so the name is unknown.
 */
function kotlinTypeParameter(index: SymbolIndex, from: SymbolEntry, name: string): BoundVariable | "unknown" | undefined {
  const named = (variables: readonly TypeVariableDecl[] | undefined): boolean => variables?.some((variable) => variable.name === name) === true;
  let current: SymbolEntry | undefined = from;
  for (let hops = 0; current !== undefined && hops < MAX_SCOPE_HOPS; hops += 1) {
    if (named(current.symbol.typeVariables) || named(current.symbol.enclosingVariables)) return index.declaresLocalType(from, name) ? "unknown" : { owner: current, bound: "" };
    const decl: SymbolDecl = current.symbol;
    // The instance of the class around a type is reachable from an inner class and from a local class only.
    if ((decl.kind === "Class" || decl.kind === "Interface") && decl.inner !== true && decl.local !== true) return undefined;
    const parent: string | undefined = decl.parent;
    current = parent === undefined ? undefined : index.entryOf(current.file.path, parent);
  }
  // Scopes beyond the search are not read: a type variable of the name there may be the one the name stands for.
  return current === undefined ? undefined : "unknown";
}

/**
 * The type variable that the simple name `name` stands for where `from` (a method, a constructor or a type) reads it, or `undefined` when a
 * member type, a local class or no type variable does, or `"unknown"` when it cannot be told. The scopes, nearest first: the type variables
 * of `from` (a method's, or a class's own in its header), then each enclosing class, where a member type it declares beats its type
 * variables and its type variables beat the member types it inherits.
 */
function typeVariableAt(index: SymbolIndex, from: SymbolEntry, name: string): BoundVariable | "unknown" | undefined {
  if (index.settings.language === "kotlin") return kotlinTypeParameter(index, from, name);
  if (index.settings.language !== "java") return undefined;
  const named = (variables: readonly TypeVariableDecl[] | undefined): TypeVariableDecl | undefined => variables?.find((variable) => variable.name === name);
  const own = named(from.symbol.typeVariables);
  const outers = index.enclosingTypes(from);
  if (index.declaresLocalType(from, name)) return own !== undefined || named(from.symbol.enclosingVariables) !== undefined || outers.some((outer) => named(outer.symbol.typeVariables) !== undefined || named(outer.symbol.enclosingVariables) !== undefined) ? "unknown" : undefined;
  if (own !== undefined) return { owner: from, bound: own.bound };
  // The type variables of the generic method or constructor around a local class: the bound is read where that method is, which the entry does not hold, so a bounded one is unknown.
  const around = (entry: SymbolEntry): BoundVariable | "unknown" | undefined => {
    const variable = named(entry.symbol.enclosingVariables);
    return variable === undefined ? undefined : variable.bound === "" ? { owner: entry, bound: "" } : "unknown";
  };
  const first = around(from);
  if (first !== undefined) return first;
  for (const outer of outers) {
    if (index.memberTypesNamed(outer, name).length > 0) return undefined;
    const variable = named(outer.symbol.typeVariables);
    if (variable !== undefined) return { owner: outer, bound: variable.bound };
    const inherited = index.inheritedMemberTypes(outer, name);
    if (inherited !== undefined && (inherited.found.length > 0 || inherited.open)) return undefined;
    const enclosing = around(outer);
    if (enclosing !== undefined) return enclosing;
  }
  return undefined;
}

/**
 * What the name `base` (no dims) stands for where `from` reads it, as a string that is equal for the same type and for nothing else, or
 * `undefined` when it may be two types: `T:` a type of the request, `I:` a type an import names, `N:` a type no declaration or import binds
 * that stands for itself, `P:` a primitive.
 */
function identityOf(index: SymbolIndex, from: SymbolEntry, base: string, hops: number): string | undefined {
  if (PRIMITIVES.has(base)) return `P:${base}`;
  const variable = hops > MAX_BOUND_HOPS ? "unknown" : typeVariableAt(index, from, base);
  if (variable === "unknown") return undefined;
  // A Kotlin type parameter is one type per declaring class or function: no erasure is told.
  if (variable !== undefined && index.settings.language === "kotlin") return `V:${entryKey(variable.owner)}:${base}`;
  // The erasure of a type variable is the erasure of its leftmost bound (JLS 4.6), read where the variable is declared: `Object` when it has none.
  if (variable !== undefined) return identityOf(index, variable.owner, variable.bound === "" ? "java.lang.Object" : variable.bound, hops + 1);
  const resolved = index.resolveTypeName(from, base);
  if (resolved.open === true) return undefined;
  if (resolved.kind === "inset") return resolved.byWildcard === true ? undefined : `T:${entryKey(resolved.entry)}`;
  const name = canonical(index, resolved);
  if (resolved.established) return `I:${name}`;
  return standsForItself(index, from, name) ? `N:${name}` : undefined;
}

/** The identity of a written type with its array dims, or `undefined` when it may be two types. */
function identityWithDims(index: SymbolIndex, from: SymbolEntry, written: string): string | undefined {
  const { base, dims } = splitDims(written);
  const identity = identityOf(index, from, base, 0);
  return identity === undefined ? undefined : `${identity}${"[]".repeat(dims)}`;
}

/** A Kotlin parameter text read apart (see `typeTextOf` in the Kotlin outline): the name, whether it is nullable, and the type arguments as written. */
interface KotlinType {
  readonly name: string;
  readonly nullable: boolean;
  readonly arguments: readonly string[];
}

/** Splits `Map<String,List<Int?>>?` into its name, nullability and top-level type arguments, or `undefined` for a text it did not write. */
function readKotlinType(text: string): KotlinType | undefined {
  const nullable = text.endsWith("?");
  const body = nullable ? text.slice(0, -1) : text;
  const open = body.indexOf("<");
  if (open < 0) return { name: body, nullable, arguments: [] };
  if (!body.endsWith(">") || open === 0) return undefined;
  const list: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let at = start; at < body.length - 1; at += 1) {
    const char = body[at];
    if (char === "<") depth += 1;
    else if (char === ">") depth -= 1;
    else if (char === "," && depth === 0) {
      list.push(body.slice(start, at));
      start = at + 1;
    }
  }
  list.push(body.slice(start, body.length - 1));
  return depth === 0 ? { name: body.slice(0, open), nullable, arguments: list } : undefined;
}

/** True when two type arguments are the same projection of provably the same type (`*` only equals `*`; `in` and `out` must agree). */
function sameArgument(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): boolean {
  if (first === "*" || second === "*") return first === second;
  const variance = (text: string): string => (text.startsWith("out ") ? "out " : text.startsWith("in ") ? "in " : "");
  const prefix = variance(first);
  return prefix === variance(second) && sameKotlinType(index, left, first.slice(prefix.length), right, second.slice(prefix.length));
}

/** True when two Kotlin parameter types are provably the same: the same nullability, names that are provably one type, and type arguments that are pairwise the same. */
function sameKotlinType(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): boolean {
  const one = readKotlinType(first);
  const other = readKotlinType(second);
  if (one === undefined || other === undefined || one.nullable !== other.nullable || one.arguments.length !== other.arguments.length) return false;
  const a = identityWithDims(index, left, one.name);
  if (a === undefined || a !== identityWithDims(index, right, other.name)) return false;
  return one.arguments.every((argument, at) => sameArgument(index, left, argument, right, other.arguments[at] as string));
}

/** The identity with the two spellings of one qualified name made equal: a name written in full (`N:`) and the same name an import gives (`I:`) are one class. */
function spelled(identity: string): string {
  return identity.startsWith("N:") ? `I:${identity.slice(2)}` : identity;
}

/** The package of each Kotlin type of the default imports that is a class or interface of its own (no type alias, as `Exception` is: `kotlin.Exception` is `java.lang.Exception`). */
const KOTLIN_CORE: ReadonlyMap<string, string> = new Map([
  ...["Any", "Nothing", "Unit", "Boolean", "Byte", "Short", "Int", "Long", "Float", "Double", "Char", "String", "CharSequence", "Number", "Array", "BooleanArray", "ByteArray", "ShortArray", "IntArray", "LongArray", "FloatArray", "DoubleArray", "CharArray", "Comparable", "Throwable", "Pair", "Triple", "Lazy", "Result", "Enum", "Annotation"].map((name) => [name, "kotlin"] as const),
  ...["Iterable", "Iterator", "Collection", "List", "Set", "Map", "MutableIterable", "MutableIterator", "MutableCollection", "MutableList", "MutableSet", "MutableMap"].map((name) => [name, "kotlin.collections"] as const),
  ["Sequence", "kotlin.sequences"],
  ["Regex", "kotlin.text"],
  ["IntRange", "kotlin.ranges"],
  ["LongRange", "kotlin.ranges"],
  ["CharRange", "kotlin.ranges"],
]);

/** The packages whose classes are Java's or Spring's: Kotlin has no type alias that a library of these packages declares. */
const JAVA_ORIGIN: readonly string[] = ["java.", "javax.", "jakarta.", "org.springframework."];

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** What a written Kotlin class name stands for, as a qualified name, and whether that name is certainly a class and no type alias; `undefined` when it is not told. */
function kotlinClassOf(index: SymbolIndex, entry: SymbolEntry, written: string): { readonly name: string; readonly key: boolean; readonly safe: boolean } | undefined {
  const resolved = index.resolveTypeName(entry, written);
  if (resolved.kind === "external" && resolved.unfollowed === true) return undefined;
  const identity = identityWithDims(index, entry, written);
  if (identity === undefined) return undefined;
  if (identity.startsWith("T:")) return { name: identity, key: true, safe: true };
  if (!identity.startsWith("N:") && !identity.startsWith("I:")) return undefined;
  const name = identity.slice(2);
  const core = identity.startsWith("N:") && !name.includes(".") ? KOTLIN_CORE.get(name) : undefined;
  if (core !== undefined) return { name: `${core}.${name}`, key: false, safe: true };
  if (!name.includes(".") || index.mayHaveTypeAlias(lastSegment(name))) return undefined;
  const package_ = KOTLIN_CORE.get(lastSegment(name));
  const coreQualified = package_ !== undefined && name === `${package_}.${lastSegment(name)}`;
  return { name, key: false, safe: coreQualified || JAVA_ORIGIN.some((prefix) => name.startsWith(prefix)) };
}

/**
 * How two Kotlin parameter types relate by the classes they name, ignoring nullability and type arguments: `same` when both are one class, `different` when both are provably two classes,
 * `maybe` otherwise. Two classes of one simple name that differ in their qualified name may be one class (`java.util.ArrayList` and `kotlin.collections.ArrayList`), so they are `maybe`.
 */
function kotlinClassRelation(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): "same" | "different" | "maybe" {
  const a = kotlinClassOf(index, left, first);
  const b = kotlinClassOf(index, right, second);
  if (a === undefined || b === undefined) return "maybe";
  if (a.name === b.name) return "same";
  if (a.key && b.key) return "different";
  if (!a.safe || !b.safe || lastSegment(a.name) === lastSegment(b.name)) return "maybe";
  return "different";
}

/** Splits a Kotlin parameter into its class name and the arguments of its type, when it has both readable. */
function readKotlinPair(first: string, second: string): { readonly one: KotlinType; readonly other: KotlinType } | undefined {
  const one = readKotlinType(first);
  const other = readKotlinType(second);
  return one === undefined || other === undefined ? undefined : { one, other };
}

/** True when two Kotlin parameter types name one class with the same nullability and the same type arguments, wherever the names are spelled in full or imported. */
function sameKotlinSpelling(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): boolean {
  const pair = readKotlinPair(first, second);
  if (pair === undefined || pair.one.nullable !== pair.other.nullable || pair.one.arguments.length !== pair.other.arguments.length) return false;
  if (typeVariableAt(index, left, splitDims(pair.one.name).base) !== undefined || typeVariableAt(index, right, splitDims(pair.other.name).base) !== undefined) return false;
  if (kotlinClassRelation(index, left, pair.one.name, right, pair.other.name) !== "same") return false;
  const variance = (text: string): string => (text.startsWith("out ") ? "out " : text.startsWith("in ") ? "in " : "");
  return pair.one.arguments.every((argument, at) => {
    const other = pair.other.arguments[at] as string;
    if (argument === "*" || other === "*") return argument === other;
    const prefix = variance(argument);
    return prefix === variance(other) && sameKotlinSpelling(index, left, argument.slice(prefix.length), right, other.slice(prefix.length));
  });
}

/**
 * How two parameter types written in the declarations `left` and `right` relate as the classes a framework matches them by (the erased parameter types): `same` when both are read, each
 * in its own scope, to one class (a name written in full and an import of it are one class); `different` when both are provably two classes (see `kotlinClassRelation` for Kotlin, where
 * a type alias may stand between a name and its class); `maybe` otherwise. A type variable stands for what a subtype gives it, so a pair that has one is never provably two types
 * (`Base<T>.find(T)` is overridden by `Sub.find(String)`).
 */
export function parameterRelation(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): "same" | "different" | "maybe" {
  if (first === UNREADABLE_PARAMETER || second === UNREADABLE_PARAMETER) return "maybe";
  if (sameParameterType(index, left, first, right, second)) return "same";
  if (index.settings.language === "kotlin") {
    const pair = readKotlinPair(first, second);
    if (pair === undefined) return "maybe";
    if (sameKotlinSpelling(index, left, first, right, second)) return "same";
    if (pair.one.nullable !== pair.other.nullable) return "maybe";
    if (typeVariableAt(index, left, splitDims(pair.one.name).base) !== undefined || typeVariableAt(index, right, splitDims(pair.other.name).base) !== undefined) return "maybe";
    return kotlinClassRelation(index, left, pair.one.name, right, pair.other.name) === "different" ? "different" : "maybe";
  }
  if (typeVariableAt(index, left, splitDims(first).base) !== undefined || typeVariableAt(index, right, splitDims(second).base) !== undefined) return "maybe";
  const a = identityWithDims(index, left, first);
  const b = identityWithDims(index, right, second);
  if (a === undefined || b === undefined) return "maybe";
  return spelled(a) === spelled(b) ? "same" : "different";
}

/**
 * True when the parameter type written in the declaration `entry` is provably the platform type `platform`, bound where it is written: `java.lang.Object` (Java), `kotlin.Any?` (Kotlin), or a
 * primitive type. A simple name stands for the platform type only when no type variable, local class, member type, import or type of the package binds it (JLS 6.4.1, 7.5; Kotlin
 * specification, Scopes and identifiers, Packages and imports) and the request is complete (see `canonical`); the same name written in full is the platform type. A name that may be
 * two types is not provably the platform type. A type variable is never one: its erasure is, but a method with a type variable parameter is no override of the method of the root
 * (JLS 8.4.2: the signature must be the erasure of the other).
 */
export function isPlatformParameter(index: SymbolIndex, entry: SymbolEntry, written: string, platform: string): boolean {
  if (written === UNREADABLE_PARAMETER) return false;
  if (PRIMITIVES.has(platform)) return written === platform;
  if (index.settings.language === "kotlin") {
    const type = readKotlinType(written);
    const wanted = readKotlinType(platform);
    if (type === undefined || wanted === undefined || type.nullable !== wanted.nullable || type.arguments.length > 0) return false;
    const identity = identityWithDims(index, entry, type.name);
    return identity === `N:${wanted.name}` || identity === `N:${wanted.name.slice(wanted.name.lastIndexOf(".") + 1)}`;
  }
  if (typeVariableAt(index, entry, written) !== undefined) return false;
  const identity = identityWithDims(index, entry, written);
  return identity === `N:${platform}` || identity === `I:${platform}`;
}

/**
 * True when two parameter types written in the declarations `left` and `right` are provably one type: both are read, in the scope of their
 * own declaration, to the same type with the same array dims (see the header).
 */
export function sameParameterType(index: SymbolIndex, left: SymbolEntry, first: string, right: SymbolEntry, second: string): boolean {
  if (first === UNREADABLE_PARAMETER || second === UNREADABLE_PARAMETER) return false;
  if (index.settings.language === "kotlin") return sameKotlinType(index, left, first, right, second);
  const a = identityWithDims(index, left, first);
  return a !== undefined && a === identityWithDims(index, right, second);
}
