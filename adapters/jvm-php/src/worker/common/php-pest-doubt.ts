/**
 * The doubt of a test in the response, for PHP and for a JVM test that may not run. A Pest test has no TESTS edge (the closure is not followed), and a PHPUnit or JVM test that calls
 * nothing of the request has none either, so the CONTAINS edge from its file is the one edge that shows whether the test is proven: it is `verified` for a test the reader is sure of,
 * and `heuristic` with the fixed reason of its framework for any other (`php/pest.ts`, `php/tests.ts` and, for the JVM, `common/derived-tests.ts` and the test readers decide, and keep
 * the answer as the classification of the test).
 */
import type { Ambiguity } from "../facts.js";
import type { TestDecl } from "../types.js";

/**
 * Why a Pest test is not proven: its name (the class is built from the path below the project root, which the request does not show for a file outside the tests directory of the workspace,
 * and a chained call, a file with a namespace or a describe group may be named as written only in part), or its existence (Pest loads a test file with `include_once`, so a test call that
 * follows a `return`, `throw` or `exit` that may be taken, in the file or in the `describe` closure that holds it, is registered only when that one was not taken).
 */
export const PEST_NAME_REASON =
  "the name of a Pest test class is built from the path below the project root (the directory that holds vendor/), which the request does not show for a file outside the tests directory of the workspace, and a chained call, a file with a namespace or a describe group may be named as written only in part, so Pest may list this test under another name; a test call that follows a return, throw or exit of its file or describe closure that may be taken is registered only when that one was not taken, so Pest may not list it at all";

/**
 * Why a PHPUnit test is not proven: PHPUnit lists the tests of the classes that a file declares when it is included, so a class inside a condition or after a `return`, `throw` or `exit` that
 * may be taken may not exist, and a method that is a test only by a doc comment, a simple attribute name, an inherited method that is not proven or a file the default suite does not load may not be listed.
 */
export const PHPUNIT_DOUBT_REASON =
  "PHPUnit lists the tests of the classes a file declares when it is loaded: this class may not be declared (it is inside a condition, or follows a return, throw or exit of its file that may be taken), or the method is a test only by a doc comment, a simple attribute name, an inherited method that is not proven or a file the default suite does not load, so PHPUnit may not list this test";

/** Why a test that the reader guessed from a class-level annotation, or whose `enabled` it cannot read, may not run. */
export const MAY_NOT_RUN_REASON =
  "the framework may not run this method, or may run it under another class (a class-level annotation of this class or of a superclass decides, an `enabled` is not a literal, or the annotation is not proven by the imports), and the request does not show which";

/**
 * The ambiguity of the CONTAINS edge of a test, or `undefined` when the test needs none (a test the reader is sure of). A `heuristic` Pest or PHPUnit test shows its doubt on this edge,
 * and so does a `heuristic` JVM test that the framework may not run (`mayNotRun`): such a test can have no TESTS edge (a body that calls nothing of the request), and the CONTAINS edge
 * would show it as a proven fact. A JVM test that is `heuristic` only because its framework rests on a simple name keeps a `verified` CONTAINS edge (the declaration is a fact).
 */
export function testContainsDoubt(test: TestDecl): Ambiguity | undefined {
  if (test.classification !== "heuristic") return undefined;
  if (test.framework === "pest") return { candidates: [test.qualifiedName], reason: PEST_NAME_REASON };
  if (test.framework === "phpunit") return { candidates: [test.qualifiedName], reason: PHPUNIT_DOUBT_REASON };
  return test.mayNotRun === true ? { candidates: [test.qualifiedName], reason: MAY_NOT_RUN_REASON } : undefined;
}
