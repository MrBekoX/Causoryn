/**
 * PHPUnit tests. A method of a concrete class that has a parent class is a test when:
 * - its name starts with `test` (verified), or
 * - it has the attribute `#[PHPUnit\Framework\Attributes\Test]` (verified when an import or the full
 *   name proves it, heuristic when only the simple name `Test` is written), or
 * - its doc comment has `@test` (heuristic: annotations are deprecated in PHPUnit and may be stale).
 * The method must be public and have a body (a static method is a test too, and so is a data provider whose name starts with `test`: PHPUnit lists both). The class counts only when
 * it reaches one of `TEST_BASES` through its supertypes; the resolver checks that. The default suite loads the files named `*Test.php` only, so a test in any other file is `heuristic`.
 * A class that is declared inside a condition, or after a `return`, `throw` or `exit` of the file that may be taken, may not exist when PHPUnit loads the file (it includes the file and lists
 * the classes the file declared): its tests are `heuristic`, and so are the tests that a class of the file inherits (`outline.ts` marks the file).
 * A concrete class that inherits a test method from an abstract parent, a concrete parent or a trait has the test too (`common/php-inherited.ts`); the reader only marks the methods.
 */
import { TEST_BASES } from "../common/php-test-bases.js";
import type { TestDecl } from "../types.js";
import { identify, type AttributeInfo } from "./attributes.js";
import type { ClassFrame, PhpState } from "./state.js";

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

/**
 * How sure the marks of a method are that PHPUnit takes it for a test (the three marks of the header), whatever class holds it and whatever file it is in; `undefined` when it has none
 * or cannot be one (not public, no body). A class that inherits the method from a parent or a trait has the test (`common/php-inherited.ts`), so a method of an abstract class and of a
 * trait has the mark too (`SymbolDecl.testMarker`).
 */
export function markerOf(state: PhpState, facts: MethodFacts): "verified" | "heuristic" | undefined {
  if (!facts.isPublic || !facts.hasBody) return undefined;
  if (facts.name.startsWith("test")) return "verified";
  let classification: "verified" | "heuristic" | undefined;
  for (const attribute of facts.attributes) {
    const found = identify(state, attribute.written, TEST_ATTRIBUTE);
    if (found !== undefined) {
      classification = found;
      break;
    }
  }
  // A doc comment longer than the part that is read may hold `@test` past it: the method may be a test, so it is one at the heuristic level, never "no marker".
  if (classification === undefined && facts.doc !== undefined && (facts.doc.length > MAX_DOC_CHARS || DOC_TEST.test(facts.doc))) classification = "heuristic";
  return classification;
}

/** True for a file of a `tests` or `test` directory: test code and its bootstrap, which run in a program of their own (the include map does not read their sites, `includes.ts`). */
export function isTestSupportFile(path: string): boolean {
  return IN_TESTS_DIRECTORY.test(path);
}

/** True for a file that the default test suite does not load: anything outside a `tests`/`test` directory or not ending in `Test.php`. */
export function outsideDefaultSuite(path: string): boolean {
  return !IN_TESTS_DIRECTORY.test(path) || !DEFAULT_SUITE_FILE.test(path);
}

/** Looks at one method of a named class and remembers it as a test candidate. */
export function noteMethod(state: PhpState, frame: ClassFrame, facts: MethodFacts, marker: "verified" | "heuristic" | undefined): void {
  if (marker !== undefined) frame.testMarked = true;
  if (frame.kind !== "class" || !frame.hasBase || marker === undefined) return;
  // The default test suite loads the files of `tests` whose name ends in `Test.php`; any other name is loaded only when the configuration says so, which the files do not show.
  const classification = outsideDefaultSuite(state.file.path) || frame.undeclared === true ? "heuristic" : marker;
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
  // A parent class or a trait that holds tests and is declared after a `return`, `throw` or `exit` that may be taken exists only when that one was not (and PHPUnit 11 and 12 differ on whether
  // a class that follows a `return` is declared at all): it is a declaration under a condition, so the tests that a class gets from it are not sure (`SymbolDecl.conditional`).
  // A class or a trait that follows a `return`, `throw` or `goto` is conditional whatever it holds (`declarations.ts`); this marks the one that follows an `exit` or `die` and holds a test.
  // Only a trait and a class with an `extends` clause get here (`ClassFrame.afterExitAt`): a class with no parent never reaches a `TestCase`.
  const symbol = frame.afterExitAt === undefined ? undefined : state.symbols[frame.afterExitAt];
  if (frame.afterExitAt !== undefined && symbol !== undefined && frame.testMarked === true) state.symbols[frame.afterExitAt] = { ...symbol, conditional: true };
}
