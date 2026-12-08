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

/**
 * Whether the framework discovers a method that carries its test annotation `simple`: JUnit 5 (IsTestMethod, IsTestFactoryMethod, IsTestTemplateMethod) wants a body, no `private`, no `static`, and
 * `void` (a factory: not `void`); JUnit 4 wants `public`, not `static`, `void`, no parameters; TestNG wants `void` and `enabled` not false. `"unknown"` when the return type is not known (a Kotlin
 * expression body without a declared type). Other frameworks give no rule.
 */
export function discovers(framework: string, simple: string, symbol: SymbolDecl, disabled: boolean): boolean | "unknown" {
  if (symbol.bodiless === true) return false;
  switch (framework) {
    case "junit5": {
      if (symbol.access === "private" || symbol.isStatic === true) return false;
      if (simple === "TestFactory") return symbol.inferredReturn === true ? "unknown" : symbol.voidReturn !== true;
      return symbol.inferredReturn === true ? "unknown" : symbol.voidReturn === true;
    }
    case "junit4":
      if (symbol.access !== undefined || symbol.isStatic === true || symbol.arity !== 0) return false;
      return symbol.inferredReturn === true ? "unknown" : symbol.voidReturn === true;
    case "testng":
      if (disabled) return false;
      return symbol.inferredReturn === true ? "unknown" : symbol.voidReturn === true;
    default:
      return true;
  }
}

/** What an annotation name written in the scope of a declaration stands for. */
export type AnnotationTarget =
  /** An annotation type that the request declares. */
  | { readonly kind: "declared"; readonly entry: SymbolEntry }
  /** A type outside the request, with the qualified names it can have (one when an import or a qualified name proves it). */
  | { readonly kind: "external"; readonly names: readonly string[]; readonly proven: boolean };

/**
 * What the annotation written `written` in the declaration `from` stands for: a type of the request (found as a type name is, through the imports, the package and the nested types), a
 * type that an explicit import or a qualified name names, or, when the name is simple and imported by no explicit import, the names that the wildcard imports of the file could give it.
 */
export function resolveAnnotation(index: SymbolIndex, from: SymbolEntry, written: string, imports: readonly ImportDecl[]): AnnotationTarget {
  const bound = index.resolveTypeName(from, written);
  if (bound.kind === "inset") return { kind: "declared", entry: bound.entry };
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
