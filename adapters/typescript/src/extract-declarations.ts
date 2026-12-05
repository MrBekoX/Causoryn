import ts from "typescript";

import type { NodeKind } from "@causoryn/domain";

import {
  evidenceFor,
  withLocation,
  type AnalysisContext,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import {
  boundName,
  ChosenChildren,
  isStaticRequireCall,
  matchCjsExportAssignment,
  toPosix,
  unwrapParenthesizedExpression,
  walkPreOrder,
} from "./analyzer-primitives.js";

/* ------------------------------------------------------------------ */
/* Faz 1: CONTAINS + symbol registry                                   */
/* ------------------------------------------------------------------ */

function tryRegisterClassExpression(
  context: AnalysisContext,
  entry: SourceEntry,
  statement: ts.VariableStatement,
  declaration: ts.VariableDeclaration,
  fileNode: NodeRecord,
  addContains: (from: NodeRecord, to: NodeRecord, node: ts.Node, rationale: string) => void,
  registerWithSymbol: (symbol: ts.Symbol | undefined, record: NodeRecord) => void,
  registerMembers: (
    stmt: ts.ClassLikeDeclaration | ts.InterfaceDeclaration,
    ownerRecord: NodeRecord,
    ownerKind: NodeKind,
  ) => void,
): boolean {
  if (!ts.isIdentifier(declaration.name)) return false;
  const unwrappedInit = unwrapParenthesizedExpression(declaration.initializer);
  if (unwrappedInit === undefined || !ts.isClassExpression(unwrappedInit)) return false;

  const { assembler, checker } = context;
  const classRecord = assembler.ensureNode({
    kind: "Class",
    qualifiedName: declaration.name.text,
    relativePath: entry.relativePath,
    language: entry.language,
  });
  registerWithSymbol(checker.getSymbolAtLocation(declaration.name), classRecord);
  if (unwrappedInit.name !== undefined) {
    registerWithSymbol(checker.getSymbolAtLocation(unwrappedInit.name), classRecord);
  }
  context.declarationNodes.set(unwrappedInit, classRecord);
  addContains(
    fileNode,
    classRecord,
    statement,
    `CONTAINS: class expression ${classRecord.node.qualifiedName} in ${entry.relativePath}, matched by AST span evidence.`,
  );
  registerMembers(unwrappedInit, classRecord, "Class");
  return true;
}

/** HIGH-2: Üst düzey CommonJS export atamalarını (`exports.fn`, `module.exports.fn`, `module.exports = function name`) düğüm + registry olarak çıkarır. */
function extractCjsExportStatement(
  context: AnalysisContext,
  entry: SourceEntry,
  statement: ts.Statement,
  fileNode: NodeRecord,
  addContains: (from: NodeRecord, to: NodeRecord, node: ts.Node, rationale: string) => void,
  registerWithSymbol: (symbol: ts.Symbol | undefined, record: NodeRecord) => void,
): void {
  if (!ts.isExpressionStatement(statement)) return;
  if (!ts.isBinaryExpression(statement.expression)) return;
  const match = matchCjsExportAssignment(statement.expression);
  if (match === undefined) return;

  const { assembler, checker } = context;
  const record = assembler.ensureNode({
    kind: match.kind,
    qualifiedName: match.exportName,
    relativePath: entry.relativePath,
    language: entry.language,
    bodyOwner: match.rhs,
  });

  const rhsName = ts.getNameOfDeclaration(match.rhs);
  registerWithSymbol(checker.getSymbolAtLocation(rhsName ?? match.rhs), record);
  if (rhsName !== undefined) {
    registerWithSymbol(checker.getSymbolAtLocation(match.rhs), record);
  }
  registerWithSymbol(checker.getSymbolAtLocation(match.lhs), record);
  if (ts.isPropertyAccessExpression(match.lhs)) {
    registerWithSymbol(checker.getSymbolAtLocation(match.lhs.name), record);
  }

  addContains(
    fileNode,
    record,
    statement,
    `CONTAINS: CommonJS export ${record.node.qualifiedName} in ${entry.relativePath}, matched by AST span evidence.`,
  );
}

const TEST_AFFINITY_MARKERS: readonly string[] = [".test", ".spec", ".tests"];
const TEST_AFFINITY_SUFFIXES: readonly string[] = ["Tests", "Test", "Spec"];
const BDD_MODIFIERS: ReadonlySet<string> = new Set(["only", "skip"]);

/**
 * Test-affinity TypeScript dosyası denetimi (preflight testAffinityBase +
 * `__tests__` dizin segmenti uyumu). Üretim dosyalarındaki `test(...)` /
 * `it(...)` çağrıları bu kapı sayesinde test bloğu olarak yorumlanmaz.
 */
function isTestAffinityTypeScriptFile(relativePath: string): boolean {
  const segments = toPosix(relativePath).split("/");
  if (segments.includes("node_modules")) return false;
  const basename = segments[segments.length - 1] ?? "";
  if (
    basename.endsWith(".d.ts") ||
    basename.endsWith(".d.mts") ||
    basename.endsWith(".d.cts")
  ) {
    return false;
  }
  let stem: string | undefined;
  for (const ext of [".tsx", ".ts", ".mts", ".cts", ".jsx", ".js", ".mjs", ".cjs"]) {
    if (basename.length > ext.length && basename.endsWith(ext)) {
      stem = basename.slice(0, basename.length - ext.length);
      break;
    }
  }
  if (stem === undefined) return false;
  if (segments.slice(0, -1).includes("__tests__")) return true;
  for (const marker of TEST_AFFINITY_MARKERS) {
    if (stem.length > marker.length && stem.endsWith(marker)) return true;
  }
  for (const suffix of TEST_AFFINITY_SUFFIXES) {
    if (stem.length > suffix.length && stem.endsWith(suffix)) return true;
  }
  return false;
}

interface BddBlockMatch {
  readonly title: string;
  readonly callback: ts.ArrowFunction | ts.FunctionExpression;
}

function extractStaticNonEmptyTitle(
  arg: ts.Expression | undefined,
): string | undefined {
  if (arg === undefined) return undefined;
  if (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) {
    return undefined;
  }
  if (arg.text.trim().length === 0) return undefined;
  return arg.text;
}

function findLastCallbackArgument(
  args: readonly ts.Expression[],
): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (let index = args.length - 1; index >= 1; index -= 1) {
    const candidate = args[index];
    if (
      candidate !== undefined &&
      (ts.isArrowFunction(candidate) || ts.isFunctionExpression(candidate))
    ) {
      return candidate;
    }
  }
  return undefined;
}

function isSuiteCallee(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) return callee.text === "describe";
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "describe"
  ) {
    return BDD_MODIFIERS.has(callee.name.text);
  }
  return false;
}

function isTestCallee(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) {
    return callee.text === "it" || callee.text === "test";
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    (callee.expression.text === "it" || callee.expression.text === "test")
  ) {
    return BDD_MODIFIERS.has(callee.name.text);
  }
  return false;
}

function matchSuiteCall(call: ts.CallExpression): BddBlockMatch | undefined {
  if (!isSuiteCallee(call.expression) || call.arguments.length < 2) {
    return undefined;
  }
  const title = extractStaticNonEmptyTitle(call.arguments[0]);
  if (title === undefined) return undefined;
  const callback = findLastCallbackArgument(call.arguments);
  if (callback === undefined) return undefined;
  return { title, callback };
}

function matchTestCall(call: ts.CallExpression): BddBlockMatch | undefined {
  if (!isTestCallee(call.expression) || call.arguments.length < 2) {
    return undefined;
  }
  const title = extractStaticNonEmptyTitle(call.arguments[0]);
  if (title === undefined) return undefined;
  const callback = findLastCallbackArgument(call.arguments);
  if (callback === undefined) return undefined;
  return { title, callback };
}

function extractTestDefinitions(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  fileNode: NodeRecord,
  addContains: (
    from: NodeRecord,
    to: NodeRecord,
    node: ts.Node,
    rationale: string,
  ) => void,
): void {
  const { assembler, testCallbacks, testBlockCalls } = context;

  // One bounded "outer > inner" suite path: every test copies it into its name.
  const testPath = (suitePath: string | undefined, title: string): string => boundName(suitePath === undefined ? title : `${suitePath} > ${title}`);
  // A suite or test call descends into its callee, then into its arguments with
  // the callback replaced by its body (which gets `bodyPath`); nothing else.
  const callChildren = (
    call: ts.CallExpression,
    match: BddBlockMatch,
    suitePath: string | undefined,
    bodyPath: string | undefined,
  ): ChosenChildren<string | undefined> =>
    new ChosenChildren<string | undefined>([
      [call.expression, suitePath],
      ...call.arguments.map((arg): readonly [ts.Node, string | undefined] =>
        arg === match.callback ? [match.callback.body, bodyPath] : [arg, suitePath],
      ),
    ]);

  // Pre-order walk on an explicit stack (see walkPreOrder): chains the nesting
  // screen admits (thousands of `,` or `=` links) cannot overflow this phase,
  // so a test file yields the same Test nodes whatever the thread's stack size
  // (the IndexService also runs the adapter in-process, on its main thread).
  walkPreOrder<string | undefined>(sourceFile, undefined, (node, suitePath) => {
    if (ts.isCallExpression(node)) {
      const suiteMatch = matchSuiteCall(node);
      if (suiteMatch !== undefined) {
        testBlockCalls.add(node);
        return callChildren(node, suiteMatch, suitePath, testPath(suitePath, suiteMatch.title));
      }

      const testMatch = matchTestCall(node);
      if (testMatch !== undefined) {
        testBlockCalls.add(node);
        const testRecord = assembler.ensureNode({
          kind: "Test",
          qualifiedName: testPath(suitePath, testMatch.title),
          relativePath: entry.relativePath,
          language: entry.language,
          bodyOwner: testMatch.callback,
        });
        addContains(
          fileNode,
          testRecord,
          node,
          `CONTAINS: test definition '${testRecord.node.qualifiedName}' in ${entry.relativePath}, matched by AST span evidence.`,
        );
        testCallbacks.set(testMatch.callback, testRecord);
        return callChildren(node, testMatch, suitePath, suitePath);
      }
    }
    return suitePath;
  });
}

export function extractDeclarations(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
): void {
  const { assembler, checker, registry } = context;

  const fileNode = assembler.ensureNode({
    kind: "File",
    qualifiedName: entry.relativePath,
    relativePath: entry.relativePath,
  });

  const registerWithSymbol = (
    symbol: ts.Symbol | undefined,
    record: NodeRecord,
  ): void => {
    if (symbol !== undefined) registry.set(symbol, record);
  };

  const symbolOfDeclaration = (declaration: ts.Declaration): ts.Symbol | undefined => {
    const name = ts.getNameOfDeclaration(declaration);
    return name === undefined
      ? undefined
      : checker.getSymbolAtLocation(name);
  };

  const addContains = (
    from: NodeRecord,
    to: NodeRecord,
    node: ts.Node,
    rationale: string,
  ): void => {
    const evidence = evidenceFor(entry, sourceFile, node, "ast-span", rationale);
    assembler.addEdge({
      kind: "CONTAINS",
      from,
      to,
      resolution: "verified",
      evidence,
    });
    withLocation(to, evidence.span);
  };

  const registerMembers = (
    statement: ts.ClassLikeDeclaration | ts.InterfaceDeclaration,
    ownerRecord: NodeRecord,
    ownerKind: NodeKind,
  ): void => {
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) && !ts.isMethodSignature(member)) continue;
      const memberName = ts.isIdentifier(member.name) ? member.name.text : undefined;
      if (memberName === undefined) continue;
      const qualifiedName = `${ownerRecord.node.qualifiedName}.${memberName}`;
      const memberRecord = assembler.ensureNode({
        kind: "Method",
        qualifiedName,
        relativePath: entry.relativePath,
        language: entry.language,
        bodyOwner: member,
      });
      registerWithSymbol(symbolOfDeclaration(member), memberRecord);
      addContains(
        ownerRecord,
        memberRecord,
        member,
        `CONTAINS: member ${boundName(memberName)} of the ${ownerRecord.node.qualifiedName} ${ownerKind.toLowerCase()} declaration, matched by AST span evidence.`,
      );
    }
  };

  for (const statement of sourceFile.statements) {
    if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      const name = statement.name?.text;
      if (name === undefined) continue;
      const kind: NodeKind = ts.isClassDeclaration(statement) ? "Class" : "Interface";
      const record = assembler.ensureNode({
        kind,
        qualifiedName: name,
        relativePath: entry.relativePath,
        language: entry.language,
      });
      registerWithSymbol(symbolOfDeclaration(statement), record);
      context.declarationNodes.set(statement, record);
      addContains(
        fileNode,
        record,
        statement,
        `CONTAINS: ${kind.toLowerCase()} declaration ${record.node.qualifiedName} in ${entry.relativePath}, matched by AST span evidence.`,
      );
      registerMembers(statement, record, kind);
      continue;
    }

    if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text;
      if (name === undefined) continue;
      const record = assembler.ensureNode({
        kind: "Function",
        qualifiedName: name,
        relativePath: entry.relativePath,
        language: entry.language,
        bodyOwner: statement,
      });
      registerWithSymbol(symbolOfDeclaration(statement), record);
      addContains(
        fileNode,
        record,
        statement,
        `CONTAINS: function declaration ${record.node.qualifiedName} in ${entry.relativePath}, matched by AST span evidence.`,
      );
      continue;
    }

    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        // CommonJS import bağlaması (`const express = require("express")`)
        // yerel Handler bildirimi değildir.
        if (isStaticRequireCall(declaration.initializer) !== undefined) continue;
        if (tryRegisterClassExpression(context, entry, statement, declaration, fileNode, addContains, registerWithSymbol, registerMembers)) continue;
        // Call signature'lı tip = handler değeri → Handler node'u
        // (ör. const ordersRoute = createOrdersRoute(ordersService)).
        const type = checker.getTypeAtLocation(declaration.name);
        if (type.getCallSignatures().length === 0) continue;
        const record = assembler.ensureNode({
          kind: "Handler",
          qualifiedName: declaration.name.text,
          relativePath: entry.relativePath,
          language: entry.language,
        });
        registerWithSymbol(
          checker.getSymbolAtLocation(declaration.name),
          record,
        );
        addContains(
          fileNode,
          record,
          statement,
          `CONTAINS: handler binding ${record.node.qualifiedName} in ${entry.relativePath}, matched by AST span evidence.`,
        );
      }
      continue;
    }

    extractCjsExportStatement(
      context,
      entry,
      statement,
      fileNode,
      addContains,
      registerWithSymbol,
    );
  }

  if (isTestAffinityTypeScriptFile(entry.relativePath)) {
    extractTestDefinitions(context, entry, sourceFile, fileNode, addContains);
  }
}
