/**
 * The test annotations of the JVM frameworks and the rules that say whether a method that carries one is a test the framework discovers. The table and the rules serve the readers of
 * both languages (the annotation of a method, and the annotation of a composed annotation declared in the request) and the resolvers that settle what is not in one file.
 */
import type { ImportDecl, RouteAnnotation, SymbolDecl } from "../types.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

export interface TestAnnotation {
  readonly simple: string;
  /** The package that declares the annotation. */
  readonly owner: string;
  readonly framework: string;
}

/** The test annotations this analyzer knows, in the order they win when a wildcard import is ambiguous. */
export const TEST_ANNOTATIONS: readonly TestAnnotation[] = [
  { simple: "Test", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "ParameterizedTest", owner: "org.junit.jupiter.params", framework: "junit5" },
  { simple: "RepeatedTest", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "TestFactory", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "TestTemplate", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "Test", owner: "org.junit", framework: "junit4" },
  { simple: "Test", owner: "org.testng.annotations", framework: "testng" },
];

/** The package of the TestNG annotations: a method that carries one of them is configured by TestNG itself, so a class-level `@Test` does not make it a test. */
export const TESTNG_PACKAGE = "org.testng.annotations";

/** True for a member that is public in the bytecode: one with no access modifier, and a Kotlin `internal` one (it is public there, under a mangled name). */
export function publicInBytecode(symbol: SymbolDecl): boolean {
  return symbol.access === undefined || symbol.access === "internal";
}

/** True for `@Test(enabled = false)` (TestNG does not run the method). */
export function isDisabledTestng(annotation: RouteAnnotation): boolean {
  const enabled = annotation.arguments["enabled"];
  return enabled !== undefined && enabled.length === 1 && enabled[0]?.kind === "name" && enabled[0].value === "false";
}

/** True when `enabled` of a TestNG `@Test` is written and is neither the literal `true` nor the literal `false` (a constant: the method may be off). */
export function isUncertainTestng(annotation: RouteAnnotation): boolean {
  const enabled = annotation.arguments["enabled"];
  return enabled !== undefined && !(enabled.length === 1 && enabled[0]?.kind === "name" && (enabled[0].value === "true" || enabled[0].value === "false"));
}

/** The types a `String[]` is an instance of when it is an array type (`paramType.isInstance(new String[0])`): the element types that make `main(X[])` the entry point TestNG leaves out. */
const STRING_SUPERTYPES: ReadonlySet<string> = new Set([
  "java.lang.String", "java.lang.Object", "java.lang.CharSequence", "java.lang.Comparable", "java.io.Serializable", "java.lang.constant.Constable", "java.lang.constant.ConstantDesc",
]);

/** The simple names of `STRING_SUPERTYPES` that `java.lang` declares: written without an import they name the type of that package. */
const JAVA_LANG_NAMES: ReadonlySet<string> = new Set(["String", "Object", "CharSequence", "Comparable"]);

/** The Java primitive types (an array of one is never a `String[]`). */
const PRIMITIVES: ReadonlySet<string> = new Set(["boolean", "byte", "char", "short", "int", "long", "float", "double"]);

/**
 * The qualified names a type written `written` can stand for in a file that has the `imports`: the name itself when it is qualified, the target of the explicit import that ends in it, otherwise
 * the type of `java.lang` for the names it declares, and otherwise the ones that each wildcard import could give. An empty list means the name is a type of the request (it hides any import and `java.lang`).
 */
export function candidateTypeNames(written: string, imports: readonly ImportDecl[], declaredInRequest: boolean): readonly string[] {
  if (declaredInRequest) return [];
  if (written.includes(".")) return [written];
  if (JAVA_LANG_NAMES.has(written) && !imports.some((decl) => decl.form === "type" && (decl.alias ?? decl.target.slice(decl.target.lastIndexOf(".") + 1)) === written)) return [`java.lang.${written}`];
  const explicit = imports.filter((decl) => decl.form === "type" && (decl.alias ?? decl.target.slice(decl.target.lastIndexOf(".") + 1)) === written);
  if (explicit.length > 0) return explicit.map((decl) => decl.target);
  const names = imports.filter((decl) => decl.form === "wildcard").map((decl) => `${decl.target}.${written}`);
  if (names.length === 0) names.push(`java.lang.${written}`);
  return names;
}

/**
 * Whether TestNG leaves a method out because it is the entry point `main` (`ReflectionHelper.excludingMain`, applied to the methods of every class before a test annotation is looked at, so
 * an `@Test` written on it counts for nothing too): its name is `main`, it is `static` and `void`, and its first parameter is an array that a `String[]` is an instance of (`String[]`,
 * `Object[]`, `CharSequence[]`, `Comparable[]`, `Serializable[]`, `Constable[]`, `ConstantDesc[]`, or a type variable whose bound is one of them or that has none). `"unknown"` when the return type, the parameter
 * types or the names of the types are not told; Kotlin has no `static`, so a member `main` is out only through `@JvmStatic`, whose element type the outline does not keep.
 * `names` gives the qualified names the written type may stand for (`candidateTypeNames`).
 */
export function testngMain(symbol: SymbolDecl, names: (written: string) => readonly string[]): "excluded" | "kept" | "unknown" {
  if (symbol.name !== "main" || symbol.isConstructor === true) return "kept";
  const jvmStatic = (symbol.annotations ?? []).some((annotation) => annotation.name === "JvmStatic" || annotation.name === "kotlin.jvm.JvmStatic");
  if (symbol.isStatic !== true && !jvmStatic) return "kept";
  if (symbol.inferredReturn === true) return "unknown";
  if (symbol.voidReturn !== true) return "kept";
  const first = symbol.parameters?.[0];
  if (symbol.arity === 0) return "kept";
  if (first === undefined || first === "?" || jvmStatic) return "unknown";
  // A type variable of the method erases to its leftmost bound: `<T> void main(T[] a)` takes an `Object[]`.
  let element = first.endsWith("[]") ? first.slice(0, -2) : undefined;
  if (element === undefined || element.endsWith("[]") || PRIMITIVES.has(element)) return "kept";
  const variable = (symbol.typeVariables ?? []).find((candidate) => candidate.name === element);
  if (variable !== undefined) {
    // The leftmost bound is the erasure (`""`: `Object`); a bound that is a type variable or cannot be read leaves the answer open.
    if (variable.bound === "?" || (symbol.typeVariables ?? []).some((other) => other.name === variable.bound)) return "unknown";
    element = variable.bound === "" ? "Object" : variable.bound;
    if (element.endsWith("[]")) return "kept";
  }
  const candidates = names(element);
  if (candidates.length === 0) return "kept";
  const inside = candidates.filter((name) => STRING_SUPERTYPES.has(name)).length;
  return inside === candidates.length ? "excluded" : inside === 0 ? "kept" : "unknown";
}

/**
 * Whether the framework discovers a method that carries its test annotation `simple`: JUnit 5 (IsTestMethod, IsTestFactoryMethod, IsTestTemplateMethod) wants a body, no `private`, no `static`, and
 * `void` (a factory: not `void`); JUnit 4 wants `public`, not `static`, `void`, no parameters; TestNG wants `void`, `enabled` not false, and a method that is not the entry point `main` (`testngMain`). `"unknown"` when the return type is not known (a Kotlin
 * expression body without a declared type). Other frameworks give no rule.
 */
export function discovers(framework: string, simple: string, symbol: SymbolDecl, disabled: boolean, names: (written: string) => readonly string[] = () => []): boolean | "unknown" {
  if (symbol.bodiless === true) return false;
  switch (framework) {
    case "junit5": {
      // A synthetic function (`@JvmSynthetic`) and an inline function with a reified type parameter are not among the methods JUnit scans (`jvmMethod`).
      if (symbol.access === "private" || symbol.isStatic === true || symbol.jvmMethod === "absent") return false;
      if (simple === "TestFactory") return symbol.inferredReturn === true ? "unknown" : symbol.voidReturn !== true;
      return symbol.inferredReturn === true ? "unknown" : symbol.voidReturn === true;
    }
    case "junit4":
      // A Kotlin `internal` function is public in the bytecode (under a mangled name), so JUnit 4 runs it.
      if (!publicInBytecode(symbol) || symbol.isStatic === true || symbol.arity !== 0 || symbol.jvmMethod === "absent") return false;
      return symbol.inferredReturn === true ? "unknown" : symbol.voidReturn === true;
    case "testng": {
      if (disabled) return false;
      // A `suspend` function returns a value on the JVM (`Object`), and TestNG leaves out a test that returns one (`allow-return-values` is off).
      if (symbol.suspend === true) return false;
      // The entry point `main` is not among the methods TestNG looks at, whatever it carries (`excludingMain`).
      const main = testngMain(symbol, names);
      if (main === "excluded") return false;
      // A method that carries `@Test` itself is run by TestNG whether it is synthetic or an inline function with a reified type parameter (a class-level `@Test` leaves those out, `classMethods`); a `@JvmName` renames it.
      if (symbol.inferredReturn === true || main === "unknown") return "unknown";
      if (symbol.voidReturn !== true) return false;
      return symbol.jvmMethod === undefined ? true : "unknown";
    }
    case "kotlin-test": {
      // `kotlin.test.Test` is JUnit 5's, JUnit 4's or TestNG's by the classpath. The answer is `true` only when every engine's answer is `true`, `false` only when every one is `false`, and `unknown` otherwise: a
      // method that only some run (a `protected` or `private` one, one that takes a parameter, a synthetic or reified one that TestNG runs) is a guess, and so is one whose return type is not read (an
      // expression body without a declared type: each engine's answer is `unknown`, and three unknowns are not a `true`).
      const answers = [discovers("junit5", simple, symbol, false, names), discovers("junit4", simple, symbol, false, names), discovers("testng", simple, symbol, false, names)];
      return answers.every((answer) => answer === true) ? true : answers.every((answer) => answer === false) ? false : "unknown";
    }
    default:
      return true;
  }
}

/** What an annotation name written in the scope of a declaration stands for. */
export type AnnotationTarget =
  /** An annotation type that the request declares. */
  | {
      readonly kind: "declared";
      readonly entry: SymbolEntry;
      readonly byWildcard?: true;
      readonly ambiguous?: true;
      readonly open?: true;
    }
  /** A type outside the request, with the qualified names it can have (one when an import or a qualified name proves it). */
  | { readonly kind: "external"; readonly names: readonly string[]; readonly proven: boolean };

/**
 * What the annotation written `written` in the declaration `from` stands for: a type of the request (found as a type name is, through the imports, the package and the nested types), a
 * type that an explicit import or a qualified name names, or, when the name is simple and imported by no explicit import, the names that the wildcard imports of the file could give it.
 */
export function resolveAnnotation(index: SymbolIndex, from: SymbolEntry, written: string, imports: readonly ImportDecl[]): AnnotationTarget {
  const bound = index.resolveTypeName(from, written);
  if (bound.kind === "inset") {
    return {
      kind: "declared",
      entry: bound.entry,
      ...(bound.byWildcard === true ? { byWildcard: true as const } : {}),
      ...(bound.others.length > 0 ? { ambiguous: true as const } : {}),
      ...(bound.open === true ? { open: true as const } : {}),
    };
  }
  const separator = index.settings.separator;
  if (bound.established || written.includes(separator)) return { kind: "external", names: [bound.name], proven: true };
  const names = imports.filter((decl) => decl.form === "wildcard").map((decl) => `${decl.target}${separator}${written}`);
  return { kind: "external", names, proven: false };
}

/** The test annotation that the qualified name `name` is, if it is one. */
export function testAnnotationNamed(name: string): TestAnnotation | undefined {
  const at = name.lastIndexOf(".");
  const simple = name.slice(at + 1);
  const owner = at < 0 ? "" : name.slice(0, at);
  return TEST_ANNOTATIONS.find((entry) => entry.simple === simple && entry.owner === owner);
}
