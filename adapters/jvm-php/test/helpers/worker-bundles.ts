/**
 * The worker bundles the live tests run the adapter against: the test-only bundle (real runtime
 * and grammars, parse-only language supports, always available after the global setup) and the
 * production bundle (only the languages that are registered in the worker).
 */
import path from "node:path";
import type { TreeSitterLanguage } from "@causoryn/domain";
import { LANGUAGES } from "../../src/worker/languages.js";
import { WORKER_DIST_DIR } from "../../../../tests/helpers/tree-sitter-worker-process.js";

export interface LiveBundle {
  readonly name: "test-only bundle" | "production bundle";
  readonly workerPath: string;
  /** Languages this bundle can analyze (the production bundle: the registered ones). */
  readonly languages: ReadonlySet<TreeSitterLanguage>;
}

const ALL: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

export const TEST_BUNDLE: LiveBundle = {
  name: "test-only bundle",
  workerPath: path.join(WORKER_DIST_DIR, "test-worker.mjs"),
  languages: new Set(ALL),
};

export const PRODUCTION_BUNDLE: LiveBundle = {
  name: "production bundle",
  workerPath: path.join(WORKER_DIST_DIR, "worker.mjs"),
  languages: new Set(ALL.filter((language) => LANGUAGES[language] !== undefined)),
};

export const BUNDLES: readonly LiveBundle[] = [TEST_BUNDLE, PRODUCTION_BUNDLE];

/** Languages registered in the production worker at the time the test file was loaded. */
export const REGISTERED: readonly TreeSitterLanguage[] = ALL.filter((language) => LANGUAGES[language] !== undefined);
