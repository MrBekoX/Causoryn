import ts from "typescript";

import {
  evidenceFor,
  type AnalysisContext,
  type ModuleRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import {
  boundName,
  canonicalPath,
  isNodeBuiltinSpecifier,
  isStaticRequireCall,
  posixDirname,
  posixJoin,
  pushChildrenInReverse,
} from "./analyzer-primitives.js";
import { isConditionalSite } from "./conditional-site.js";
import { expandCandidatePaths } from "./tsconfig-loader.js";

/* ------------------------------------------------------------------ */
/* Faz 2: IMPORTS                                                      */
/* ------------------------------------------------------------------ */

export function classifyModuleSpecifier(
  context: AnalysisContext,
  containingAbsoluteKey: string,
  specifier: string,
): ModuleRecord {
  // Node.js çekirdek modülleri: bilinen kural (checker dayanağı yok → heuristic).
  if (isNodeBuiltinSpecifier(specifier)) {
    return { status: "external", builtin: true };
  }
  const resolved = context.resolveModule(
    specifier, containingAbsoluteKey,
  );
  if (resolved === undefined) return { status: "unresolved" };
  const target = context.entries.get(canonicalPath(resolved.resolvedFileName));
  if (target !== undefined) {
    return { status: "internal", targetRelativePath: target.relativePath };
  }
  return { status: "external", builtin: false };
}

export interface CollectedModuleSpecifier {
  readonly node: ts.StringLiteralLike;
  readonly text: string;
  readonly dynamic?: true;
  readonly conditional?: true;
  readonly typeOnly?: true;
}

function isTypeOnlyImportOrExport(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause === undefined) return false;
    if (clause.isTypeOnly) return true;
    if (
      clause.name === undefined &&
      clause.namedBindings !== undefined &&
      ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.length > 0 &&
      clause.namedBindings.elements.every((el) => el.isTypeOnly)
    ) {
      return true;
    }
    return false;
  }
  if (node.isTypeOnly) return true;
  if (
    node.exportClause !== undefined &&
    ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

/** The specifiers of ESM `import`/`export ... from`, `import x = require("...")`, `import("...")` with a string literal and static CommonJS `require("...")`. */
export function collectModuleSpecifiers(sourceFile: ts.SourceFile): CollectedModuleSpecifier[] {
  const specifiers: CollectedModuleSpecifier[] = [];
  const pending: ts.Node[] = [sourceFile]; // explicit-stack pre-order walk (see pushChildrenInReverse)
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const typeOnly = isTypeOnlyImportOrExport(node);
        specifiers.push({
          node: node.moduleSpecifier,
          text: node.moduleSpecifier.text,
          ...(typeOnly ? { typeOnly: true } : {}),
        });
      }
      continue;
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      specifiers.push({ node: node.moduleReference.expression, text: node.moduleReference.expression.text });
      continue;
    }
    const dynamicArg = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (dynamicArg !== undefined && ts.isStringLiteralLike(dynamicArg)) {
      const conditional = isConditionalSite(node);
      specifiers.push({
        node: dynamicArg,
        text: dynamicArg.text,
        dynamic: true,
        ...(conditional ? { conditional: true } : {}),
      });
    }
    const reqArg = isStaticRequireCall(node);
    if (reqArg !== undefined) specifiers.push({ node: reqArg, text: reqArg.text });
    pushChildrenInReverse(pending, node);
  }
  return specifiers;
}

/** Relative specifier için analiz seti içinde aday yol eşleşmesi arar. */
function heuristicCandidatePath(
  context: AnalysisContext,
  specifier: string,
  fromRelativePath: string,
): string | undefined {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
  const joined = posixJoin(posixDirname(fromRelativePath), specifier);
  if (joined.length === 0) return undefined;
  for (const candidate of expandCandidatePaths(joined)) {
    if (context.entryByRelativePath.has(candidate)) return candidate;
  }
  return undefined;
}

export function extractImports(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
): void {
  const { assembler } = context;
  const fileNode = assembler.ensureNode({
    kind: "File",
    qualifiedName: entry.relativePath,
    relativePath: entry.relativePath,
  });

  const specifiers = collectModuleSpecifiers(sourceFile);

  for (const specifier of specifiers) {
    const record = classifyModuleSpecifier(context, entry.absolutePath, specifier.text);

    if (record.status === "internal") {
      const targetFile = assembler.ensureNode({
        kind: "File",
        qualifiedName: record.targetRelativePath,
        relativePath: record.targetRelativePath,
      });
      if (specifier.conditional === true) {
        assembler.addEdge({
          kind: "IMPORTS",
          from: fileNode,
          to: targetFile,
          resolution: "heuristic",
          evidence: evidenceFor(
            entry,
            sourceFile,
            specifier.node,
            "ast-span",
            `IMPORTS: branch-conditional dynamic import('${boundName(specifier.text)}') in ${entry.relativePath} resolved by the TypeChecker to ${record.targetRelativePath}, but executes only when its branch runs (heuristic).`,
          ),
          ambiguity: {
            candidates: [record.targetRelativePath],
            reason: "Dynamic import() is inside a conditional branch and executes only when that branch runs at run time.",
          },
        });
        continue;
      }
      assembler.addEdge({
        kind: "IMPORTS",
        from: fileNode,
        to: targetFile,
        resolution: "verified",
        evidence: evidenceFor(
          entry,
          sourceFile,
          specifier.node,
          "ast-span",
          specifier.typeOnly === true
            ? `IMPORTS: type-only (erased at runtime) '${boundName(specifier.text)}' in ${entry.relativePath} was resolved by the TypeChecker to ${record.targetRelativePath}.`
            : `IMPORTS: '${boundName(specifier.text)}' in ${entry.relativePath} was resolved by the TypeChecker to ${record.targetRelativePath}.`,
        ),
      });
      continue;
    }

    if (record.status === "external") {
      // A Node.js builtin loaded through `import("node:x")` is a run-time load of the runtime itself, not a dependency edge: only the static forms carry the builtin rule.
      if (record.builtin && specifier.dynamic === true) continue;
      const externalNode = assembler.ensureNode({
        kind: "UnknownExternal",
        qualifiedName: specifier.text,
      });
      if (record.builtin) {
        // Node.js çekirdek modülü: bilinen kural dayanağı → heuristic.
        assembler.addEdge({
          kind: "IMPORTS",
          from: fileNode,
          to: externalNode,
          resolution: "heuristic",
          evidence: evidenceFor(
            entry,
            sourceFile,
            specifier.node,
            "ast-span",
            `IMPORTS: '${boundName(specifier.text)}' was classified as a Node.js core module by a known rule (heuristic); the external source is represented as an explicit UnknownExternal node.`,
          ),
          ambiguity: {
            candidates: [specifier.text],
            reason: "Node.js builtin classification; no semantic resolution.",
          },
        });
        continue;
      }
      if (specifier.conditional === true) {
        assembler.addEdge({
          kind: "IMPORTS",
          from: fileNode,
          to: externalNode,
          resolution: "heuristic",
          evidence: evidenceFor(
            entry,
            sourceFile,
            specifier.node,
            "ast-span",
            `IMPORTS: branch-conditional dynamic import('${boundName(specifier.text)}') in ${entry.relativePath} resolved to an external module, but executes only when its branch runs (heuristic).`,
          ),
          ambiguity: {
            candidates: [specifier.text],
            reason: "Dynamic import() is inside a conditional branch and executes only when that branch runs at run time.",
          },
        });
        continue;
      }
      assembler.addEdge({
        kind: "IMPORTS",
        from: fileNode,
        to: externalNode,
        resolution: "verified",
        evidence: evidenceFor(
          entry,
          sourceFile,
          specifier.node,
          "ast-span",
          specifier.typeOnly === true
            ? `IMPORTS: type-only (erased at runtime) '${boundName(specifier.text)}' in ${entry.relativePath} resolved to a module outside the analysis set; the external source is represented as an explicit UnknownExternal node.`
            : `IMPORTS: '${boundName(specifier.text)}' in ${entry.relativePath} resolved to a module outside the analysis set; the external source is represented as an explicit UnknownExternal node.`,
        ),
      });
      continue;
    }

    // unresolved: relative aday eşleşmesi varsa heuristic, yoksa açık node.
    const candidate = heuristicCandidatePath(
      context,
      specifier.text,
      entry.relativePath,
    );
    if (candidate !== undefined) {
      const targetFile = assembler.ensureNode({
        kind: "File",
        qualifiedName: candidate,
        relativePath: candidate,
      });
      assembler.addEdge({
        kind: "IMPORTS",
        from: fileNode,
        to: targetFile,
        resolution: "heuristic",
        evidence: evidenceFor(
          entry,
          sourceFile,
          specifier.node,
          "ast-span",
          `IMPORTS: '${boundName(specifier.text)}' was not resolved by the TypeChecker; the relative candidate path ${candidate} matched inside the analysis set (heuristic).`,
        ),
        ambiguity: {
          candidates: [candidate],
          reason: "The TypeChecker did not resolve the module; file-path candidate match.",
        },
      });
      continue;
    }

    const externalNode = assembler.ensureNode({
      kind: "UnknownExternal",
      qualifiedName: specifier.text,
    });
    assembler.addEdge({
      kind: "IMPORTS",
      from: fileNode,
      to: externalNode,
      resolution: "unresolved",
      evidence: evidenceFor(
        entry,
        sourceFile,
        specifier.node,
        "ast-span",
        `IMPORTS: '${boundName(specifier.text)}' could not be resolved; marked unresolved on an explicit UnknownExternal node instead of inventing a target.`,
      ),
    });
    assembler.addWarning(
      `IMPORTS unresolved: ${entry.relativePath} -> '${boundName(specifier.text)}' (unresolved, UnknownExternal node created)`,
    );
  }
}
