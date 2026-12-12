/**
 * Test methods: JUnit 5, JUnit 4 and TestNG annotations. A method with such an annotation is a
 * `Test`; the framework is named by the annotation's package. The classification is `verified` when
 * the file's imports (or a qualified name) prove which annotation is meant, and `heuristic` when only
 * the simple name is known. A name imported from an unrelated package is not a test annotation.
 * Overloads share one qualified name, and `@Disabled` does not change anything: the method is a test.
 */
import type { CyclomaticCounter } from "../common/complexity.js";
import { TEST_ANNOTATIONS, candidateTypeNames, discovers, isDisabledTestng, isUncertainTestng, type TestAnnotation } from "../common/test-annotations.js";
import type { ImportDecl, RouteAnnotation, TestDecl } from "../types.js";
import { importIndex } from "../common/annotation-evidence.js";
import type { MemberRecord, TypeScope } from "./state.js";

/** `@Nested`: the marker that makes a non-static inner class a test class of JUnit 5. */
const NESTED: readonly TestAnnotation[] = [{ simple: "Nested", owner: "org.junit.jupiter.api", framework: "junit5" }];

/** The framework named when only the simple name is known. */
const HEURISTIC_FRAMEWORK = "junit5";

interface Match {
  readonly framework: string;
  readonly classification: "verified" | "heuristic";
  /** The simple name of the annotation that matched (`Test`, `TestFactory`, ...). */
  readonly simple: string;
  /** The first segment of the qualified annotation name that proved the match (see `TestDecl.qualifiedHead`). */
  readonly head?: string;
}

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** Which test annotation, if any, the name `written` stands for in a file with these imports. */
function matchAnnotation(imports: readonly ImportDecl[], written: string, table: readonly TestAnnotation[] = TEST_ANNOTATIONS): Match | undefined {
  const simple = lastSegment(written);
  if (written.includes(".")) {
    const owner = written.slice(0, written.lastIndexOf("."));
    const known = table.find((entry) => entry.simple === simple && entry.owner === owner);
    return known === undefined ? undefined : { framework: known.framework, classification: "verified", simple, head: written.slice(0, written.indexOf(".")) };
  }
  const candidates = table.filter((entry) => entry.simple === written);
  if (candidates.length === 0) return undefined;
  const index = importIndex(imports);
  const target = index.explicit.get(written);
  if (target !== undefined) {
    const owner = target.slice(0, target.lastIndexOf("."));
    const known = candidates.find((entry) => entry.owner === owner);
    // An explicit import of the name from another package says the annotation is not a test annotation.
    return known === undefined ? undefined : { framework: known.framework, classification: "verified", simple };
  }
  for (const entry of candidates) {
    if (index.wildcards.has(entry.owner)) return { framework: entry.framework, classification: "verified", simple };
  }
  return { framework: HEURISTIC_FRAMEWORK, classification: "heuristic", simple };
}

function isNested(imports: readonly ImportDecl[], annotations: readonly RouteAnnotation[]): boolean {
  return annotations.some((annotation) => matchAnnotation(imports, annotation.name, NESTED)?.classification === "verified");
}

/**
 * True when JUnit 5 may discover test classes in this type: it is not local, not private, not an annotation type, and, when it is a non-static inner class, it is annotated `@Nested`
 * (IsPotentialTestContainer, IsInnerClass, IsNestedTestClass); the same holds for each enclosing type.
 */
function containerOfJUnit5(owner: TypeScope, imports: readonly ImportDecl[]): boolean {
  return owner.chain.every((scope) => {
    const symbol = scope.symbol;
    if (symbol === undefined) return false;
    if (symbol.visible !== undefined || symbol.access === "private" || symbol.annotationType === true) return false;
    return symbol.instanceMember !== true || isNested(imports, scope.annotations);
  });
}

/** Whether the declaration is a test of the framework that its annotation names (see `discovers`); a JUnit 5 test also needs a class that JUnit 5 discovers. */
function isDiscovered(member: MemberRecord, match: Match, annotation: RouteAnnotation, imports: readonly ImportDecl[]): boolean {
  if (discovers(match.framework, match.simple, member.symbol, isDisabledTestng(annotation), (written) => candidateTypeNames(written, imports, false)) !== true) return false;
  return match.framework !== "junit5" || containerOfJUnit5(member.owner, imports);
}

/** The runners that apply the rules of JUnit 4 itself (`@RunWith(JUnit4.class)` is what no annotation means). */
const DEFAULT_RUNNERS: ReadonlySet<string> = new Set(["JUnit4", "BlockJUnit4ClassRunner"]);

/** Whether a class of the chain names a runner of its own (`@RunWith(Parameterized.class)`): the runner, not JUnit 4's class validation, says which methods are tests. */
function hasOwnRunner(owner: TypeScope): boolean {
  return owner.chain.some((scope) =>
    scope.annotations.some((annotation) => {
      if (lastSegment(annotation.name) !== "RunWith") return false;
      const runner = annotation.arguments["value"];
      return runner === undefined || runner.length !== 1 || runner[0]?.kind !== "class" || !DEFAULT_RUNNERS.has(lastSegment(runner[0].value));
    }),
  );
}

/** The frameworks that stay `verified` only for a test in a top-level class: TestNG runs a nested class only when it is named explicitly. */
function onlyTopLevel(framework: string): boolean {
  return framework === "testng";
}

/** The test declarations of the methods of a file and the classes that JUnit 4 rejects as a whole. */
export function buildTests(
  members: readonly MemberRecord[],
  imports: readonly ImportDecl[],
  counter: Pick<CyclomaticCounter, "valueOf">,
): { readonly tests: TestDecl[]; readonly unfit: ReadonlySet<string> } {
  const found: { member: MemberRecord; best: Match; valid: boolean; uncertain: boolean }[] = [];
  const unfit = new Set<string>();
  for (const member of members) {
    if (!member.isMethod) continue;
    let best: Match | undefined;
    let named: RouteAnnotation | undefined;
    for (const annotation of member.annotations) {
      const match = matchAnnotation(imports, annotation.name);
      if (match === undefined) continue;
      if (best === undefined || (best.classification === "heuristic" && match.classification === "verified")) {
        best = match;
        named = annotation;
      }
    }
    if (best === undefined || named === undefined) continue;
    // A name proven only by its simple name says nothing about the framework's rules: the test is kept, as a guess.
    const valid = best.classification === "heuristic" || isDiscovered(member, best, named, imports);
    // With a runner of its own the class is not validated by JUnit 4: a method that JUnit 4 would reject may be a test of that runner, so it is kept, as a guess.
    if (!valid && best.framework === "junit4" && hasOwnRunner(member.owner)) {
      found.push({ member, best: { ...best, classification: "heuristic" }, valid: true, uncertain: false });
      continue;
    }
    // JUnit 4 validates the whole class: one invalid test method makes the runner fail, and no method of the class is reported.
    if (!valid && best.framework === "junit4") unfit.add(member.owner.qualifiedName);
    found.push({ member, best, valid, uncertain: best.framework === "testng" && isUncertainTestng(named) });
  }
  const tests: TestDecl[] = [];
  for (const { member, best, valid, uncertain } of found) {
    if (!valid) continue;
    const top = member.owner.symbol;
    if (best.framework === "junit4" && best.classification === "verified" && (unfit.has(member.owner.qualifiedName) || top === undefined || top.access !== undefined || top.visible !== undefined)) continue;
    const cyclomatic = member.bodyKey === undefined ? undefined : counter.valueOf(member.bodyKey);
    const nested = member.owner.chain.length > 1 || top?.visible !== undefined;
    // A TestNG method whose `enabled` is a constant may be off, and TestNG runs a nested class only when it is named explicitly.
    const classification = best.classification === "verified" && ((nested && onlyTopLevel(best.framework)) || uncertain) ? "heuristic" : best.classification;
    const abstractOwner = top?.abstractType === true ? "class" : member.owner.isInterface ? "interface" : undefined;
    tests.push({
      qualifiedName: member.symbol.qualifiedName,
      name: member.symbol.name,
      parent: member.owner.qualifiedName,
      span: member.symbol.span,
      framework: best.framework,
      classification,
      ...(best.head === undefined || classification !== "verified" ? {} : { qualifiedHead: best.head }),
      replaces: true,
      ...(best.framework === "testng" && best.classification === "verified" && classification === "heuristic" ? { mayNotRun: true as const } : {}),
      ...(abstractOwner === undefined ? {} : { abstractOwner }),
      ...(cyclomatic === undefined ? {} : { cyclomatic }),
    });
  }
  return { tests, unfit };
}
