/**
 * PHPUnit tests. A method of a concrete class that has a parent class is a test when:
 * - its name starts with `test` (verified), or
 * - it has the attribute `#[PHPUnit\Framework\Attributes\Test]` (verified when an import or the full
 *   name proves it, heuristic when only the simple name `Test` is written), or
 * - its doc comment has `@test` (heuristic: annotations are deprecated in PHPUnit and may be stale).
 * The method must be public, not static and have a body. Methods named as data providers of the
 * class are not tests unless they carry an explicit marker. The class counts only when it reaches
 * one of `TEST_BASES` through its supertypes; the resolver checks that.
 */
import type { TestDecl } from "../types.js";
import { identify, type AttributeInfo } from "./attributes.js";
import type { ClassFrame, PhpState } from "./state.js";
import { lastSegment } from "./syntax.js";
import { codeChild, codeChildCount } from "../extras.js";

/** Base classes that make a class a PHPUnit test class (PHPUnit itself and the framework bridges built on it). */
export const TEST_BASES: readonly string[] = [
  "PHPUnit\\Framework\\TestCase",
  "Illuminate\\Foundation\\Testing\\TestCase",
  "Orchestra\\Testbench\\TestCase",
  "Symfony\\Bundle\\FrameworkBundle\\Test\\KernelTestCase",
  "Symfony\\Bundle\\FrameworkBundle\\Test\\WebTestCase",
];

const TEST_ATTRIBUTE: readonly string[] = ["PHPUnit\\Framework\\Attributes\\Test"];
const DOC_TEST = /@test(?![A-Za-z0-9_])/u;
const DOC_PROVIDER = /@dataProvider\s+([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_:\\])/gu;
/** Longest doc comment that is searched; a hostile comment cannot make the regular expressions slow. */
const MAX_DOC_CHARS = 100_000;
const MAX_PROVIDERS_PER_METHOD = 16;

/** What `declarations.ts` knows about one method when it asks whether the method is a test. */
export interface MethodFacts {
  readonly name: string;
  readonly qualifiedName: string;
  readonly span: { readonly startLine: number; readonly endLine: number };
  readonly isPublic: boolean;
  readonly isStatic: boolean;
  readonly hasBody: boolean;
  readonly attributes: readonly AttributeInfo[];
  /** Text of the doc comment right before the method, if any. */
  readonly doc: string | undefined;
}

function noteProviders(frame: ClassFrame, facts: MethodFacts): void {
  for (const attribute of facts.attributes) {
    if (lastSegment(attribute.written) !== "DataProvider") continue;
    const first = attribute.args[0]?.value;
    if (first === undefined || first.type !== "string" || codeChildCount(first) !== 1) continue;
    const name = codeChild(first, 0)?.text;
    if (name !== undefined) frame.providers.add(name);
  }
  if (facts.doc === undefined || facts.doc.length > MAX_DOC_CHARS) return;
  let taken = 0;
  for (const match of facts.doc.matchAll(DOC_PROVIDER)) {
    const name = match[1];
    if (name !== undefined) frame.providers.add(name);
    taken += 1;
    if (taken >= MAX_PROVIDERS_PER_METHOD) break;
  }
}

/** Looks at one method of a named class and remembers it as a test candidate. */
export function noteMethod(state: PhpState, frame: ClassFrame, facts: MethodFacts): void {
  if (frame.kind !== "class") return;
  noteProviders(frame, facts);
  if (!frame.hasBase || !facts.isPublic || facts.isStatic || !facts.hasBody) return;
  let classification: "verified" | "heuristic" | undefined;
  let explicit = false;
  for (const attribute of facts.attributes) {
    const found = identify(state, attribute.written, TEST_ATTRIBUTE);
    if (found !== undefined) {
      explicit = true;
      classification = found;
      break;
    }
  }
  // A doc comment longer than the part that is read may hold `@test` past it: the method may be a test, so it is one at the heuristic level, never "no marker".
  if (!explicit && facts.doc !== undefined && (facts.doc.length > MAX_DOC_CHARS || DOC_TEST.test(facts.doc))) {
    explicit = true;
    classification = "heuristic";
  }
  if (facts.name.startsWith("test")) classification = "verified";
  if (classification === undefined) return;
  const decl: TestDecl = {
    qualifiedName: facts.qualifiedName,
    name: facts.name,
    parent: frame.qualifiedName,
    span: facts.span,
    framework: "phpunit",
    classification,
    replaces: true,
    requiresBase: { owner: frame.qualifiedName, baseNames: TEST_BASES },
  };
  frame.candidates.push({ decl, explicit });
}

/** Called when the walk leaves a class: keeps the candidates that are not data providers. */
export function finishClass(state: PhpState, frame: ClassFrame): void {
  for (const candidate of frame.candidates) {
    if (!candidate.explicit && frame.providers.has(candidate.decl.name)) continue;
    state.tests.push(candidate.decl);
  }
}
