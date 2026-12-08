/**
 * PHPUnit tests. A method of a concrete class that has a parent class is a test when:
 * - its name starts with `test` (verified), or
 * - it has the attribute `#[PHPUnit\Framework\Attributes\Test]` (verified when an import or the full
 *   name proves it, heuristic when only the simple name `Test` is written), or
 * - its doc comment has `@test` (heuristic: annotations are deprecated in PHPUnit and may be stale).
 * The method must be public and have a body (a static method is a test too, and so is a data provider whose name starts with `test`: PHPUnit lists both). The class counts only when
 * it reaches one of `TEST_BASES` through its supertypes; the resolver checks that. The default suite loads the files named `*Test.php` only, so a test in any other file is `heuristic`.
 */
import type { TestDecl } from "../types.js";
import { identify, type AttributeInfo } from "./attributes.js";
import type { ClassFrame, PhpState } from "./state.js";

/** Base classes that make a class a PHPUnit test class (PHPUnit itself and the framework bridges built on it). */
export const TEST_BASES: readonly string[] = [
  "PHPUnit\\Framework\\TestCase",
  "Illuminate\\Foundation\\Testing\\TestCase",
  "Orchestra\\Testbench\\TestCase",
  "Symfony\\Bundle\\FrameworkBundle\\Test\\KernelTestCase",
  "Symfony\\Bundle\\FrameworkBundle\\Test\\WebTestCase",
];

/** A file of a `tests` directory (the directory of the default suite), and the file names that suite loads (`<directory suffix="Test.php">`). */
const IN_TESTS_DIRECTORY = /(?:^|\/)tests?\//iu;
const DEFAULT_SUITE_FILE = /Test\.php$/u;
const TEST_ATTRIBUTE: readonly string[] = ["PHPUnit\\Framework\\Attributes\\Test"];
const DOC_TEST = /@test(?![A-Za-z0-9_])/u;
/** Longest doc comment that is searched; a hostile comment cannot make the regular expressions slow. */
const MAX_DOC_CHARS = 100_000;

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

/** Looks at one method of a named class and remembers it as a test candidate. */
export function noteMethod(state: PhpState, frame: ClassFrame, facts: MethodFacts): void {
  if (frame.kind !== "class") return;
  if (!frame.hasBase || !facts.isPublic || !facts.hasBody) return;
  let classification: "verified" | "heuristic" | undefined;
  for (const attribute of facts.attributes) {
    const found = identify(state, attribute.written, TEST_ATTRIBUTE);
    if (found !== undefined) {
      classification = found;
      break;
    }
  }
  // A doc comment longer than the part that is read may hold `@test` past it: the method may be a test, so it is one at the heuristic level, never "no marker".
  if (classification === undefined && facts.doc !== undefined && (facts.doc.length > MAX_DOC_CHARS || DOC_TEST.test(facts.doc))) {
    classification = "heuristic";
  }
  if (facts.name.startsWith("test")) classification = "verified";
  if (classification === undefined) return;
  // The default test suite loads the files of `tests` whose name ends in `Test.php`; any other name is loaded only when the configuration says so, which the files do not show.
  if (IN_TESTS_DIRECTORY.test(state.file.path) && !DEFAULT_SUITE_FILE.test(state.file.path)) classification = "heuristic";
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
  frame.candidates.push(decl);
}

/** Called when the walk leaves a class: keeps its test candidates. */
export function finishClass(state: PhpState, frame: ClassFrame): void {
  state.tests.push(...frame.candidates);
}
