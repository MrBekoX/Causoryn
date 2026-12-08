/**
 * The doubt of a Pest test in the response. A Pest test has no TESTS edge (the closure is not followed), so the CONTAINS edge from its file is the one edge that shows whether the name
 * of the test is proven: it is `verified` for a plain call in the `tests` directory of the workspace root, and `heuristic` with this reason for any other Pest test (`php/pest.ts`
 * decides, and keeps the answer as the classification of the test).
 */
import type { Ambiguity } from "../facts.js";
import type { TestDecl } from "../types.js";

/** Why the name of a Pest test is not proven. */
export const PEST_NAME_REASON =
  "the name of a Pest test class is built from the path below the project root (the directory that holds vendor/), which the request does not show for a file outside the tests directory of the workspace, and a chained call, a file with a namespace or a describe group may be named as written only in part, so Pest may list this test under another name";

/** The ambiguity of the CONTAINS edge of a test, or `undefined` when the test needs none (a test that is not a Pest test, or a Pest test whose name is proven). */
export function testContainsDoubt(test: TestDecl): Ambiguity | undefined {
  return test.framework === "pest" && test.classification === "heuristic" ? { candidates: [test.qualifiedName], reason: PEST_NAME_REASON } : undefined;
}
