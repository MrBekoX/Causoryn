/**
 * Test-only language supports for the tree-sitter worker core (never shipped).
 *
 * The production registry is empty until the language tasks register their analyzers, so the core
 * tests and the hostile suite use these supports. They parse with the real grammars, walk the whole
 * tree with the worker's iterative walk (so the depth cap and the work budget apply) and report one
 * synthetic class per file that walked without being cut off. They produce no other facts.
 */
import { walkPreOrder } from "../../adapters/jvm-php/src/worker/walk.js";
import type {
  LanguageSupport,
  OutlineFile,
  SourceFile,
  TreeCursorLike,
  TreeSitterLanguage,
  WalkLimits,
} from "../../adapters/jvm-php/src/worker/types.js";

/** What the last walk of the parse-only support saw (observable in tests that run in-process). */
export interface ParseOnlyStats {
  nodes: number;
  errorNodes: number;
  maxDepth: number;
}

/** Name of the synthetic class of a file: the file stem with every non-identifier character replaced. */
export function syntheticClassName(filePath: string): string {
  const stem = (filePath.split("/").pop() ?? filePath).replace(/\.[^.]*$/u, "");
  return stem.replace(/[^A-Za-z0-9_]/gu, "_");
}

function outlineOf(
  language: TreeSitterLanguage,
  root: TreeCursorLike,
  file: SourceFile,
  limits: WalkLimits,
  stats: ParseOnlyStats,
): OutlineFile {
  stats.nodes = 0;
  stats.errorNodes = 0;
  stats.maxDepth = 0;
  walkPreOrder(root, limits, (cursor, depth) => {
    stats.nodes += 1;
    if (depth > stats.maxDepth) stats.maxDepth = depth;
    if (cursor.nodeType === "ERROR" || cursor.nodeIsMissing) stats.errorNodes += 1;
    return true;
  });
  const cut = limits.outcome.depthExceeded || limits.outcome.workExceeded;
  const name = syntheticClassName(file.path);
  return {
    path: file.path,
    language,
    hash: file.hash,
    namespace: "",
    symbols: cut
      ? []
      : [{ kind: "Class", qualifiedName: name, name, span: { startLine: 1, endLine: 1 } }],
    imports: [],
    heritage: [],
    callSites: [],
    tests: [],
    routes: [],
    referencedNames: [],
    warnings: [],
  };
}

/** A parse-only support for `language` (same grammar file, flags and separator a real one would have). */
export function parseOnlyLanguage(
  language: TreeSitterLanguage,
  stats: ParseOnlyStats = { nodes: 0, errorNodes: 0, maxDepth: 0 },
): LanguageSupport {
  return {
    language,
    analyzerId: `${language}-worker`,
    grammarFile: `tree-sitter-${language}.wasm`,
    v8Flags: language === "kotlin" ? ["--liftoff-only", "--max-semi-space-size=4"] : ["--max-semi-space-size=8"],
    separator: language === "php" ? "\\" : ".",
    routeDetection: "none",
    unsupportedConstructs: ["everything (parse-only test support)"],
    outline: (root, file, limits) => outlineOf(language, root, file, limits, stats),
  };
}

/** The registry the test entry passes to the worker. */
export function parseOnlyLanguages(): Readonly<Partial<Record<TreeSitterLanguage, LanguageSupport>>> {
  return {
    java: parseOnlyLanguage("java"),
    kotlin: parseOnlyLanguage("kotlin"),
    php: parseOnlyLanguage("php"),
  };
}
