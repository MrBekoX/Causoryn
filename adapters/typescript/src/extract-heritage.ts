import ts from "typescript";

import {
  evidenceFor,
  type AnalysisContext,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import { unwrapAliasSymbol, walkPreOrder } from "./analyzer-primitives.js";
import {
  externalQualifiedName,
  isInternalDeclarationOrSymbol,
  isModeledDeclaration,
  ownRelativePathOf,
  resolveSymbolRecord,
} from "./symbol-resolution.js";

export function extractHeritageClauses(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
): void {
  const { assembler, checker } = context;

  const emitHeritageEdge = (
    ownerRecord: NodeRecord,
    edgeKind: "INHERITS" | "IMPLEMENTS",
    heritageType: ts.ExpressionWithTypeArguments,
  ): void => {
    const rawSym = checker.getSymbolAtLocation(heritageType.expression);
    const exprSym = unwrapAliasSymbol(checker, rawSym);
    const exprDecl = exprSym?.getDeclarations()?.[0];

    let targetRecord = resolveSymbolRecord(context, entry, exprSym, exprDecl);
    let resolvedSym = exprSym;
    let resolvedDecl = exprDecl;

    if (targetRecord === undefined) {
      const resolvedType = checker.getTypeAtLocation(heritageType);
      const isTrivialErrorType =
        (resolvedType.flags &
          (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !==
        0;
      if (!isTrivialErrorType) {
        const typeSym = unwrapAliasSymbol(
          checker,
          resolvedType.getSymbol() ?? resolvedType.aliasSymbol,
        );
        const typeDecl = typeSym?.getDeclarations()?.[0];
        if (typeSym !== undefined) {
          targetRecord = resolveSymbolRecord(context, entry, typeSym, typeDecl);
          if (targetRecord !== undefined || (typeSym.getDeclarations()?.length ?? 0) > 0) {
            resolvedSym = typeSym;
            resolvedDecl = typeDecl;
          }
        }
      }
    }

    if (targetRecord !== undefined) {
      if (targetRecord.key === ownerRecord.key) return;
      assembler.addEdge({
        kind: edgeKind,
        from: ownerRecord,
        to: targetRecord,
        resolution: "verified",
        evidence: evidenceFor(
          entry,
          sourceFile,
          heritageType,
          "semantic-symbol",
          `${edgeKind}: declaration ${ownerRecord.node.qualifiedName} was resolved by the TypeChecker to symbol ${targetRecord.node.qualifiedName} (verified).`,
        ),
      });
      return;
    }

    if (
      resolvedSym !== undefined &&
      (resolvedSym.flags & ts.SymbolFlags.Alias) === 0 &&
      (resolvedSym.getDeclarations()?.length ?? 0) > 0 &&
      !isInternalDeclarationOrSymbol(context, resolvedSym, resolvedDecl)
    ) {
      const externalName = externalQualifiedName(resolvedSym, resolvedDecl);
      const externalNode = assembler.ensureNode({
        kind: "UnknownExternal",
        qualifiedName: externalName,
      });
      assembler.addEdge({
        kind: edgeKind,
        from: ownerRecord,
        to: externalNode,
        resolution: "verified",
        evidence: evidenceFor(
          entry,
          sourceFile,
          heritageType,
          "semantic-symbol",
          `${edgeKind}: declaration ${ownerRecord.node.qualifiedName} resolved to symbol ${externalNode.node.qualifiedName} outside the analysis set; the external source is represented as an explicit UnknownExternal node.`,
        ),
      });
      return;
    }

    // The base is a declaration of the analysis set that has no node (a namespace member, a function-local class): no edge is
    // invented to a same-named module-level declaration, and the base is not an unknown external either.
    if (resolvedSym !== undefined && (resolvedSym.flags & ts.SymbolFlags.Alias) === 0) {
      const declarations = resolvedSym.getDeclarations() ?? [];
      if (declarations.length > 0 && declarations.every((declaration) => ownRelativePathOf(context, declaration) !== undefined && !isModeledDeclaration(context, declaration))) return;
    }

    const rawText = heritageType.expression.getText(sourceFile).trim();
    if (rawText.length === 0) return;
    const unresolvedNode = assembler.ensureNode({
      kind: "UnknownExternal",
      qualifiedName: rawText,
    });
    assembler.addEdge({
      kind: edgeKind,
      from: ownerRecord,
      to: unresolvedNode,
      resolution: "unresolved",
      evidence: evidenceFor(
        entry,
        sourceFile,
        heritageType,
        "ast-span",
        `${edgeKind}: heritage target '${unresolvedNode.node.qualifiedName}' of ${ownerRecord.node.qualifiedName} could not be resolved; marked unresolved on an explicit UnknownExternal node.`,
      ),
    });
    assembler.addWarning(
      `${edgeKind} unresolved: ${entry.relativePath} '${ownerRecord.node.qualifiedName}' -> '${unresolvedNode.node.qualifiedName}' (unresolved, UnknownExternal node created)`,
    );
  };

  walkPreOrder(sourceFile, undefined, (node) => {
    if (
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isInterfaceDeclaration(node)
    ) {
      const clauses = node.heritageClauses;
      const ownerRecord = context.declarationNodes.get(node);
      if (clauses !== undefined && clauses.length > 0 && ownerRecord !== undefined) {
        for (const clause of clauses) {
          const edgeKind: "INHERITS" | "IMPLEMENTS" =
            clause.token === ts.SyntaxKind.ImplementsKeyword
              ? "IMPLEMENTS"
              : "INHERITS";
          for (const heritageType of clause.types) {
            emitHeritageEdge(ownerRecord, edgeKind, heritageType);
          }
        }
      }
    }
    return undefined;
  });
}
