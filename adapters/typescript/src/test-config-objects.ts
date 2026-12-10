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
  /** True when the object spreads another object (`{ ...base, key: 1 }`): the spread can set any key that is not written explicitly after it. */
  readonly spreads: boolean;
}

export function jsonObject(record: Readonly<Record<string, unknown>>): ConfigObject {
  return {
    spreads: false,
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

type Entry = { readonly property: ts.ObjectLiteralElementLike } | { readonly opaque: true };

const MAX_SPREAD_DEPTH = 4;

/** The object literal a spread expression names: an inline literal, or a top-level `const` of the same file that holds one. */
function spreadLiteralOf(sourceFile: ts.SourceFile | undefined, expression: ts.Expression): ts.ObjectLiteralExpression | undefined {
  let node = unwrapParenthesizedExpression(expression) ?? expression;
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = unwrapParenthesizedExpression(node.expression) ?? node.expression;
  if (ts.isObjectLiteralExpression(node)) return node;
  if (!ts.isIdentifier(node) || sourceFile === undefined) return undefined;
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === node.text && declaration.initializer !== undefined) {
        let value = unwrapParenthesizedExpression(declaration.initializer) ?? declaration.initializer;
        while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = unwrapParenthesizedExpression(value.expression) ?? value.expression;
        return ts.isObjectLiteralExpression(value) ? value : undefined;
      }
    }
  }
  return undefined;
}

/** The properties an object literal writes, in order, with every spread of a readable object literal replaced by that literal's properties; any other spread is one opaque entry. */
function flattenEntries(object: ts.ObjectLiteralExpression, sourceFile: ts.SourceFile | undefined, depth: number): Entry[] {
  const entries: Entry[] = [];
  for (const property of object.properties) {
    if (!ts.isSpreadAssignment(property)) {
      entries.push({ property });
      continue;
    }
    const literal = depth < MAX_SPREAD_DEPTH ? spreadLiteralOf(sourceFile, property.expression) : undefined;
    if (literal === undefined) entries.push({ opaque: true });
    else entries.push(...flattenEntries(literal, sourceFile, depth + 1));
  }
  return entries;
}

/**
 * The options an object literal writes. A later property of the same name replaces an earlier one (ECMA-262 13.2.5.5), and a
 * spread (`{ ...base }`) copies the properties of another object in place. A spread of an object literal of the same file is
 * read as if its properties were written there. Any other spread (an imported or required object, a call) may set or override
 * any key that the object does not write explicitly after the last such spread, so that key is `unreadable`, never absent or
 * the earlier value.
 */
export function objectLiteralConfig(object: ts.ObjectLiteralExpression, sourceFile?: ts.SourceFile): ConfigObject {
  const entries = flattenEntries(object, sourceFile ?? object.getSourceFile(), 0);
  const lastOpaque = entries.reduce((last, entry, index) => ("opaque" in entry ? index : last), -1);
  const find = (name: string): { readonly property: ts.ObjectLiteralElementLike; readonly index: number } | undefined => {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as Entry;
      if ("property" in entry && entry.property.name !== undefined && propertyName(entry.property.name) === name) return { property: entry.property, index };
    }
    return undefined;
  };
  return {
    spreads: lastOpaque >= 0,
    has: (name) => find(name) !== undefined || lastOpaque >= 0,
    option: (name) => {
      const found = find(name);
      if (found === undefined) return lastOpaque >= 0 ? { kind: "unreadable" } : { kind: "absent" };
      if (found.index < lastOpaque) return { kind: "unreadable" };
      return ts.isPropertyAssignment(found.property) ? literalValue(found.property.initializer) : { kind: "unreadable" };
    },
  };
}

/** The object literal a JavaScript / TypeScript config file exports, `"unreadable"` when it exports anything else. */
export function exportedConfigObject(content: string, fileName: string): ts.ObjectLiteralExpression | "unreadable" {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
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
