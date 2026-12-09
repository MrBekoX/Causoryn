/**
 * Kotlin functions whose JVM method is not the one the source says. A test framework reads the compiled method (`Method.getName`), so it registers a Kotlin test under the JVM name, and the source
 * name is only a guess of it (Kotlin documentation, "Calling Kotlin from Java"; the bytecode of the oracle's classes agrees with each rule below):
 *  - an `internal` function is compiled as `name$module`; the module name is not in the source (`$main` under a bare compiler, the name of the Gradle or Maven module otherwise). `@PublishedApi`
 *    makes an `internal` function part of the public API, and it keeps its name. An `override` that writes no visibility takes the visibility of the member it overrides (documentation, "Visibility
 *    modifiers", class members), so the override of an `internal` member is `internal` too; `inheritedAccess` follows the overridden members up to the first one that writes a visibility;
 *  - `@JvmName("x")` names the method `x`;
 *  - a function that takes a value class (or has one as the receiver of an extension) is compiled as `name-hash`, whatever the value class is declared over: the hash comes from the signature. A type
 *    argument (`List<Id>`) and the function types are erased and do not count; `kotlin.Result` is a value class that the compiler does not mangle for, which no source rule explains, so it is left open.
 *    A type of the JDK is never one (`java.time.Duration` is not `kotlin.time.Duration`); a type that the request cannot see may be, which is a possibility (`possible`), not a fact;
 *  - a `@JvmStatic` function is a static method (of the object, or of the class around a companion object), which JUnit does not run as a test;
 *  - a member of a value class is a static method `name-impl`;
 *  - an extension function is a method of its plain name that takes the receiver as its first parameter, so the framework reports it under that name, and the node of the test carries the receiver.
 * `jvmNameOf` answers for one test; the answer is only a doubt (the test is kept, as `heuristic`), never a name.
 */
import type { OutlineFile, SymbolDecl, TestDecl } from "../types.js";
import type { Ambiguity } from "../facts.js";
import type { Hierarchy } from "./hierarchy.js";
import { signatureRelation } from "./overloads.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

type JvmName = NonNullable<TestDecl["jvmName"]>;

/** Why each kind of difference makes a test a guess; the text names the JVM name that the framework registers. */
const REASONS: Readonly<Record<JvmName, string>> = {
  module:
    "the JVM name of a Kotlin `internal` function (written, or taken from the member it overrides) is `name$module` (the module name is not in the source), and the framework registers the test under that name, not under the source name",
  renamed: "the JVM name of this Kotlin function is set by `@JvmName` and differs from its source name, and the framework registers the test under the JVM name",
  hash: "the JVM name of a Kotlin function that takes a value class (or is an extension of one) is `name-hash`, and the framework registers the test under that name, not under the source name",
  static: "the JVM method of a Kotlin `@JvmStatic` function is static (on the object, or on the class around a companion object), which JUnit does not run as a test and TestNG registers under the class itself",
  extension:
    "the JVM method of a Kotlin extension function has its plain name, and the framework registers the test under it, while this test is named with the receiver type of the extension",
  owner: "the JVM methods of a Kotlin value class are static methods named `name-impl`, which a test framework does not register under the source name",
  possible:
    "this Kotlin function may take a value class (a parameter has a type that the request cannot see), and the JVM name of a function that takes one is `name-hash`, which the framework registers instead of the source name",
  inherited:
    "a Kotlin `override` that writes no visibility takes the visibility of the member it overrides, which is not found in the request or is `protected`; the JVM name of an `internal` member is `name$module`, so the framework may register this test under another name, or not run it",
};

/** The reason that a test with `jvmName` is a guess. */
export function jvmNameReason(name: JvmName): string {
  return REASONS[name];
}

/** The ambiguity that a test with `jvmName` shows on its CONTAINS edge, or `undefined` for a test without one. */
export function jvmNameDoubt(test: TestDecl): Ambiguity | undefined {
  return test.jvmName === undefined ? undefined : { candidates: [test.qualifiedName], reason: REASONS[test.jvmName] };
}

/** The simple names of the standard value classes that the compiler mangles a function for (`kotlin.UInt`, `ULong`, `UByte`, `UShort`, their arrays, and `kotlin.time.Duration`). */
const STDLIB_VALUE_CLASSES: ReadonlySet<string> = new Set(["UInt", "ULong", "UByte", "UShort", "UIntArray", "ULongArray", "UByteArray", "UShortArray", "Duration"]);

/** The prefixes of packages that declare no value class (the JDK, and the test frameworks). */
const PLAIN_PACKAGES: readonly string[] = ["java.", "javax.", "org.junit.", "org.testng.", "kotlin.collections.", "kotlin.io.", "kotlin.text.", "kotlin.sequences.", "kotlin.reflect.", "kotlin.jvm."];

/** Whether the annotation names (written, possibly qualified) include `simple`. */
function hasAnnotation(symbol: SymbolDecl, simple: string): boolean {
  return (symbol.annotations ?? []).some((annotation) => annotation.name === simple || annotation.name.endsWith(`.${simple}`));
}

/** The head of a written type: nullability, type arguments and a qualified prefix that is not part of the name are removed (`a.B<C>?` is `a.B`). */
function headOf(text: string): string {
  const open = text.indexOf("<");
  return (open < 0 ? text : text.slice(0, open)).replace(/\?+$/u, "").trim();
}

/** Whether every wildcard import of the file names a package that declares no value class. */
function plainWildcards(file: OutlineFile): boolean {
  return file.imports.every((decl) => decl.form !== "wildcard" || PLAIN_PACKAGES.some((prefix) => `${decl.target}.`.startsWith(prefix)) || decl.target === "kotlin" || decl.target === "kotlin.annotation");
}

/** True when the qualified name is one of the standard value classes (`kotlin.UInt`, `kotlin.time.Duration`, ...). */
function isStdlibValueClass(qualified: string): boolean {
  const simple = qualified.slice(qualified.lastIndexOf(".") + 1);
  return STDLIB_VALUE_CLASSES.has(simple) && qualified === (simple === "Duration" ? "kotlin.time.Duration" : `kotlin.${simple}`);
}

/** The package that a bare `Duration` is imported from: `kotlin.time` or `java.time` when an import on demand names it (the file would not compile with both), otherwise `undefined`. */
function durationPackage(file: OutlineFile): "kotlin.time" | "java.time" | undefined {
  const targets = file.imports.filter((decl) => decl.form === "wildcard").map((decl) => decl.target);
  return targets.includes("kotlin.time") ? "kotlin.time" : targets.includes("java.time") ? "java.time" : undefined;
}

/**
 * `hash` for a type that is a value class, `maybe` when that cannot be told from the request, `no` otherwise. A name that an import or a qualified name settles is judged by the type it names, not by
 * its simple name: `java.time.Duration` is a class of the JDK, `kotlin.time.Duration` is the value class. A type outside the request that is neither the JDK's nor the standard library's may be one.
 */
function valueClassOf(index: SymbolIndex, entry: SymbolEntry, text: string): "hash" | "maybe" | "no" {
  if (text === "?") return "maybe";
  const head = headOf(text);
  if (head === "") return "maybe";
  if ([...(entry.symbol.typeVariables ?? []), ...(entry.symbol.enclosingVariables ?? [])].some((variable) => variable.name === head)) return "no";
  const simple = head.slice(head.lastIndexOf(".") + 1);
  const bound = index.resolveTypeName(entry, head);
  if (bound.kind === "inset") {
    if (bound.open === true || bound.others.length > 0) return "maybe";
    return bound.entry.symbol.valueClass === true ? "hash" : "no";
  }
  if (bound.unfollowed === true) return "maybe";
  if (bound.established || head.includes(".")) {
    if (isStdlibValueClass(bound.name)) return "hash";
    if (bound.name === "kotlin.Result") return "maybe";
    return bound.name.startsWith("kotlin.") || PLAIN_PACKAGES.some((prefix) => bound.name.startsWith(prefix)) ? "no" : "maybe";
  }
  if (simple === "Result") return "maybe";
  // A name that no import names and the request does not declare: a type of the default imports (the unsigned types), of a package that an import on demand brings in, or one that the request cannot see.
  if (simple === "Duration") {
    const from = durationPackage(entry.file);
    return from === "kotlin.time" ? "hash" : from === "java.time" ? "no" : "maybe";
  }
  if (STDLIB_VALUE_CLASSES.has(simple)) return plainWildcards(entry.file) ? "hash" : "maybe";
  return !index.settings.incomplete && plainWildcards(entry.file) ? "no" : "maybe";
}

type Inherited = "public" | "internal" | "protected" | "unknown";

/** Most `override` declarations followed from one test to the member that writes a visibility. */
const MAX_OVERRIDE_DEPTH = 32;

/**
 * The visibility that the `override` function `method`, which writes none, takes from the member it overrides (documentation, "Visibility modifiers", class members: "If you override a protected or an
 * internal member and do not specify the visibility explicitly, the overriding member will also have the same visibility as the original"). The overridden members are the declarations of the same name and
 * parameter types in the nearest supertypes of the request that declare one; one that writes no visibility is an override itself and is followed in turn. `unknown` when a member that may be the one
 * cannot be compared (parameter types that are not provably the same), when the candidates disagree, or when none is found and a supertype lies outside the request (a library type has no `internal`
 * member to override, but a type of the same module that the request does not hold has).
 */
function inheritedAccess(index: SymbolIndex, hierarchy: Hierarchy, method: SymbolEntry, depth = 0): Inherited {
  const owner = method.symbol.parent === undefined ? undefined : index.entryOf(method.file.path, method.symbol.parent);
  if (owner === undefined || method.symbol.receiver !== undefined || depth > MAX_OVERRIDE_DEPTH) return "unknown";
  const found = new Set<Inherited>();
  let open = false;
  const seen = new Set<string>([entryKey(owner)]);
  const queue: SymbolEntry[] = [owner];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (!index.budget.charge()) return "unknown";
    const above = hierarchy.supertypesOf(next);
    if (above.external.length > 0 || above.unknownParent || above.unknownInterface || above.unknownTrait || above.cut || above.ambiguous) open = true;
    for (const type of above.inset) {
      const key = entryKey(type);
      if (seen.has(key)) continue;
      seen.add(key);
      let declared = false;
      for (const member of index.membersOf(type.symbol.qualifiedName, method.symbol.name)) {
        const symbol = member.symbol;
        if (symbol.kind !== "Method" || symbol.isConstructor === true || symbol.receiver !== undefined || symbol.isStatic === true || symbol.access === "private") continue;
        if (symbol.arity !== undefined && method.symbol.arity !== undefined && symbol.arity !== method.symbol.arity) continue;
        const relation = signatureRelation(index, method, member);
        if (relation === "different") continue;
        if (relation === "maybe") return "unknown";
        declared = true;
        found.add(symbol.access === "internal" ? "internal" : symbol.access === "protected" ? "protected" : symbol.inheritsAccess === true ? inheritedAccess(index, hierarchy, member, depth + 1) : "public");
      }
      // A type that declares the member hides what is above it; one that does not passes the question on.
      if (!declared) queue.push(type);
    }
  }
  const only = found.size === 1 ? [...found][0] : undefined;
  return only ?? (found.size === 0 && !open ? "public" : "unknown");
}

/**
 * The access that the JVM method of `method` has, for a reader that asks whether a framework sees a public method: `public` (no visibility written, an `internal` one under `@PublishedApi`, or an
 * `override` that takes `public`), `internal` (public in the bytecode, under the name `name$module`), `closed` (`protected`, `private` or package-private: a framework that wants a public method leaves
 * it out) and `unknown` (an `override` that writes none and whose overridden member is not found in the request, or cannot be compared: `inheritedAccess`).
 */
export function bytecodeAccess(index: SymbolIndex, hierarchy: Hierarchy, method: SymbolEntry): "public" | "internal" | "closed" | "unknown" {
  const symbol = method.symbol;
  if (symbol.access === "private" || symbol.access === "protected" || symbol.access === "package") return "closed";
  const published = hasAnnotation(symbol, "PublishedApi");
  if (symbol.access === "internal") return published ? "public" : "internal";
  if (symbol.inheritsAccess !== true || published) return "public";
  const taken = inheritedAccess(index, hierarchy, method);
  return taken === "protected" ? "closed" : taken;
}

/** The methods of each file by qualified name, built on the first question about the file. */
const METHODS = new WeakMap<OutlineFile, Map<string, SymbolDecl[]>>();

/** The methods of the file that declare `test` (several only for overloads of one name, told apart by their first line). */
function methodsOf(file: OutlineFile, test: TestDecl): readonly SymbolDecl[] {
  let table = METHODS.get(file);
  if (table === undefined) {
    table = new Map();
    for (const symbol of file.symbols) {
      if (symbol.kind !== "Method" || symbol.isConstructor === true) continue;
      const list = table.get(symbol.qualifiedName);
      if (list === undefined) table.set(symbol.qualifiedName, [symbol]);
      else list.push(symbol);
    }
    METHODS.set(file, table);
  }
  const named = table.get(test.qualifiedName) ?? [];
  const same = named.filter((symbol) => symbol.span.startLine === test.span.startLine);
  return same.length > 0 ? same : named;
}

/**
 * How the JVM method of the Kotlin test `test` differs from its source name, or `undefined` when it does not (or the method is not found). When several differ, the first of this order is told:
 * `renamed`, `module`, `inherited`, `hash`, `extension`, `static`, `owner`, `possible`.
 */
export function jvmNameOf(index: SymbolIndex, hierarchy: Hierarchy, file: OutlineFile, test: TestDecl): JvmName | undefined {
  if (index.settings.language !== "kotlin") return undefined;
  for (const symbol of methodsOf(file, test)) {
    if (symbol.jvmMethod === "renamed") return "renamed";
    const published = hasAnnotation(symbol, "PublishedApi");
    if (symbol.access === "internal" && !published) return "module";
    const own: SymbolEntry = { symbol, file };
    if (symbol.inheritsAccess === true && !published) {
      const taken = inheritedAccess(index, hierarchy, own);
      if (taken === "internal") return "module";
      // A `protected` member keeps its name, and JUnit 5 and TestNG run it; JUnit 4 does not, so a test of an annotation that may stand for JUnit 4 is a guess (a member that writes `protected` is settled by `discovers`).
      if (taken === "unknown" || (taken === "protected" && test.framework !== "junit5" && test.framework !== "testng")) return "inherited";
    }
    const types = [...(symbol.parameters ?? []), ...(symbol.receiver === undefined ? [] : [symbol.receiver])];
    const values = types.map((text) => valueClassOf(index, own, text));
    if (values.includes("hash")) return "hash";
    if (symbol.receiver !== undefined) return "extension";
    if (hasAnnotation(symbol, "JvmStatic")) return "static";
    const owner = symbol.parent === undefined ? undefined : index.entryOf(file.path, symbol.parent);
    if (owner?.symbol.valueClass === true) return "owner";
    if (values.includes("maybe")) return "possible";
  }
  return undefined;
}
