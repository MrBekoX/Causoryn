/**
 * Test methods: JUnit 5, JUnit 4 and TestNG annotations. A method with such an annotation is a
 * `Test`; the framework is named by the annotation's package. The classification is `verified` when
 * the file's imports (or a qualified name) prove which annotation is meant, and `heuristic` when only
 * the simple name is known. A name imported from an unrelated package is not a test annotation.
 * Overloads share one qualified name, and `@Disabled` does not change anything: the method is a test.
 */
import type { CyclomaticCounter } from "../common/complexity.js";
import type { ImportDecl, TestDecl } from "../types.js";
import { importIndex } from "./spring-routes.js";
import type { MemberRecord } from "./state.js";

interface TestAnnotation {
  readonly simple: string;
  readonly owner: string;
  readonly framework: "junit5" | "junit4" | "testng";
}

/** The test annotations this analyzer knows, in the order they win when a wildcard import is ambiguous. */
const TEST_ANNOTATIONS: readonly TestAnnotation[] = [
  { simple: "Test", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "ParameterizedTest", owner: "org.junit.jupiter.params", framework: "junit5" },
  { simple: "RepeatedTest", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "TestFactory", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "TestTemplate", owner: "org.junit.jupiter.api", framework: "junit5" },
  { simple: "Test", owner: "org.junit", framework: "junit4" },
  { simple: "Test", owner: "org.testng.annotations", framework: "testng" },
];

/** The framework named when only the simple name is known. */
const HEURISTIC_FRAMEWORK = "junit5";

interface Match {
  readonly framework: string;
  readonly classification: "verified" | "heuristic";
  /** The first segment of the qualified annotation name that proved the match (see `TestDecl.qualifiedHead`). */
  readonly head?: string;
}

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** Which test annotation, if any, the name `written` stands for in a file with these imports. */
function matchAnnotation(imports: readonly ImportDecl[], written: string): Match | undefined {
  if (written.includes(".")) {
    const owner = written.slice(0, written.lastIndexOf("."));
    const known = TEST_ANNOTATIONS.find((entry) => entry.simple === lastSegment(written) && entry.owner === owner);
    return known === undefined ? undefined : { framework: known.framework, classification: "verified", head: written.slice(0, written.indexOf(".")) };
  }
  const candidates = TEST_ANNOTATIONS.filter((entry) => entry.simple === written);
  if (candidates.length === 0) return undefined;
  const index = importIndex(imports);
  const target = index.explicit.get(written);
  if (target !== undefined) {
    const owner = target.slice(0, target.lastIndexOf("."));
    const known = candidates.find((entry) => entry.owner === owner);
    // An explicit import of the name from another package says the annotation is not a test annotation.
    return known === undefined ? undefined : { framework: known.framework, classification: "verified" };
  }
  for (const entry of candidates) {
    if (index.wildcards.has(entry.owner)) return { framework: entry.framework, classification: "verified" };
  }
  return { framework: HEURISTIC_FRAMEWORK, classification: "heuristic" };
}

/** The test declarations of the methods of a file; each overload gets its own declaration. */
export function buildTests(
  members: readonly MemberRecord[],
  imports: readonly ImportDecl[],
  counter: Pick<CyclomaticCounter, "valueOf">,
): TestDecl[] {
  const tests: TestDecl[] = [];
  for (const member of members) {
    if (!member.isMethod) continue;
    let best: Match | undefined;
    for (const annotation of member.annotations) {
      const match = matchAnnotation(imports, annotation.name);
      if (match === undefined) continue;
      if (best === undefined || (best.classification === "heuristic" && match.classification === "verified")) best = match;
    }
    if (best === undefined) continue;
    const cyclomatic = member.bodyKey === undefined ? undefined : counter.valueOf(member.bodyKey);
    tests.push({
      qualifiedName: member.symbol.qualifiedName,
      name: member.symbol.name,
      parent: member.owner.qualifiedName,
      span: member.symbol.span,
      framework: best.framework,
      classification: best.classification,
      ...(best.head === undefined || best.classification !== "verified" ? {} : { qualifiedHead: best.head }),
      replaces: true,
      ...(cyclomatic === undefined ? {} : { cyclomatic }),
    });
  }
  return tests;
}
