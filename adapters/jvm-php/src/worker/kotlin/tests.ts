/**
 * Tests. A method with a JUnit, TestNG or kotlin.test annotation is a test that replaces the method;
 * the annotation is `verified` when an import (or a qualified name) proves it and `heuristic` when
 * only the simple name is known. A Kotest spec class (`StringSpec`, `FunSpec`, `DescribeSpec`,
 * `BehaviorSpec`, ...) declares its tests as string-keyed builders inside its constructor lambda or
 * an `init` block; the contexts (`describe`, `context`, `given`, `when`) form the suite path and a
 * test is named `Suite > name`. A builder only counts when the class reaches a spec supertype, which
 * the shared resolvers check through the request.
 */
import { discovers, isDisabledTestng, isUncertainTestng } from "../common/test-annotations.js";
import type { SymbolDecl, TestDecl, TreeNodeLike } from "../types.js";
import { UNREAD_ANNOTATION } from "../common/annotation-evidence.js";
import type { AnnotationInfo } from "./annotations.js";
import { literalText, routeAnnotations } from "./annotations.js";
import { explicitImport, importedFrom, isQualified, lastSegment } from "./imports.js";
import type { KotlinState, PendingLambda, TypeScope } from "./state.js";
import { endLine, kidOfType, kids, startLine } from "./shapes.js";

interface KnownAnnotation {
  readonly fqn: string;
  readonly framework: string;
}

const KNOWN_ANNOTATIONS: readonly KnownAnnotation[] = [
  { fqn: "org.junit.jupiter.api.Test", framework: "junit5" },
  { fqn: "org.junit.jupiter.api.RepeatedTest", framework: "junit5" },
  { fqn: "org.junit.jupiter.api.TestFactory", framework: "junit5" },
  { fqn: "org.junit.jupiter.api.TestTemplate", framework: "junit5" },
  { fqn: "org.junit.jupiter.params.ParameterizedTest", framework: "junit5" },
  { fqn: "org.junit.Test", framework: "junit4" },
  { fqn: "org.testng.annotations.Test", framework: "testng" },
  { fqn: "kotlin.test.Test", framework: "kotlin-test" },
];

const SIMPLE_NAMES: ReadonlySet<string> = new Set(["Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate"]);

/** Kotest spec styles and the package that declares them. */
const KOTEST_PACKAGE = "io.kotest.core.spec.style";
const SPEC_STYLES: readonly string[] = [
  "StringSpec",
  "FunSpec",
  "DescribeSpec",
  "BehaviorSpec",
  "ShouldSpec",
  "FreeSpec",
  "WordSpec",
  "FeatureSpec",
  "ExpectSpec",
  "AnnotationSpec",
];
const SPEC_BASE_NAMES: readonly string[] = [...SPEC_STYLES.map((style) => `${KOTEST_PACKAGE}.${style}`), ...SPEC_STYLES];
const SPEC_STYLE_SET: ReadonlySet<string> = new Set(SPEC_STYLES);

/**
 * Builders that open a suite and builders that are tests. BehaviorSpec declares each of `given`,
 * `when`, `then`, `and` and `context` in a capitalised form as well (`Given`, `When`, `Then`, `And`,
 * `Context`), so that `when` needs no backticks; both spellings, with their `x` variants, count.
 */
const CONTAINERS: ReadonlySet<string> = new Set([
  "describe", "context", "given", "when", "and", "feature",
  "xdescribe", "xcontext", "xgiven", "xwhen", "xand", "xfeature",
  "Context", "Given", "When", "And",
  "xContext", "xGiven", "xWhen", "xAnd",
]);
const LEAVES: ReadonlySet<string> = new Set([
  "test", "it", "should", "then", "scenario", "expect",
  "xtest", "xit", "xshould", "xthen", "xscenario", "xexpect",
  "Then", "xThen",
]);
/** Infix words that open a suite in `WordSpec` (`"x" should { }`). */
const INFIX_CONTAINERS: ReadonlySet<string> = new Set(["should", "When", "when"]);

/** The framework and evidence of a test annotation, or `undefined` when it is not one. */
export function classifyAnnotation(
  state: KotlinState,
  type: TypeScope,
  annotation: AnnotationInfo,
): { readonly framework: string; readonly classification: "verified" | "heuristic"; readonly spec: boolean; readonly head?: string } | undefined {
  const written = annotation.name;
  const known = (fqn: string): KnownAnnotation | undefined => KNOWN_ANNOTATIONS.find((item) => item.fqn === fqn);
  if (isQualified(written)) {
    if (written === `${KOTEST_PACKAGE}.AnnotationSpec.Test`) {
      return { framework: "kotest", classification: "verified", spec: true, head: "io" };
    }
    if (written === "AnnotationSpec.Test") {
      const proven = importedFrom(state.imports, "AnnotationSpec", [KOTEST_PACKAGE]);
      return { framework: "kotest", classification: proven ? "verified" : "heuristic", spec: true };
    }
    const found = known(written);
    return found === undefined ? undefined : { framework: found.framework, classification: "verified", spec: false, head: written.slice(0, written.indexOf(".")) };
  }
  const explicit = explicitImport(state.imports, written);
  if (explicit !== undefined) {
    const found = known(explicit.target);
    return found === undefined ? undefined : { framework: found.framework, classification: "verified", spec: false };
  }
  const wildcard = KNOWN_ANNOTATIONS.filter(
    (item) => lastSegment(item.fqn) === written && state.imports.some((decl) => decl.form === "wildcard" && item.fqn === `${decl.target}.${written}`),
  );
  if (wildcard[0] !== undefined) return { framework: wildcard[0].framework, classification: "verified", spec: false };
  if (written === "Test" && type.superNames.some((name) => lastSegment(name) === "AnnotationSpec")) {
    const proven = type.superNames.some((name) => name === `${KOTEST_PACKAGE}.AnnotationSpec`) || importedFrom(state.imports, "AnnotationSpec", [KOTEST_PACKAGE]);
    return { framework: "kotest", classification: proven ? "verified" : "heuristic", spec: true };
  }
  return SIMPLE_NAMES.has(written) ? { framework: "junit5", classification: "heuristic", spec: false } : undefined;
}

const JUNIT_NESTED = "org.junit.jupiter.api.Nested";

/** Whether the annotations prove `@Nested` of JUnit 5: `yes`, `no` (none is that annotation), or `maybe` (a `Nested` that no import proves, or annotations that were not read). */
function nestedAnnotation(state: KotlinState, annotations: readonly AnnotationInfo[]): "yes" | "maybe" | "no" {
  let maybe = false;
  for (const annotation of annotations) {
    const written = annotation.name;
    if (written === UNREAD_ANNOTATION) maybe = true;
    else if (isQualified(written)) {
      if (written === JUNIT_NESTED) return "yes";
    } else {
      const explicit = explicitImport(state.imports, written);
      if (explicit !== undefined) {
        if (explicit.target === JUNIT_NESTED) return "yes";
      } else if (state.imports.some((decl) => decl.form === "wildcard" && `${decl.target}.${written}` === JUNIT_NESTED)) return "yes";
      else if (written === "Nested") maybe = true;
    }
  }
  return maybe ? "maybe" : "no";
}

/**
 * Whether JUnit 5 discovers test classes in a class (`TypeScope.junitShape`): a nested class that is `private` is private in the bytecode, and an `inner` class is not static, so it is run only
 * with `@Nested`, and then only through an enclosing class that Jupiter runs (`validateNestedTestClass`). A static nested class is a standalone test class that stands on its own: the classes around it do
 * not matter (a public class inside a `private` one is run). A private class at the top level is package-private in the bytecode and is run.
 */
export function junitShape(
  state: KotlinState,
  outer: TypeScope | undefined,
  own: { readonly access: string | undefined; readonly inner: boolean; readonly unread: boolean; readonly annotations: readonly AnnotationInfo[] },
): "yes" | "maybe" | "no" {
  if (outer === undefined) return "yes";
  if (own.access === "private") return "no";
  if (!own.inner) return own.unread ? "maybe" : "yes";
  const around = outer.junitShape;
  if (around === "no") return "no";
  const nested = nestedAnnotation(state, own.annotations);
  if (nested === "no") return "no";
  return around === "maybe" || nested === "maybe" || own.unread ? "maybe" : "yes";
}

/**
 * Whether an engine other than JUnit 5 may run the tests of a class that JUnit 5 does not (`TypeScope.otherEngines`; `kotlin.test.Test` is the annotation of JUnit 5, JUnit 4 or TestNG by the classpath).
 * Measured with TestNG 7.12.0 and JUnit 4.13 (vintage) on the classes of the oracle: TestNG runs an `inner` class with its enclosing instance (`Class.getClasses` lists the member classes that are public in the
 * bytecode), and JUnit 4 runs a public static class inside a `private` one and a local class. No engine runs a `private` nested class, and none reaches an `inner` class that a `private` class holds.
 */
export function otherEngines(outer: TypeScope | undefined, own: { readonly access: string | undefined; readonly inner: boolean }): "maybe" | "no" {
  if (outer === undefined) return "maybe";
  if (own.access === "private") return "no";
  return own.inner && outer.otherEngines === "no" ? "no" : "maybe";
}

/** The test a function is, from its annotations; the function must be a member of `type`. */
export function annotationTest(
  state: KotlinState,
  type: TypeScope,
  annotations: readonly AnnotationInfo[],
  fn: { readonly qualified: string; readonly name: string; readonly span: { readonly startLine: number; readonly endLine: number }; readonly symbol: SymbolDecl; readonly suspend?: boolean },
): TestDecl | undefined {
  for (const annotation of annotations) {
    const found = classifyAnnotation(state, type, annotation);
    if (found === undefined) continue;
    // The rules of the framework (see `discovers`): a method it does not run is no test; a return type that the outline cannot read (an expression body without a declared type) leaves the
    // question open, so the test is kept as a guess. A guess by simple name says nothing about the framework, so it keeps no rule.
    // TestNG: `enabled = false` turns the method off, and an `enabled` that is a constant may.
    const written = found.framework === "testng" ? routeAnnotations([annotation])[0] : undefined;
    const rule = found.classification === "heuristic" || found.spec ? true : discovers(found.framework, lastSegment(annotation.name), fn.symbol, written !== undefined && isDisabledTestng(written));
    if (found.framework === "kotlin-test" && fn.symbol.bodiless !== true && fn.symbol.jvmMethod !== "absent" && discovers("junit4", "Test", fn.symbol, false) !== true) state.junit4Rejects.add(type.qualified);
    if (rule === false) return undefined;
    // A `suspend` test is run by JUnit 6 and is not run by JUnit 5 or JUnit 4 (it returns a value), so what it is depends on the version.
    // JUnit 5 does not run a test of a class that it does not discover; whether it does is open when the shape is not proven.
    // `kotlin.test.Test` is the annotation of the engine the classpath names (JUnit 5, JUnit 4 or TestNG): the predicates of Jupiter apply to it, but another engine may run a class that Jupiter refuses (see
    // `otherEngines`), and a class that only `@Nested` lets Jupiter run is a guess.
    const jupiter = found.classification === "verified" && (found.framework === "junit5" || found.framework === "kotlin-test");
    // A class that JUnit 5 does not run may still be run by the engine that `kotlin.test.Test` stands for (an `inner` class by TestNG, a public class inside a private one by JUnit 4): the test stays as a guess.
    // A class that JUnit 5 runs may not be run by another one: TestNG does not reach a class inside a private, protected, abstract, sealed or interface class, and JUnit 4 does not run an `object`.
    let shape = jupiter ? type.junitShape : "yes";
    if (shape === "no" && found.framework === "kotlin-test" && type.otherEngines !== "no") shape = "maybe";
    if (shape === "no") return undefined;
    if (shape === "yes" && found.framework === "kotlin-test" && (type.outsideTestng || type.keyword === "object")) shape = "maybe";
    const uncertain = rule === "unknown" || shape === "maybe" || (jupiter && found.framework === "kotlin-test" && type.junitNested) || fn.suspend === true || (written !== undefined && isUncertainTestng(written));
    return {
      qualifiedName: fn.qualified,
      name: fn.name,
      parent: type.qualified,
      span: fn.span,
      framework: found.framework,
      classification: uncertain ? "heuristic" : found.classification,
      ...(uncertain ? { mayNotRun: true as const } : {}),
      ...(type.keyword === "interface" ? { abstractOwner: "interface" as const } : type.abstract ? { abstractOwner: "class" as const } : {}),
      ...(found.head === undefined ? {} : { qualifiedHead: found.head }),
      replaces: true,
      ...(found.spec ? { requiresBase: { owner: type.qualified, baseNames: SPEC_BASE_NAMES } } : {}),
    };
  }
  return undefined;
}

/**
 * JUnit 4 (vintage) rejects a whole class when one of its `@Test` methods is not `public void` without parameters, and runs none of its tests. `kotlin.test.Test` may be JUnit 4's, so a test of a class
 * that declares such a method (`KotlinState.junit4Rejects`, filled by `annotationTest`, also by a method that no engine runs and by one whose return type is not read, an expression body that may return a value, but not by one that has no JVM method: a synthetic or reified function) is a guess, whatever it is itself. Only the methods of the class in this file are
 * looked at here; the classes below it are judged across the request (`rejectedByJunit4`).
 */
export function capClassesJunit4Rejects(state: KotlinState): void {
  if (state.junit4Rejects.size === 0) return;
  // The classes that hold such a method are marked for the request-wide rules (`rejectedByJunit4`): the tests that a subclass inherits, and the tests of a class below one.
  state.symbols.forEach((draft, at) => {
    if (draft.decl.kind === "Class" && state.junit4Rejects.has(draft.decl.qualifiedName)) state.symbols[at] = { ...draft, decl: { ...draft.decl, junit4Rejects: true } };
  });
  state.tests.forEach((test, at) => {
    if (test.framework === "kotlin-test" && test.classification === "verified" && state.junit4Rejects.has(test.parent ?? "")) state.tests[at] = { ...test, classification: "heuristic", mayNotRun: true };
  });
}

/** Most types of one file looked at while following supertypes; past it the answer is `maybe`. */
const MAX_SPEC_VISITS = 512;

type Reach = "yes" | "maybe" | "no";

/**
 * The simple name of a supertype written in a class at the top level of this file, when it can name
 * a top-level type of the file: an unqualified name, or a name qualified by this file's package. Any
 * other qualified name names a type of another package or a nested type, which this file does not record.
 */
function topLevelName(state: KotlinState, written: string): string | undefined {
  if (!isQualified(written)) return written;
  const prefix = `${state.namespace}.`;
  return state.namespace !== "" && written.startsWith(prefix) && !isQualified(written.slice(prefix.length)) ? written.slice(prefix.length) : undefined;
}

/** The outcome of one walk over the supertypes of a class: the answer, the types it looked at, and how many types of the file the class reaches (a bound when answers were reused). */
interface StyleWalk {
  readonly answer: Reach;
  readonly visited: ReadonlySet<string>;
  readonly weight: number;
}

/**
 * One walk. With `reuse` an answer `no` kept for a type stands for the types it reached and counts
 * `state.specSize` of them; the walk then gives up (`undefined`) as soon as that bound passes the cap,
 * because a bound is not the number. Without `reuse` the walk looks at every type itself and counts exactly.
 */
function walkStyle(state: KotlinState, root: string, names: readonly string[], reuse: boolean): StyleWalk | undefined {
  let answer: Reach = "no";
  let weight = 1;
  const visited = new Set<string>([root]);
  const pending = [...names];
  for (let written = pending.pop(); written !== undefined; written = pending.pop()) {
    if (SPEC_STYLE_SET.has(lastSegment(written))) return { answer: "yes", visited, weight };
    const simple = topLevelName(state, written);
    const local = simple === undefined ? undefined : state.typeSupers.get(simple);
    if (simple === undefined || local === undefined || local === null) {
      answer = "maybe";
      continue;
    }
    if (visited.has(simple)) continue;
    visited.add(simple);
    const known = reuse ? state.specReach.get(simple) : undefined;
    if (known === "yes") return { answer: "yes", visited, weight };
    if (known === "maybe") {
      answer = "maybe";
      continue;
    }
    weight += known === "no" ? (state.specSize.get(simple) ?? MAX_SPEC_VISITS + 1) : 1;
    if (weight > MAX_SPEC_VISITS) {
      if (reuse) return undefined;
      answer = "maybe";
      continue;
    }
    if (known === undefined) pending.push(...local);
  }
  return { answer, visited, weight };
}

/**
 * Whether the supertypes `names` of the top-level class `root` lead to a Kotest spec style: `yes` when
 * one of them is named like a style, `no` when every one is a top-level class of this file that does
 * not lead to one, and `maybe` when one is declared elsewhere (another file, a library, a nested or
 * qualified name) or is ambiguous, which only the request-wide hierarchy can settle, or when the
 * classes it reaches (itself included) are more than `MAX_SPEC_VISITS`. The answer `no` is a property
 * of the set of types the class reaches alone, so it does not depend on which class was decided
 * first: a `no` is kept for every type the walk looked at, with a bound of the types it reaches, and
 * a later class that reaches them is answered without a walk while that bound stays within the cap;
 * when it does not, the class is walked again without the kept answers, which counts exactly. A
 * graph of any shape costs time linear in its size (at most twice `MAX_SPEC_VISITS` types and their
 * supertype lists), and a cycle ends at the type already seen.
 */
function reachesStyle(state: KotlinState, root: string, names: readonly string[]): Reach {
  const walk = walkStyle(state, root, names, true) ?? walkStyle(state, root, names, false);
  if (walk === undefined) return "maybe";
  if (walk.answer === "no") {
    for (const simple of walk.visited) {
      state.specReach.set(simple, "no");
      state.specSize.set(simple, walk.weight);
    }
  }
  return walk.answer;
}

/**
 * True when a class may be a Kotest spec: it is a class with a supertype that is a spec style, or may
 * lead to one. A top-level class whose supertypes are all top-level classes of this file that lead to
 * no style is not one, so a builder-shaped call in its `init` block or constructor lambda stays an
 * ordinary call. A class with a supertype of another file or a library stays a candidate, and so does
 * a class that is not at the top level (a nested type or a type inside a function sees names this
 * decision does not model); the request-wide hierarchy accepts or drops the tests of a candidate
 * later. The supertypes of the top-level types of the file are known before the walk, and a type
 * nested in another or declared in a function never stands in for a top-level one, so the answer does
 * not depend on the order of the declarations.
 */
export function maySpec(state: KotlinState, type: TypeScope): boolean {
  if (type.keyword !== "class" || type.superNames.length === 0) return false;
  if (!type.topLevel) return true;
  const own = state.typeSupers.get(type.name);
  // A name shared by two top-level types has no single answer.
  if (own === undefined || own === null) return true;
  const known = state.specReach.get(type.name);
  if (known !== undefined) return known !== "no";
  const answer = reachesStyle(state, type.name, type.superNames);
  state.specReach.set(type.name, answer);
  return answer !== "no";
}

function specClassification(state: KotlinState, type: TypeScope): "verified" | "heuristic" {
  for (const name of type.superNames) {
    if (name.startsWith(`${KOTEST_PACKAGE}.`) && SPEC_STYLE_SET.has(lastSegment(name))) return "verified";
    if (SPEC_STYLE_SET.has(name) && importedFrom(state.imports, name, [KOTEST_PACKAGE])) return "verified";
  }
  return "heuristic";
}

/** A builder call found in a spec: its label and whether it opens a suite or is a test. */
export interface Builder {
  readonly label: string;
  readonly container: boolean;
  /** A disabled container (`xdescribe`, `xcontext`): registered as one leaf whose body registers nothing. */
  readonly closed?: boolean;
}

function stringOf(node: TreeNodeLike | undefined): string | undefined {
  return node === undefined || node.type !== "string_literal" ? undefined : literalText(node);
}

/** The label of the first argument of `args` when it is a string literal (`name("label")`); a named first argument has none. */
function firstLabel(args: TreeNodeLike): string | undefined {
  const first = kids(args, 4).find((part) => part.type === "value_argument");
  if (first === undefined) return undefined;
  const parts = kids(first, 4);
  return parts.some((part) => part.type === "=") ? undefined : stringOf(parts.find((part) => part.isNamed));
}

/** Builder of the call `name("label")` (the callee and its argument list). */
function builderOfCall(call: TreeNodeLike): Builder | undefined {
  const parts = kids(call, 6);
  const callee = parts[0];
  const args = parts.find((part) => part.type === "value_arguments");
  if (callee?.type !== "identifier" || args === undefined) return undefined;
  const label = firstLabel(args);
  if (label === undefined) return undefined;
  const name = callee.text.replace(/^`|`$/gu, "");
  if (name.startsWith("x") && CONTAINERS.has(name)) return { label, container: false, closed: true };
  if (CONTAINERS.has(name)) return { label, container: true };
  if (LEAVES.has(name)) return { label, container: false };
  return undefined;
}

/**
 * Builder from the inner call of a trailing-lambda call: `name("label") { }`, and the forms that configure a test:
 * `"label".config(...) { }` and `leaf("label").config(...) { }` (a test with its own settings, whose label is the one of the
 * string or of the leaf builder).
 */
export function builderFromInner(inner: TreeNodeLike): Builder | undefined {
  const parts = kids(inner, 6);
  const callee = parts[0];
  if (callee?.type === "navigation_expression") {
    const members = kids(callee, 4);
    const receiver = members[0];
    const member = members.filter((part) => part.type === "identifier").pop();
    if (receiver === undefined || member?.text !== "config") return undefined;
    const text = stringOf(receiver);
    if (text !== undefined) return { label: text, container: false };
    const leaf = receiver.type === "call_expression" ? builderOfCall(receiver) : undefined;
    return leaf === undefined || leaf.container ? undefined : leaf;
  }
  return builderOfCall(inner);
}

/** The label of a string-keyed builder written `"name" { }`. */
export function builderFromString(callee: TreeNodeLike): Builder | undefined {
  const label = stringOf(callee);
  return label === undefined ? undefined : { label, container: false };
}

/**
 * Builder of the infix forms: FreeSpec `"x" - { }` (a binary expression) and WordSpec `"x" should { }` (an infix call). The label is
 * the string as written: the word is part of the display name of the test, not of its path.
 */
export function builderFromInfix(node: TreeNodeLike): { readonly builder: Builder; readonly lambda: TreeNodeLike } | undefined {
  const parts = kids(node, 8).filter((part) => part.isNamed);
  if (node.type === "binary_expression") {
    const left = parts[0];
    const right = parts[parts.length - 1];
    if (node.childForFieldName("operator")?.type !== "-" || left === undefined || right?.type !== "lambda_literal" || parts.length !== 2) return undefined;
    const label = stringOf(left);
    return label === undefined ? undefined : { builder: { label, container: true }, lambda: right };
  }
  const [left, word, lambda] = parts;
  if (parts.length !== 3 || left === undefined || word?.type !== "identifier" || lambda?.type !== "lambda_literal" || !INFIX_CONTAINERS.has(word.text)) return undefined;
  const label = stringOf(left);
  return label === undefined ? undefined : { builder: { label, container: true }, lambda };
}

/**
 * Records a builder as a suite or a test and registers the lambda that becomes its frame. `lambda` is
 * the `lambda_literal` of the builder.
 */
export function recordBuilder(state: KotlinState, builder: Builder, lambda: TreeNodeLike, callNode: TreeNodeLike): boolean {
  const suite = state.suite;
  const type = state.currentType;
  if (suite === undefined || type === undefined) return false;
  const path = [...suite, builder.label];
  if (builder.container) {
    const pending: PendingLambda = { kind: "suite", suite: path };
    state.pendingLambdas.set(lambda.startIndex, pending);
    return true;
  }
  const display = path.join(" > ");
  const qualified = `${type.qualified}.${display}`;
  state.tests.push({
    qualifiedName: qualified,
    name: display,
    parent: type.qualified,
    span: { startLine: startLine(callNode), endLine: Math.max(startLine(callNode), endLine(callNode)) },
    framework: "kotest",
    classification: specClassification(state, type),
    replaces: false,
    ...(type.keyword === "interface" ? { abstractOwner: "interface" as const } : type.abstract ? { abstractOwner: "class" as const } : {}),
    requiresBase: { owner: type.qualified, baseNames: SPEC_BASE_NAMES },
  });
  state.pendingLambdas.set(lambda.startIndex, { kind: "test", caller: qualified, suite: path, body: qualified, ...(builder.closed === true ? { closed: true } : {}) });
  return true;
}

/** The `lambda_literal` inside an `annotated_lambda` (or the node itself when it is one). */
export function lambdaOf(node: TreeNodeLike): TreeNodeLike | undefined {
  return node.type === "lambda_literal" ? node : kidOfType(node, ["lambda_literal"], 4);
}

/** Registers the builder an infix or binary expression is (`"x" - { }`, `"x" should { }`), when the walk is in a spec body. */
export function handleInfix(state: KotlinState, node: TreeNodeLike): void {
  if (state.suite === undefined) return;
  const found = builderFromInfix(node);
  if (found !== undefined) recordBuilder(state, found.builder, found.lambda, node);
}
