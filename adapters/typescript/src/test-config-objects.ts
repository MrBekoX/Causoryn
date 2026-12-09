/**
 * The option values of a test runner configuration, read where the configuration is plain JSON or a literal object a
 * JavaScript / TypeScript config file exports (`module.exports = {...}`, `export default defineConfig({...})`). A value that
 * is not a string, a boolean or a list of strings is `unreadable`; the caller never guesses it.
 */

import ts from "typescript";

import { unwrapParenthesizedExpression } from "./analyzer-primitives.js";

export type OptionValue = { readonly kind: "absent" } | { readonly kind: "unreadable" } | { readonly kind: "value"; readonly value: string | boolean | readonly string[] };

function literalValue(expression: ts.Expression): OptionValue {
  const node = unwrapParenthesizedExpression(expression) ?? expression;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { kind: "value", value: node.text };
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { kind: "value", value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { kind: "value", value: false };
  if (ts.isArrayLiteralExpression(node)) {
    const items: string[] = [];
    for (const element of node.elements) {
      const item = unwrapParenthesizedExpression(element) ?? element;
      if (!ts.isStringLiteral(item) && !ts.isNoSubstitutionTemplateLiteral(item)) return { kind: "unreadable" };
      items.push(item.text);
    }
    return { kind: "value", value: items };
  }
  return { kind: "unreadable" };
}

export interface ConfigObject {
  option(name: string): OptionValue;
  has(name: string): boolean;
}

export function jsonObject(record: Readonly<Record<string, unknown>>): ConfigObject {
  return {
    has: (name) => Object.prototype.hasOwnProperty.call(record, name),
    option: (name) => {
      if (!Object.prototype.hasOwnProperty.call(record, name)) return { kind: "absent" };
      const value = record[name];
      if (typeof value === "string" || typeof value === "boolean") return { kind: "value", value };
      if (Array.isArray(value) && value.every((item): item is string => typeof item === "string")) return { kind: "value", value };
      return { kind: "unreadable" };
    },
  };
}

export function propertyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

export function objectLiteralConfig(object: ts.ObjectLiteralExpression): ConfigObject {
  const find = (name: string): ts.ObjectLiteralElementLike | undefined =>
    object.properties.find((property) => property.name !== undefined && propertyName(property.name) === name);
  return {
    has: (name) => find(name) !== undefined,
    option: (name) => {
      const property = find(name);
      if (property === undefined) return { kind: "absent" };
      return ts.isPropertyAssignment(property) ? literalValue(property.initializer) : { kind: "unreadable" };
    },
  };
}

/** The object literal a JavaScript / TypeScript config file exports, `"unreadable"` when it exports anything else. */
export function exportedConfigObject(content: string, fileName: string): ts.ObjectLiteralExpression | "unreadable" {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, false);
  const constants = new Map<string, ts.Expression>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) constants.set(declaration.name.text, declaration.initializer);
    }
  }
  const objectOf = (expression: ts.Expression, depth: number): ts.ObjectLiteralExpression | undefined => {
    const node = unwrapParenthesizedExpression(expression) ?? expression;
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return depth < 4 ? objectOf(node.expression, depth + 1) : undefined;
    if (ts.isObjectLiteralExpression(node)) return node;
    if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isIdentifier(node.expression) && node.expression.text.startsWith("define")) {
      return objectOf(node.arguments[0] as ts.Expression, depth + 1);
    }
    if (ts.isIdentifier(node) && depth < 4) {
      const value = constants.get(node.text);
      return value === undefined ? undefined : objectOf(value, depth + 1);
    }
    return undefined;
  };
  for (const statement of sourceFile.statements) {
    let exported: ts.Expression | undefined;
    if (ts.isExportAssignment(statement)) exported = statement.expression;
    else if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /^(?:module\.exports|exports\.default)$/.test(statement.expression.left.getText(sourceFile))
    ) {
      exported = statement.expression.right;
    }
    if (exported === undefined) continue;
    return objectOf(exported, 0) ?? "unreadable";
  }
  return "unreadable";
}
