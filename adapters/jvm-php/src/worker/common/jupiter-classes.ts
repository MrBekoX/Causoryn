/**
 * Whether JUnit Jupiter runs a concrete class as a test class (junit-jupiter-engine `TestClassPredicates` and `ClassSelectorResolver`). A class that inherits a test from an abstract class or an
 * interface runs it only when Jupiter accepts the class itself:
 *  - a top-level class, or a static member class that is not `private`, is a standalone test class (`isValidStandaloneTestClass`: not private, not local, not inner, not anonymous);
 *  - an inner (non-static) member class is run only when it is annotated `@Nested` (`validateNestedTestClass`: not private, inner), and then only through an enclosing class that Jupiter runs;
 *  - a local class, an anonymous class and a `private` member class are never run (`must not be private`, `must not be a local class`, `must not be an inner class unless annotated with @Nested`).
 * Kotlin has the same shapes: a nested class is static, an `inner` class is not, a `private` class at the top level is package-private in the bytecode.
 * A `@Nested` class that an abstract class declares is run through each concrete class that runs and inherits the abstract one: the nested classes of a test class are looked for in its superclasses and
 * interfaces as well (`ReflectionUtils.visitAllNestedClasses`, which `ClassSelectorResolver` calls through `findNestedClasses`), and an abstract class is no test class itself (`isValidStandaloneTestClass`).
 */
import { UNREAD_ANNOTATION } from "./annotation-evidence.js";
import type { ConcreteSubtypes } from "./concrete-subtypes.js";
import type { Hierarchy } from "./hierarchy.js";
import { resolveAnnotation } from "./test-annotations.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

const NESTED = "org.junit.jupiter.api.Nested";

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** Most enclosing types looked at. */
const MAX_ENCLOSING = 32;

/** Whether the annotations of the class `entry` prove `@Nested`: `yes`, `no`, or `maybe` (a name that may be it, a composed annotation type that mentions it, annotations that were not read). */
function nestedOf(index: SymbolIndex, entry: SymbolEntry): "yes" | "maybe" | "no" {
  let answer: "maybe" | "no" = "no";
  for (const annotation of entry.symbol.annotations ?? []) {
    if (annotation.name === UNREAD_ANNOTATION) {
      answer = "maybe";
      continue;
    }
    const target = resolveAnnotation(index, entry, annotation.name, entry.file.imports);
    if (target.kind === "declared") {
      // A composed annotation type that is annotated `@Nested` makes the class one.
      if ((target.entry.symbol.annotations ?? []).some((meta) => lastSegment(meta.name) === "Nested" || meta.name === UNREAD_ANNOTATION)) answer = "maybe";
      continue;
    }
    // A wildcard import of the Jupiter package gives the name its meaning, as in `matchAnnotation`: another package that is imported on demand declares no `Nested` that the code could mean (two would not compile).
    if (target.names.includes(NESTED)) return "yes";
  }
  return answer;
}

/** True for a test that Jupiter may run, proven by its annotation: JUnit 5's own, and `kotlin.test.Test`, which is JUnit 5's under `kotlin-test-junit5` (and JUnit 4's or TestNG's under the other bindings). */
export function runsOnJupiter(test: { readonly framework: string; readonly classification: string }): boolean {
  return test.classification === "verified" && (test.framework === "junit5" || test.framework === "kotlin-test");
}

/**
 * `maybe` for a Kotlin class that does not have exactly one public constructor without parameters (`SymbolDecl.constructorShape`), `yes` otherwise. JUnit 4 (`BlockJUnit4ClassRunner.validateOnlyOneConstructor` and
 * `validateZeroArgConstructor`) rejects such a class, and TestNG instantiates only a constructor without parameters (or one that `@Parameters` or `@Factory` feeds), while Jupiter resolves the parameters of
 * a constructor and runs the class: the engines disagree, so a `kotlin.test` test of the class (the annotation of any of them) is a guess. A test that names JUnit 4 or TestNG itself is left alone: a class that
 * `@RunWith(Parameterized::class)` or a `@Factory` feeds takes constructor parameters legitimately. Java classes carry no such mark.
 */
function instantiable(entry: SymbolEntry): "yes" | "maybe" {
  return entry.symbol.constructorShape === "other" ? "maybe" : "yes";
}

/**
 * `maybe` when JUnit 4 may reject the class `entry` as a whole: it, or a superclass of it in the request, declares a `kotlin.test` `@Test` method that JUnit 4 does not accept (`SymbolDecl.junit4Rejects`;
 * `TestClass` collects the `@Test` methods of every superclass and `validateTestMethods` fails the class on one). Only a `kotlin.test` test, which may be JUnit 4's, depends on it.
 */
export function rejectedByJunit4(hierarchy: Hierarchy, entry: SymbolEntry): "yes" | "maybe" {
  return entry.symbol.junit4Rejects === true || hierarchy.superclassesOf(entry).some((above) => above.symbol.junit4Rejects === true) ? "maybe" : "yes";
}

/** What `jupiterRuns` may use besides the class. */
export interface JupiterContext {
  /** The concrete subtypes of the request: with them a `@Nested` class of an abstract class is run when a concrete subclass is. Without them the answer for such a class is `maybe`. */
  readonly subtypes?: ConcreteSubtypes;
  /**
   * True when the engine that runs the test is not known (`kotlin.test.Test` is JUnit 5's, JUnit 4's or TestNG's, by the classpath): `@Nested` is Jupiter's alone, so a class that runs only as a `@Nested` one
   * is `maybe`. A class that Jupiter never runs may still be run by another engine (`otherEngines`), so it is `maybe` too, and `no` only when none does. A class that Jupiter runs and TestNG does not
   * reach (`outsideTestng`) is `maybe` as well: one of the engines runs the test and another does not.
   */
  readonly anyEngine?: boolean;
}

/** `yes` when a concrete class that Jupiter runs inherits the `@Nested` class `entry` of its abstract or interface outer class `outer`; `maybe` when none is found or one is not sure. */
function throughSubclass(index: SymbolIndex, entry: SymbolEntry, outer: SymbolEntry, context: JupiterContext, depth: number): "yes" | "maybe" {
  const subtypes = context.subtypes;
  if (subtypes === undefined || subtypes.unknown || index.settings.incomplete) return "maybe";
  for (const candidate of subtypes.below(outer)) {
    // A member class of the subclass that has the name of the nested class stands next to it (two classes of one name in one test class): not read.
    const hidden = candidate.file.symbols.some((symbol) => symbol.parent === candidate.symbol.qualifiedName && symbol.name === entry.symbol.name && (symbol.kind === "Class" || symbol.kind === "Interface"));
    if (hidden) continue;
    if (!index.budget.charge()) return "maybe";
    if (jupiterRuns(index, candidate, context, depth + 1) === "yes") return "yes";
  }
  return "maybe";
}

/**
 * `maybe` when an engine other than Jupiter may run the class `entry` that Jupiter does not, `no` when none does. Measured with TestNG 7.12.0 and JUnit 4.13 (vintage) on the oracle's classes: TestNG runs a
 * member class that is public in the bytecode, an `inner` one included (with its enclosing instance), as well as a class at the top level; JUnit 4 runs a public static class inside a `private` one and a
 * local class. No engine runs a `private` member class, an annotation type, and none reaches an `inner` class that a class none of them runs holds.
 */
function otherEngines(index: SymbolIndex, entry: SymbolEntry, depth: number): "maybe" | "no" {
  const symbol = entry.symbol;
  if (symbol.annotationType === true) return "no";
  if (symbol.visible !== undefined || symbol.local === true || symbol.parent === undefined) return "maybe";
  if (symbol.access === "private") return "no";
  if (symbol.instanceMember !== true && symbol.inner !== true) return "maybe";
  const outer = index.entryOf(entry.file.path, symbol.parent);
  return outer === undefined || depth >= MAX_ENCLOSING ? "maybe" : otherEngines(index, outer, depth + 1);
}

/**
 * Whether TestNG does not reach the member class `entry`, which JUnit 5 and JUnit 4 do. TestNG starts from the classes it is given (a class that is not abstract and not an interface, at the top level) and
 * reaches a member class through a class it runs, which lists the member classes that are public in the bytecode (`Class.getClasses`): a member class that is `private` or `protected`, or has such a class
 * around it, is not reached, and neither is any class under a top-level class that is abstract, sealed or an interface (it is never given). An abstract class in the middle of the chain is no obstacle.
 * Measured with TestNG 7.12.0 on the oracle's classes: the nested subclasses of an abstract or sealed top-level class and the member classes of a top-level interface run under JUnit 5 and JUnit 4 and under
 * no test of TestNG, while a member class under an abstract member class of a concrete class runs under all of them.
 */
function outsideTestng(index: SymbolIndex, entry: SymbolEntry, context: JupiterContext, depth: number): boolean {
  if (entry.symbol.parent !== undefined && entry.symbol.access === "protected") return true;
  const outer = entry.symbol.parent === undefined ? undefined : index.entryOf(entry.file.path, entry.symbol.parent);
  if (outer === undefined || depth >= MAX_ENCLOSING) return false;
  if (outer.symbol.parent === undefined) return outer.symbol.kind === "Interface" || (outer.symbol.abstractType === true && !hasTopLevelSubclass(outer, context));
  return outer.symbol.access === "private" || outsideTestng(index, outer, context, depth + 1);
}

/**
 * True when a concrete class at the top level of the request extends the abstract or sealed class `outer`. TestNG runs that class, and `Class.getClasses` of it lists the public member classes it inherits from
 * its superclasses, so the member classes of `outer` are reached through it (measured with TestNG 7.12.0: the nested subclasses of an abstract or sealed class run when a top-level class, an `object` or a
 * `private` one, extends it, directly or through other abstract classes; none runs when only abstract classes extend it, or when the subclass is itself nested; an interface passes none of its member classes on).
 */
function hasTopLevelSubclass(outer: SymbolEntry, context: JupiterContext): boolean {
  return context.subtypes?.below(outer).some((candidate) => candidate.symbol.parent === undefined && candidate.symbol.visible === undefined && candidate.symbol.local !== true) === true;
}

/** `yes` when Jupiter runs the concrete class `entry` as a test class, `no` when it never does, `maybe` when that rests on something that is not read (or, with `anyEngine`, when another engine may run it). */
export function jupiterRuns(index: SymbolIndex, entry: SymbolEntry, context: JupiterContext = {}, depth = 0): "yes" | "maybe" | "no" {
  const answer = jupiterOnly(index, entry, context, depth);
  if (context.anyEngine !== true) return answer;
  // An `object` is run by Jupiter and by TestNG, and not by JUnit 4 (a test class needs a public constructor): with the engine open, a class that Jupiter runs may not be run. The same holds for a class
  // that does not have exactly one public constructor without parameters (`instantiable`).
  if (answer === "yes" && (entry.symbol.singleton === true || instantiable(entry) === "maybe")) return "maybe";
  return answer === "no" ? otherEngines(index, entry, depth) : answer;
}

function jupiterOnly(index: SymbolIndex, entry: SymbolEntry, context: JupiterContext, depth: number): "yes" | "maybe" | "no" {
  const symbol = entry.symbol;
  if (symbol.visible !== undefined || symbol.local === true || symbol.annotationType === true) return "no";
  if (symbol.parent === undefined) return "yes";
  if (symbol.access === "private") return "no";
  if (symbol.instanceMember !== true && symbol.inner !== true) return context.anyEngine === true && outsideTestng(index, entry, context, depth) ? "maybe" : "yes";
  // An inner class is run only as a `@Nested` class, through an enclosing class that Jupiter runs as well.
  const nested = nestedOf(index, entry);
  if (nested === "no") return "no";
  const outer = index.entryOf(entry.file.path, symbol.parent);
  if (outer === undefined || depth >= MAX_ENCLOSING) return "maybe";
  const around = jupiterOnly(index, outer, context, depth + 1);
  if (around === "no") return "no";
  if (nested !== "yes" || around !== "yes" || context.anyEngine === true) return "maybe";
  return outer.symbol.abstractType === true || outer.symbol.kind === "Interface" ? throughSubclass(index, entry, outer, context, depth) : "yes";
}
