import ts from "typescript";

import type { UnprovenRouteSite } from "@causoryn/domain";

import { declarationSpan, type AnalysisContext, type SourceEntry } from "./analyzer-graph.js";
import { resolveSymbolRecord } from "./symbol-resolution.js";

/**
 * Keeps a route registration `<receiver>.<verb>("/path", handler)` that gets no Endpoint node as an unproven site on the
 * File node of its file (attribute `unprovenRoutes`; no node, no edge). A real application often registers on a router passed
 * as a parameter, and the contract layer reads such a site, capped at `heuristic`, because the call may as well be a client
 * request. The handler is recorded when the argument names a function-like declaration of the analysis set. Returns false
 * when the bounds of `addUnprovenRoute` dropped the site.
 */
export function keepUnprovenRoute(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  call: ts.CallExpression,
  method: string,
  pathText: string,
  handlerArg: ts.Expression | undefined,
): boolean {
  const assembler = context.assembler;
  const file = assembler.ensureNode({ kind: "File", qualifiedName: entry.relativePath, relativePath: entry.relativePath });
  const span = declarationSpan(entry, sourceFile, call);
  let handler: UnprovenRouteSite["handler"];
  if (handlerArg !== undefined && (ts.isIdentifier(handlerArg) || ts.isPropertyAccessExpression(handlerArg))) {
    const symbol = context.checker.getSymbolAtLocation(handlerArg);
    const target = resolveSymbolRecord(context, entry, symbol, symbol?.getDeclarations()?.[0])?.ref;
    if (target?.relativePath !== undefined && (target.kind === "Function" || target.kind === "Method" || target.kind === "Handler")) {
      handler = { kind: target.kind, qualifiedName: target.qualifiedName, relativePath: target.relativePath };
    }
  }
  return assembler.addUnprovenRoute(file, {
    method,
    path: pathText,
    startLine: span.startLine,
    endLine: span.endLine,
    sourceHash: entry.sourceHash,
    ...(handler === undefined ? {} : { handler }),
  });
}
