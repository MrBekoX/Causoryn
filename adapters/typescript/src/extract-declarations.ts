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
  isStaticRequireCall,
  matchCjsExportAssignment,
  unwrapParenthesizedExpression,
} from "./analyzer-primitives.js";
import { extractTestDefinitions } from "./extract-tests.js";
import { localPlanOf } from "./local-declarations.js";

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
      const memberName = ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name) ? member.name.text : undefined;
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

  // Function-local, block-level and namespace declarations: each has a node of its own (see `local-declarations.ts`).
  const records = new Map<ts.Node, NodeRecord>();
  for (const planned of localPlanOf(context, sourceFile).ordered) {
    if (!planned.eager) continue;
    const declaration = planned.declaration;
    const record = assembler.ensureNode({
      kind: planned.kind,
      qualifiedName: planned.qualifiedName,
      relativePath: entry.relativePath,
      language: entry.language,
      ...(ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration) ? { bodyOwner: declaration } : {}),
    });
    records.set(declaration, record);
    registerWithSymbol(symbolOfDeclaration(declaration), record);
    if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration) || ts.isInterfaceDeclaration(declaration)) context.declarationNodes.set(declaration, record);
    const from = planned.owner === undefined ? fileNode : (records.get(planned.owner.declaration) ?? fileNode);
    addContains(
      from,
      record,
      declaration,
      `CONTAINS: ${planned.kind.toLowerCase()} declaration ${record.node.qualifiedName} (declared inside a function, block or namespace) in ${entry.relativePath}, matched by AST span evidence.`,
    );
  }

  extractTestDefinitions(context, entry, sourceFile, fileNode, addContains);
}
