import ts from "typescript";

import type { AnalysisContext } from "./analyzer-graph.js";
import { canonicalPath } from "./analyzer-primitives.js";
import { loadSitesIndex, testsRequireMain } from "./module-load-sites.js";
import { collectionOf } from "./test-collection.js";
import { mentionsTestBlocks } from "./test-titles.js";

const MAX_CHAIN = 24;
/** A directory that holds test support code: a module there that only test files load is a test helper. */
const TEST_DIRECTORY = /\/(tests?|__tests__|specs?|e2e|__mocks__|mocks?|__stubs__|stubs?|fakes?|__fakes__|__fixtures__|fixtures|testing|test-utils|test-helpers)\//;
/** The names the usual runners collect by default: a `__tests__` directory, `*.test.*` and `*.spec.*`. */
const TESTS_DIRECTORY_SEGMENT = /(?:^|\/)__tests__\//;
const TEST_FILE_SUFFIX = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const isTestFileName = (relativePath: string): boolean => TESTS_DIRECTORY_SEGMENT.test(relativePath) || TEST_FILE_SUFFIX.test(relativePath);

const TEST_BLOCK_ROOTS: ReadonlySet<string> = new Set(["describe", "xdescribe", "fdescribe", "context", "suite", "it", "xit", "fit", "test", "xtest", "specify"]);

/** True when a top-level statement of the file is a call of a test block (`describe(...)`, `it.skip(...)`, `test.each(...)(...)`): the file registers tests when a runner loads it. */
function hasTopLevelTestBlock(sourceFile: ts.SourceFile): boolean {
  return sourceFile.statements.some((statement) => {
    if (!ts.isExpressionStatement(statement)) return false;
    let callee: ts.Expression = statement.expression;
    while (ts.isCallExpression(callee) || ts.isPropertyAccessExpression(callee) || ts.isParenthesizedExpression(callee)) callee = callee.expression;
    return ts.isIdentifier(callee) && TEST_BLOCK_ROOTS.has(callee.text);
  });
}

/** Which files of the program are tests, and which modules only tests load. Nothing a test file does proves that the application does it. */
export class TestFiles {
  private readonly testOnly = new Map<ts.SourceFile, boolean>();

  constructor(private readonly context: AnalysisContext) {}

  /**
   * A file that is a test for route gating. The runner's collection decides when the worker models it; a file in a test directory or named
   * `*.test.*` / `*.spec.*` that mentions test blocks counts as a test whether or not the collection is modelled (a runner setting the worker
   * does not read, such as a `.mocharc.yml` `spec`, may collect it), and so does any file that calls a test block at its top level when the collection
   * is not modelled. Counting more files as tests only removes proofs.
   */
  isTestFile(sourceFile: ts.SourceFile): boolean {
    const entry = this.context.entries.get(canonicalPath(sourceFile.fileName));
    if (entry === undefined || sourceFile.isDeclarationFile || !mentionsTestBlocks(entry.content)) return false;
    const collection = collectionOf(this.context, entry, sourceFile);
    return collection.collected || isTestFileName(entry.relativePath) || TEST_DIRECTORY.test(`/${entry.relativePath}`) || (collection.unmodeled && hasTopLevelTestBlock(sourceFile));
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
