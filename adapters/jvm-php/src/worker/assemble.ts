/**
 * Phase B of an analysis: turns the outlines of all files of a request into graph facts, in pure
 * JavaScript, with no parser. The emission order is the response budget priority: declarations and
 * CONTAINS, routes, CALLS and TESTS, then IMPORTS, INHERITS and IMPLEMENTS.
 */
import { budgetGuard, edgeFact } from "./common/edge-fact.js";
import { Hierarchy } from "./common/hierarchy.js";
import { emitHeritageEdges } from "./common/heritage-edges.js";
import { emitImportEdges } from "./common/imports.js";
import { CallResolver } from "./common/resolve-calls.js";
import { jvmNameDoubt } from "./common/jvm-names.js";
import { testContainsDoubt } from "./common/php-pest-doubt.js";
import { PhpLevels } from "./common/php-levels.js";
import { emitRoutes } from "./common/routes.js";
import { SymbolIndex, type ResolverSettings, type SymbolEntry } from "./common/symbols.js";
import { BUDGET_DIAGNOSTIC } from "./common/work-budget.js";
import { TestsEdgeEmitter, acceptTests, type AcceptedTest } from "./common/tests.js";
import type { Ambiguity, NodeRef, ResponseBuilder } from "./facts.js";
import type { LanguageSupport, OutlineFile } from "./types.js";

export type { ResolverSettings } from "./common/symbols.js";

/** The resolver settings a language support asks for. */
export function settingsOf(support: LanguageSupport): ResolverSettings {
  // PHP binds a call without a receiver to a function only (a method needs `$this->`, `self::` or
  // `static::`), inherits `__construct`, has no overloading (a call reaches the declaration of its
  // name whatever the argument count) and compares method and function names without regard to
  // case; Java and Kotlin bind such a call to the enclosing type first, do not inherit constructors
  // and choose among overloads by argument count.
  const php = support.language === "php";
  return {
    language: support.language,
    separator: support.separator,
    globalFunctionFallback: support.globalFunctionFallback ?? false,
    bareCallsReachMembers: !php,
    inheritedConstructors: php,
    traitsOverrideInherited: php,
    matchByName: php,
    foldNames: php,
  };
}

function fileRef(file: OutlineFile): NodeRef {
  return { kind: "File", qualifiedName: file.path, relativePath: file.path };
}

function emitDeclarations(index: SymbolIndex, builder: ResponseBuilder, accepted: readonly AcceptedTest[]): void {
  const testByKey = new Map<string, AcceptedTest>();
  for (const item of accepted) testByKey.set(`${item.file.path}\u0000${item.test.qualifiedName}`, item);
  const cyclomaticOf = new Map<string, number>();
  for (const file of index.files) {
    for (const symbol of file.symbols) {
      if (symbol.cyclomatic !== undefined && !cyclomaticOf.has(`${file.path}\u0000${symbol.qualifiedName}`)) {
        cyclomaticOf.set(`${file.path}\u0000${symbol.qualifiedName}`, symbol.cyclomatic);
      }
    }
  }

  // A CONTAINS edge is a fact of the declarations, `verified`; the one of a Pest test whose name is not proven is `heuristic` with the reason, because a Pest test has no other edge to show it.
  const contain = (file: OutlineFile, parent: string | undefined, entry: SymbolEntry, span: { startLine: number; endLine: number }, doubt?: Ambiguity): void => {
    const owner = parent === undefined ? undefined : index.entryOf(file.path, parent);
    const from = owner === undefined ? fileRef(file) : index.refOf(owner);
    builder.addEdge(
      edgeFact("CONTAINS", from, index.refOf(entry), doubt === undefined ? "verified" : "heuristic", { file, ...span }, "declaration inside its container", doubt === undefined ? {} : { ambiguity: doubt }),
    );
  };

  for (const file of index.files) {
    builder.addFileNode(file.path, file.hash);
  }
  for (const file of index.files) {
    if (builder.isStopped) return;
    for (const symbol of file.symbols) {
      const key = `${file.path}\u0000${symbol.qualifiedName}`;
      const entry = index.entryOf(file.path, symbol.qualifiedName);
      if (entry === undefined) continue;
      if (testByKey.has(key)) continue;
      builder.addNode({
        kind: symbol.kind,
        qualifiedName: symbol.qualifiedName,
        relativePath: file.path,
        span: symbol.span,
        attributes: symbol.cyclomatic === undefined ? {} : { cyclomatic: symbol.cyclomatic },
      });
      contain(file, symbol.parent, entry, symbol.span);
    }
    for (const { file: owner, test } of accepted) {
      if (owner !== file) continue;
      const entry = index.entryOf(file.path, test.qualifiedName);
      if (entry === undefined) continue;
      const cyclomatic = test.cyclomatic ?? cyclomaticOf.get(`${file.path}\u0000${test.qualifiedName}`);
      builder.addNode({
        kind: "Test",
        qualifiedName: test.qualifiedName,
        relativePath: file.path,
        span: test.span,
        attributes: { framework: test.framework, ...(cyclomatic === undefined ? {} : { cyclomatic }) },
      });
      contain(file, test.parent, entry, test.span, jvmNameDoubt(test) ?? testContainsDoubt(test));
    }
  }
}

/**
 * Emits every fact of the request into `builder`. The outlines may arrive in any order: they are
 * processed in path order, so the result does not depend on it.
 */
export function assembleFacts(outlines: readonly OutlineFile[], settings: ResolverSettings, builder: ResponseBuilder, onWork?: (steps: number) => void): void {
  const index = new SymbolIndex(outlines, settings);
  builder.setEdgeGuard(budgetGuard(index.budget));
  const hierarchy = new Hierarchy(index);
  // PHP: what a class has from its parents and traits is asked by the tests and by the routes; one memo serves both.
  const levels = settings.language === "php" ? new PhpLevels(index, hierarchy) : undefined;
  const accepted = acceptTests(index, hierarchy, () => builder.isStopped, levels);
  index.registerTests(accepted);

  emitDeclarations(index, builder, accepted);
  for (const file of index.files) {
    for (const warning of file.warnings) builder.addWarning(`${file.path}: ${warning}`);
  }
  if (builder.isStopped) return;
  emitRoutes(index, hierarchy, builder, levels);
  const testEdges = new TestsEdgeEmitter(index, builder, accepted);
  new CallResolver(index, hierarchy).resolveEach((call) => {
    builder.addEdge(call.fact);
    testEdges.visit(call);
    return !builder.isTruncated && !builder.isStopped;
  });
  emitImportEdges(index, builder);
  emitHeritageEdges(index, builder);
  // One announcement per request: the calls that came after the budget was spent were reported without a lookup.
  if (index.budget.spent) builder.addDiagnostic({ relativePath: "", code: "ADAPTER_INTERNAL", message: BUDGET_DIAGNOSTIC, line: 0 });
  onWork?.(index.budget.steps);
}
