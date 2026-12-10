import ts from "typescript";

import type { AnalysisContext } from "./analyzer-graph.js";
import { canonicalPath } from "./analyzer-primitives.js";
import { loadSitesIndex, testsRequireMain } from "./module-load-sites.js";
import { collectionOf } from "./test-collection.js";
import { mentionsTestBlocks } from "./test-titles.js";

const MAX_CHAIN = 24;
/** A directory that holds test support code: a module there that only test files load is a test helper. */
const TEST_DIRECTORY = /\/(tests?|__tests__|specs?|e2e|__mocks__|__fixtures__|fixtures|testing|test-utils|test-helpers)\//;
/** The names the usual runners collect by default: a `__tests__` directory, `*.test.*` and `*.spec.*`. */
const TEST_FILE_NAME = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/** Which files of the program are tests, and which modules only tests load. Nothing a test file does proves that the application does it. */
export class TestFiles {
  private readonly testOnly = new Map<ts.SourceFile, boolean>();

  constructor(private readonly context: AnalysisContext) {}

  /**
   * A file the test collection classifies as a test. When the runner's collection is not modelled (the Jest configuration sets
   * `roots` or `preset`, for example) a file that mentions test blocks counts as a test when its path matches the runners' usual names.
   */
  isTestFile(sourceFile: ts.SourceFile): boolean {
    const entry = this.context.entries.get(canonicalPath(sourceFile.fileName));
    if (entry === undefined || sourceFile.isDeclarationFile || !mentionsTestBlocks(entry.content)) return false;
    const collection = collectionOf(this.context, entry, sourceFile);
    return collection.collected || (collection.unmodeled && TEST_FILE_NAME.test(entry.relativePath));
  }

  /** True when the file sits in a test directory, has load sites, and every one is in a test file or in a module that only test files load (a helper); a module that tests `require.main === module` is an entry instead. */
  loadedOnlyByTests(file: ts.SourceFile, seen: Set<ts.SourceFile> = new Set<ts.SourceFile>()): boolean {
    const top = seen.size === 0;
    const known = this.testOnly.get(file);
    if (known !== undefined && top) return known;
    const loads = loadSitesIndex(this.context).get(file);
    let result = false;
    if (loads !== undefined && loads.length > 0 && TEST_DIRECTORY.test(`/${this.context.entries.get(canonicalPath(file.fileName))?.relativePath ?? ""}`) && !seen.has(file) && seen.size < MAX_CHAIN && !testsRequireMain(file)) {
      seen.add(file);
      result = loads.every((load) => {
        const from = load.getSourceFile();
        return this.isTestFile(from) || this.loadedOnlyByTests(from, seen);
      });
    }
    if (top) this.testOnly.set(file, result);
    return result;
  }
}
