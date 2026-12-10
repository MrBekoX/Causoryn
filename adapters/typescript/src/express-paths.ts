import ts from "typescript";

import type { AnalysisContext } from "./analyzer-graph.js";
import { unwrapAliasSymbol } from "./analyzer-primitives.js";
import { unwrap } from "./express-bindings.js";
import { writtenSymbolsOf } from "./reassigned-callees.js";

/** The texts of a path argument made of literals and constants (several for an array of paths), or undefined when any of them is not readable. */
export function readPaths(context: AnalysisContext, expression: ts.Expression): readonly string[] | undefined {
  const node = unwrap(expression);
  if (!ts.isArrayLiteralExpression(node)) {
    const one = readPath(context, node);
    return one === undefined ? undefined : [one];
  }
  const paths: string[] = [];
  for (const element of node.elements) {
    const one = ts.isSpreadElement(element) ? undefined : readPath(context, element);
    if (one === undefined) return undefined;
    if (!paths.includes(one)) paths.push(one);
  }
  return paths.length === 0 ? undefined : paths;
}

/** The text of a path argument made of literals and constants, or undefined. */
export function readPath(context: AnalysisContext, expression: ts.Expression, depth = 0): string | undefined {
  const node = unwrap(expression);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (depth > 4) return undefined;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = readPath(context, node.left, depth + 1);
    const right = left === undefined ? undefined : readPath(context, node.right, depth + 1);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const part = readPath(context, span.expression, depth + 1);
      if (part === undefined) return undefined;
      text += part + span.literal.text;
    }
    return text;
  }
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    const symbol = unwrapAliasSymbol(context.checker, context.checker.getSymbolAtLocation(ts.isIdentifier(node) ? node : node.name));
    const declarations = symbol?.getDeclarations() ?? [];
    const declaration = declarations[0];
    if (symbol === undefined || declarations.length !== 1 || declaration === undefined || !ts.isVariableDeclaration(declaration)) return undefined;
    if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 || declaration.initializer === undefined) return undefined;
    if (writtenSymbolsOf(context).writes.has(symbol)) return undefined;
    return readPath(context, declaration.initializer, depth + 1);
  }
  return undefined;
}
