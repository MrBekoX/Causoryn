/**
 * Test declarations (`describe` / `it` / `test` and their aliases) of a JavaScript or
 * TypeScript test file: which files a runner collects (test-collection.ts), the
 * name a runner prints for each test (every enclosing suite title, `.each`
 * rows expanded), and the facts that make a test's edges only candidates (a
 * mocked module, a spied function, a skipped test, a test excluded by `.only`).
 *
 * A block whose title the request does not determine (a variable, a template
 * with expressions, a table row that is not a literal), a block of a helper
 * function the request never calls, and the children of a suite the runner does
 * not list declare no Test: the worker never prints a shortened name.
 */

import ts from "typescript";

import { evidenceFor, lazySlot, type AnalysisContext, type NodeRecord, type SourceEntry } from "./analyzer-graph.js";
import { boundName, canonicalPath, ChosenChildren, toPosix, unwrapAliasSymbol, walkPreOrder } from "./analyzer-primitives.js";
import { resolveInternalCallableRecord, resolveSymbolRecord } from "./symbol-resolution.js";
import { collectionOf, type Runner } from "./test-collection.js";
import { setupFilesOf } from "./test-setup-files.js";
import { expandEachTitles, mentionsTestBlocks, parseBlockCallee, readTitle, type BlockCallee } from "./test-titles.js";

/** Why the edges of a test are candidates, by the test's node; absent for a test whose body runs the real code. */
const CAVEATS_SLOT = "testCaveats";
const NAMED_HANDLERS_SLOT = "testNamedHandlers";

interface NamedTestHandlerBinding {
  readonly tests: readonly NodeRecord[];
  readonly handler: ts.Identifier;
}

export interface TestCaveats {
  readonly bodyOf: Map<NodeRecord, string>;
  /** Per test file: resolved files whose module is mocked, and the names of spied functions (`"*"`: any). */
  readonly mocked: Map<string, TestFileMocks>;
}

interface MockSet {
  readonly files: Set<string>;
  readonly spied: Set<string>;
}

/** What replaces code in the tests of one file: its own mocks and spies, and those of the setup files of the runner configuration. */
interface TestFileMocks extends MockSet {
  readonly setup: MockSet & { unreadable?: string };
}

/** The caveats the walk of the test files collected, or undefined while no test file has been walked. */
function peekCaveats(context: AnalysisContext): TestCaveats | undefined {
  const caveats: unknown = context.lazy[CAVEATS_SLOT];
  return caveats === undefined ? undefined : lazySlot<TestCaveats>(context, CAVEATS_SLOT, () => ({ bodyOf: new Map(), mocked: new Map() }));
}

interface Scope {
  readonly paths: readonly string[];
  readonly blocked: boolean;
  readonly skipped: boolean;
  readonly focused: boolean;
  readonly helper: ts.Node | undefined;
}

const MAX_EACH_PATHS = 64;
const MOCK_CALLEES: ReadonlySet<string> = new Set(["mock", "doMock", "unstable_mockModule", "setMock"]);
const SPY_CALLEES: ReadonlySet<string> = new Set(["spyOn", "replaceProperty", "stub"]);

/** True when `argument` names a function the request declares: a function declaration, or a `const` holding an arrow or function expression (`it("x", handler)` hands `handler` to the runner as the test body). */
function isFunctionReference(context: AnalysisContext, argument: ts.Expression): boolean {
  if (!ts.isIdentifier(argument)) return false;
  const symbol = unwrapAliasSymbol(context.checker, context.checker.getSymbolAtLocation(argument));
  const declarations = symbol?.getDeclarations() ?? [];
  if (declarations.length === 0 || !declarations.every((declaration) => context.entries.has(toPosixKey(declaration)))) return false;
  return declarations.every((declaration) => {
    if (ts.isFunctionDeclaration(declaration)) return declaration.body !== undefined || declarations.length > 1;
    if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return false;
    if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0) return false;
    return ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer);
  });
}

function toPosixKey(declaration: ts.Declaration): string {
  return canonicalPath(declaration.getSourceFile().fileName);
}

function findLastCallbackArgument(args: readonly ts.Expression[]): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (let index = args.length - 1; index >= 1; index -= 1) {
    const candidate = args[index];
    if (candidate !== undefined && (ts.isArrowFunction(candidate) || ts.isFunctionExpression(candidate))) return candidate;
  }
  return undefined;
}

/** True when an options argument (`{ skip: true }`, `{ todo: "later" }`) skips the block (node:test, Vitest). */
function optionSkips(call: ts.CallExpression): boolean {
  for (const argument of call.arguments.slice(1)) {
    if (!ts.isObjectLiteralExpression(argument)) continue;
    for (const property of argument.properties) {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
      if (property.name.text !== "skip" && property.name.text !== "todo") continue;
      if (property.initializer.kind !== ts.SyntaxKind.FalseKeyword) return true;
    }
  }
  return false;
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function isReferencedElsewhere(context: AnalysisContext, nameNode: ts.Identifier): boolean {
  const { checker } = context;
  const symbol = checker.getSymbolAtLocation(nameNode);
  if (symbol === undefined) return true;
  const text = nameNode.text;
  for (const entry of context.entryByRelativePath.values()) {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined || !entry.content.includes(text)) continue;
    let found = false;
    walkPreOrder<undefined>(sourceFile, undefined, (node) => {
      if (found) return undefined;
      if (ts.isIdentifier(node) && node.text === text && node !== nameNode) {
        const parent = node.parent;
        const candidate = ts.isShorthandPropertyAssignment(parent) && parent.name === node
          ? checker.getShorthandAssignmentValueSymbol(parent)
          : unwrapAliasSymbol(checker, checker.getSymbolAtLocation(node));
        if (candidate === symbol) found = true;
      }
      return undefined;
    });
    if (found) return true;
  }
  return false;
}

/** True when the function that holds a block may run: it is invoked or handed over, exported, or referenced somewhere in the request. */
function helperRuns(context: AnalysisContext, helper: ts.Node, memo: Map<ts.Node, boolean>): boolean {
  const known = memo.get(helper);
  if (known !== undefined) return known;
  const result = helperRunsUncached(context, helper);
  memo.set(helper, result);
  return result;
}

function helperRunsUncached(context: AnalysisContext, helper: ts.Node): boolean {
  let outer: ts.Node = helper;
  while (outer.parent !== undefined && ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
  const parent = outer.parent;
  if (parent === undefined) return true;
  if (ts.isCallExpression(parent)) return true; // an IIFE, or a callback some call receives
  if (ts.isFunctionDeclaration(helper) && helper.name !== undefined) {
    if (helper.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true) return true;
    return isReferencedElsewhere(context, helper.name);
  }
  if (ts.isVariableDeclaration(parent) && parent.initializer === outer && ts.isIdentifier(parent.name)) {
    return isReferencedElsewhere(context, parent.name);
  }
  return true;
}

const SKIP_REASON = "The test is skipped (skip/todo), so its body does not run and the edge is only a candidate.";
const ONLY_REASON = "Another test of the file is marked only, so this test is excluded from the run and the edge is only a candidate.";
const MOCK_REASON = "The test file mocks this module (mock/doMock), so the test body runs the replacement and the edge is only a candidate.";
const SPY_REASON = "The test file replaces this function (spyOn/stub), so the call runs the replacement and the edge is only a candidate.";
const SETUP_MOCK_REASON = "A setup file of the runner configuration mocks this module (mock/doMock), so the test body runs the replacement and the edge is only a candidate.";
const SETUP_SPY_REASON = "A setup file of the runner configuration replaces this function (spyOn/stub), so the call runs the replacement and the edge is only a candidate.";

function noteMockOrSpy(context: AnalysisContext, entry: SourceEntry, call: ts.CallExpression, info: MockSet): void {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return;
  const owner = callee.expression.text;
  const method = callee.name.text;
  if ((owner === "jest" || owner === "vi") && MOCK_CALLEES.has(method)) {
    const specifier = call.arguments[0];
    if (specifier === undefined || !(ts.isStringLiteral(specifier) || ts.isNoSubstitutionTemplateLiteral(specifier))) {
      info.files.add("*");
      return;
    }
    const resolved = context.resolveModule(specifier.text, entry.absolutePath);
    info.files.add(resolved === undefined ? `unresolved:${specifier.text}` : toPosix(resolved.resolvedFileName));
    return;
  }
  if ((owner === "jest" || owner === "vi" || owner === "sinon") && SPY_CALLEES.has(method)) {
    const name = call.arguments[1];
    if (name !== undefined && (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))) info.spied.add(name.text);
    else info.spied.add("*");
  }
}

/** The reason a call from `test` to `targetEntryPath`'s function `targetName` is only a candidate, or undefined when the real code runs. */
export function testEdgeCaveat(
  context: AnalysisContext,
  test: NodeRecord,
  callerPath: string,
  target: NodeRecord,
): string | undefined {
  const caveats = peekCaveats(context);
  if (caveats === undefined) return undefined;
  const own = caveats.bodyOf.get(test);
  if (own !== undefined) return own;
  const info = caveats.mocked.get(callerPath);
  if (info === undefined) return undefined;
  const targetPath = target.node.relativePath;
  const targetEntry = targetPath === undefined ? undefined : context.entryByRelativePath.get(targetPath);
  if (info.files.has("*") || (targetEntry !== undefined && info.files.has(toPosix(targetEntry.absolutePath)))) return MOCK_REASON;
  const last = target.node.qualifiedName.split(".").pop() ?? target.node.qualifiedName;
  if (info.spied.has("*") || info.spied.has(last)) return SPY_REASON;
  if (info.setup.unreadable !== undefined) return `The runner configuration lists setup files the worker cannot fully read (${info.setup.unreadable}), so a mock they register is not known and the edge is only a candidate.`;
  if (info.setup.files.has("*") || (targetEntry !== undefined && info.setup.files.has(toPosix(targetEntry.absolutePath)))) return SETUP_MOCK_REASON;
  if (info.setup.spied.has("*") || info.setup.spied.has(last)) return SETUP_SPY_REASON;
  return undefined;
}

export function extractTestDefinitions(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  fileNode: NodeRecord,
  addContains: (from: NodeRecord, to: NodeRecord, node: ts.Node, rationale: string) => void,
): void {
  if (sourceFile.isDeclarationFile || !mentionsTestBlocks(entry.content)) return;
  const collection = collectionOf(context, entry, sourceFile);
  if (!collection.collected) return;
  const { assembler, testCallbacks, testBlockCalls, checker } = context;
  const runners: ReadonlySet<Runner> = collection.runners;
  const jestOnly = runners.size === 1 && runners.has("jest");
  const caveats = lazySlot<TestCaveats>(context, CAVEATS_SLOT, () => ({ bodyOf: new Map(), mocked: new Map() }));
  const setupMocks: MockSet & { unreadable?: string } = { files: new Set<string>(), spied: new Set<string>() };
  const setup = setupFilesOf(context, runners, entry.relativePath);
  if (setup.unreadable !== undefined) {
    setupMocks.unreadable = setup.unreadable;
    const warned = lazySlot(context, "setupWarned", () => new Set<string>());
    if (!warned.has(setup.unreadable)) {
      warned.add(setup.unreadable);
      assembler.addWarning(`Test setup not modeled: ${setup.unreadable}; the mocks the setup files register are not known, so the TESTS and CALLS edges of the tests it covers are heuristic.`);
    }
  }
  for (const setupEntry of setup.entries) {
    const setupSource = setupEntry.sourceFile;
    if (setupSource === undefined) continue;
    walkPreOrder<undefined>(setupSource, undefined, (node) => {
      if (ts.isCallExpression(node)) noteMockOrSpy(context, setupEntry, node, setupMocks);
      return undefined;
    });
  }
  const info: TestFileMocks = { files: new Set<string>(), spied: new Set<string>(), setup: setupMocks };
  caveats.mocked.set(entry.relativePath, info);
  const emitted: Array<{ record: NodeRecord; skipped: boolean; focused: boolean }> = [];
  let hasOnly = false;
  const helperMemo = new Map<ts.Node, boolean>();

  const join = (path: string, title: string): string => (path === "" ? title : `${path} > ${title}`);

  const blockOf = (call: ts.CallExpression): { callee: BlockCallee; callback: ts.ArrowFunction | ts.FunctionExpression | undefined; namedHandler?: ts.Identifier } | undefined => {
    const callee = parseBlockCallee(call.expression);
    if (callee === undefined || call.arguments.length === 0) return undefined;
    const callback = findLastCallbackArgument(call.arguments);
    if (callback === undefined) {
      // A test whose body is a named function reference (`it("x", handler)`); a suite body must be written out.
      const last = call.arguments.length >= 2 ? call.arguments[call.arguments.length - 1] : undefined;
      if (callee.block === "test" && last !== undefined && ts.isIdentifier(last) && isFunctionReference(context, last)) {
        return { callee, callback, namedHandler: last };
      }
    }
    if (callback === undefined && !(callee.block === "test" && callee.mods.has("todo") && call.arguments.length === 1)) return undefined;
    if (callback !== undefined && call.arguments.length < 2) return undefined;
    return { callee, callback };
  };

  walkPreOrder<Scope>(
    sourceFile,
    { paths: [""], blocked: false, skipped: false, focused: false, helper: undefined },
    (node, scope) => {
      if (!ts.isCallExpression(node)) {
        // A block under a condition is registered only when the condition holds at run time, which the request does not decide.
        const conditional: Scope = { ...scope, blocked: true };
        if (ts.isIfStatement(node)) {
          const branches: Array<readonly [ts.Node, Scope]> = [[node.expression, scope], [node.thenStatement, conditional]];
          if (node.elseStatement !== undefined) branches.push([node.elseStatement, conditional]);
          return new ChosenChildren<Scope>(branches);
        }
        if (ts.isConditionalExpression(node)) {
          return new ChosenChildren<Scope>([[node.condition, scope], [node.whenTrue, conditional], [node.whenFalse, conditional]]);
        }
        if (
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
        ) {
          return new ChosenChildren<Scope>([[node.left, scope], [node.right, conditional]]);
        }
        return isFunctionLike(node) ? { ...scope, helper: node } : scope;
      }
      noteMockOrSpy(context, entry, node, info);
      const block = blockOf(node);
      if (block === undefined) return scope;
      const { callee, callback, namedHandler } = block;
      testBlockCalls.add(node);

      const ownOnly = callee.mods.has("only");
      if (ownOnly) hasOnly = true;
      const ownSkip = callee.mods.has("skip") || callee.mods.has("todo") || optionSkips(node);
      const skipped = scope.skipped || ownSkip || callee.mods.has("conditional");
      const focused = scope.focused || ownOnly;

      let titles: string[] | undefined;
      const title = readTitle(checker, node.arguments[0] as ts.Expression);
      if (title !== undefined && title.trim().length > 0 && !callee.unmodeled) {
        titles = callee.each === undefined ? [title] : expandEachTitles(callee.each, title, jestOnly, runners.has("jest"));
      }
      const runs = scope.helper === undefined || helperRuns(context, scope.helper, helperMemo);
      let blocked = scope.blocked || titles === undefined || !runs;
      let paths: string[] = [];
      if (!blocked && titles !== undefined) {
        for (const parent of scope.paths) for (const own of titles) paths.push(join(parent, own));
        if (paths.length > MAX_EACH_PATHS) {
          blocked = true;
          paths = [];
        }
      }
      // node:test lists no test of a skipped suite; Jest, Vitest and Mocha list them as pending.
      if (callee.block === "suite" && ownSkip && runners.has("node")) blocked = true;

      if (callee.block === "suite") {
        const bodyScope: Scope = { paths: blocked ? scope.paths : paths, blocked, skipped, focused, helper: scope.helper };
        const children: Array<readonly [ts.Node, Scope]> = [[node.expression, scope]];
        for (const argument of node.arguments) {
          children.push(argument === callback && callback !== undefined ? [callback.body, bodyScope] : [argument, scope]);
        }
        return new ChosenChildren<Scope>(children);
      }

      const blockRecords: NodeRecord[] = [];
      if (!blocked) {
        for (const path of paths) {
          const record = assembler.ensureNode({
            kind: "Test",
            qualifiedName: boundName(path),
            relativePath: entry.relativePath,
            language: entry.language,
            ...(callback === undefined ? {} : { bodyOwner: callback }),
          });
          addContains(fileNode, record, node, `CONTAINS: test definition '${record.node.qualifiedName}' in ${entry.relativePath}, matched by AST span evidence.`);
          emitted.push({ record, skipped, focused });
          blockRecords.push(record);
        }
        if (blockRecords.length > 0 && callback !== undefined) {
          const existing = testCallbacks.get(callback);
          testCallbacks.set(callback, existing === undefined ? blockRecords : [...existing, ...blockRecords]);
        } else if (blockRecords.length > 0 && namedHandler !== undefined) {
          const bindings = lazySlot(context, NAMED_HANDLERS_SLOT, () => new Map<ts.CallExpression, NamedTestHandlerBinding>());
          bindings.set(node, { tests: blockRecords, handler: namedHandler });
        }
      }
      const children: Array<readonly [ts.Node, Scope]> = [[node.expression, scope]];
      for (const argument of node.arguments) {
        children.push([argument === callback && callback !== undefined ? callback.body : argument, scope]);
      }
      return new ChosenChildren<Scope>(children);
    },
  );

  for (const { record, skipped, focused } of emitted) {
    if (skipped) caveats.bodyOf.set(record, SKIP_REASON);
    else if (hasOnly && !focused) caveats.bodyOf.set(record, ONLY_REASON);
  }
}

/**
 * Emits `CALLS` and `TESTS` edges for a BDD test registered with a named
 * function reference (`it("title", handler)`). Called during Phase 3 once all
 * declarations across the workspace are registered.
 */
export function emitNamedTestHandlerEdges(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  call: ts.CallExpression,
): void {
  const bindings = context.lazy[NAMED_HANDLERS_SLOT] as Map<ts.CallExpression, NamedTestHandlerBinding> | undefined;
  const binding = bindings?.get(call);
  if (binding === undefined) return;
  const rawSymbol = context.checker.getSymbolAtLocation(binding.handler);
  const symbol = unwrapAliasSymbol(context.checker, rawSymbol);
  const declaration = symbol?.getDeclarations()?.[0];
  for (const testRecord of binding.tests) {
    const target =
      resolveSymbolRecord(context, entry, rawSymbol, declaration) ??
      resolveInternalCallableRecord(context, symbol, testRecord);
    if (target === undefined || target.node.kind === "Test") continue;
    const caveat = testEdgeCaveat(context, testRecord, entry.relativePath, target);
    const resolution = caveat === undefined ? "verified" : "heuristic";
    const ambiguity = caveat === undefined ? undefined : { candidates: [target.node.qualifiedName], reason: caveat };
    context.assembler.addEdge({
      kind: "CALLS",
      from: testRecord,
      to: target,
      resolution,
      ...(ambiguity === undefined ? {} : { ambiguity }),
      evidence: evidenceFor(
        entry,
        sourceFile,
        call,
        "semantic-symbol",
        resolution === "verified"
          ? `CALLS: test ${testRecord.node.qualifiedName} registers named handler ${target.node.qualifiedName} (verified).`
          : `CALLS: test ${testRecord.node.qualifiedName} registers named handler ${target.node.qualifiedName}, but the test does not run that code as written (heuristic).`,
      ),
    });
    context.assembler.addEdge({
      kind: "TESTS",
      from: testRecord,
      to: target,
      resolution,
      ...(ambiguity === undefined ? {} : { ambiguity }),
      evidence: evidenceFor(
        entry,
        sourceFile,
        call,
        "semantic-symbol",
        resolution === "verified"
          ? `TESTS: test ${testRecord.node.qualifiedName} executes named handler ${target.node.qualifiedName} (verified).`
          : `TESTS: test ${testRecord.node.qualifiedName} executes named handler ${target.node.qualifiedName}, but the test does not run that code as written (heuristic).`,
      ),
    });
  }
}
