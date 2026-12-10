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
  /** True when the object spreads another object (`{ ...base, key: 1 }`), or the exported object is changed in a way no key can be told from (see `ExportedWrites`): any key may be set. */
  readonly spreads: boolean;
  /** Why `spreads` is true, for a warning (`spreads another object`, `is changed after its literal ...`). */
  readonly spreadNote: string;
  /** True when a statement after the literal writes the key (`id.key = v`, `id.key.x = v`, `id.key.push(v)`, `delete id.key`), at any depth of the file. */
  written(name: string): boolean;
}

export function jsonObject(record: Readonly<Record<string, unknown>>): ConfigObject {
  return {
    spreads: false,
    spreadNote: "",
    written: () => false,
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
        if (!ts.isObjectLiteralExpression(value)) return undefined;
        // a spread copies the base when the config is evaluated: a write to it (a key, a computed key, a call, an alias) makes the copy unreadable
        const writes = exportedWrites(sourceFile, new Set([node.text]), undefined, new Set<ts.Node>([declaration.name]));
        return writes.keys.size > 0 || writes.whole !== undefined ? undefined : value;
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
  const lastSpread = entries.reduce((last, entry, index) => ("opaque" in entry ? index : last), -1);
  const writes = WRITES.get(object);
  const wholeWrite = writes?.whole;
  const lastOpaque = wholeWrite !== undefined ? entries.length : lastSpread;
  const find = (name: string): { readonly property: ts.ObjectLiteralElementLike; readonly index: number } | undefined => {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as Entry;
      if ("property" in entry && entry.property.name !== undefined && propertyName(entry.property.name) === name) return { property: entry.property, index };
    }
    return undefined;
  };
  const written = (name: string): boolean => wholeWrite !== undefined || writes?.keys.has(name) === true;
  return {
    spreads: lastOpaque >= 0,
    spreadNote: wholeWrite !== undefined ? wholeWrite : "spreads another object",
    written,
    has: (name) => find(name) !== undefined || lastOpaque >= 0 || written(name),
    option: (name) => {
      if (written(name)) return { kind: "unreadable" };
      const found = find(name);
      if (found === undefined) return lastOpaque >= 0 ? { kind: "unreadable" } : { kind: "absent" };
      if (found.index < lastOpaque) return { kind: "unreadable" };
      return ts.isPropertyAssignment(found.property) ? literalValue(found.property.initializer) : { kind: "unreadable" };
    },
  };
}

/** What the file does to the exported object after its literal: the keys it writes, or `whole` when it changes the object in a way no key can be told from. */
interface ExportedWrites {
  readonly keys: Set<string>;
  whole: string | undefined;
}

const WRITES = new WeakMap<ts.ObjectLiteralExpression, ExportedWrites>();

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

const WHOLE_NOTE = "is changed after its literal through a call, a computed key, an alias or a reassignment";

/** True when `node` is the target of an assignment, a `++`/`--`, a `delete` or a destructuring assignment. */
function isWriteTarget(node: ts.Expression): boolean {
  let current: ts.Node = node;
  let parent: ts.Node = node.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isObjectLiteralExpression(parent) || (ts.isPropertyAssignment(parent) && parent.initializer === current) || ts.isShorthandPropertyAssignment(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)) {
    current = parent;
    parent = parent.parent;
  }
  if (ts.isBinaryExpression(parent)) return parent.left === current && ASSIGNMENT_OPERATORS.has(parent.operatorToken.kind);
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  if (ts.isDeleteExpression(parent)) return true;
  return (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === current;
}

/**
 * Scans the whole file for writes to the exported object. `roots` are the names that stand for it (the exported identifier and
 * the constants it was reached through), `moduleExports` is true for `module.exports = {...}` (`module.exports.key = v` writes
 * it too). `skip` holds the nodes that are the export itself and the steps of the chain to the literal.
 */
function exportedWrites(sourceFile: ts.SourceFile, roots: ReadonlySet<string>, moduleExports: string | undefined, skip: ReadonlySet<ts.Node>): ExportedWrites {
  const result: ExportedWrites = { keys: new Set<string>(), whole: undefined };
  const whole = (): void => {
    result.whole ??= WHOLE_NOTE;
  };
  const isRoot = (node: ts.Node): boolean => {
    if (skip.has(node)) return false;
    if (ts.isIdentifier(node)) return roots.has(node.text);
    return moduleExports !== undefined && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "module" && node.name.text === "exports" && moduleExports === "module.exports";
  };
  const visit = (node: ts.Node): void => {
    if (isRoot(node)) classify(node as ts.Expression);
    ts.forEachChild(node, visit);
  };
  const classify = (root: ts.Expression): void => {
    const parent = root.parent;
    if (ts.isIdentifier(root)) {
      if (ts.isVariableDeclaration(parent) && parent.name === root) return; // the declaration itself
      if (ts.isPropertyAccessExpression(parent) && parent.name === root) return; // `x.config`: another property
      if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent) || ts.isBindingElement(parent)) && parent.name === root) return;
      if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isParameter(parent) || ts.isTypeQueryNode(parent) || ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent)) return;
    }
    if ((ts.isPropertyAccessExpression(parent) && parent.expression === root) || (ts.isElementAccessExpression(parent) && parent.expression === root)) {
      const first = parent;
      let top: ts.Expression = parent;
      let depth = 1;
      while ((ts.isPropertyAccessExpression(top.parent) || ts.isElementAccessExpression(top.parent)) && top.parent.expression === top) {
        top = top.parent;
        depth += 1;
      }
      const key = ts.isPropertyAccessExpression(first) ? first.name.text : ts.isStringLiteralLike(first.argumentExpression) ? first.argumentExpression.text : undefined;
      const outer = top.parent;
      const callee = ts.isCallExpression(outer) && outer.expression === top;
      const argument = ts.isCallExpression(outer) && outer.arguments.includes(top);
      const writes = isWriteTarget(top) || (callee && depth > 1) || argument;
      if (key === undefined) {
        if (writes || callee) whole(); // a computed key may be any key
        return;
      }
      if (writes) result.keys.add(key);
      else if (callee) whole(); // `id.method(...)` may change the object
      return;
    }
    if (ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)) return; // a copy of the object
    if (ts.isTypeQueryNode(parent) || ts.isTypeOfExpression(parent)) return;
    whole(); // a reassignment, an alias, a call argument, a return value: the object may change through it
  };
  visit(sourceFile);
  return result;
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
  const names = new Set<string>();
  const steps = new Set<ts.Node>();
  const objectOf = (expression: ts.Expression, depth: number): ts.ObjectLiteralExpression | undefined => {
    const node = unwrapParenthesizedExpression(expression) ?? expression;
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return depth < 4 ? objectOf(node.expression, depth + 1) : undefined;
    if (ts.isObjectLiteralExpression(node)) return node;
    if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isIdentifier(node.expression) && node.expression.text.startsWith("define")) {
      return objectOf(node.arguments[0] as ts.Expression, depth + 1);
    }
    if (ts.isIdentifier(node) && depth < 4) {
      const value = constants.get(node.text);
      if (value === undefined) return undefined;
      names.add(node.text);
      steps.add(node);
      return objectOf(value, depth + 1);
    }
    return undefined;
  };
  for (const statement of sourceFile.statements) {
    let exported: ts.Expression | undefined;
    let form: string | undefined;
    if (ts.isExportAssignment(statement)) exported = statement.expression;
    else if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /^(?:module\.exports|exports\.default)$/.test(statement.expression.left.getText(sourceFile))
    ) {
      exported = statement.expression.right;
      form = statement.expression.left.getText(sourceFile);
    }
    if (exported === undefined) continue;
    const object = objectOf(exported, 0);
    if (object === undefined) return "unreadable";
    const skip = new Set<ts.Node>(steps);
    skip.add(statement);
    const forEachNode = (node: ts.Node): void => {
      skip.add(node);
      ts.forEachChild(node, forEachNode);
    };
    // the export statement itself (its left side and the expression that leads to the literal) is not a write
    forEachNode(statement);
    const writes = exportedWrites(sourceFile, names, form, skip);
    // a further `module.exports = ...` or `exports.default = ...` later in the file replaces what is exported
    const exports = sourceFile.statements.filter((other) => other !== statement && ts.isExpressionStatement(other) && ts.isBinaryExpression(other.expression) && other.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && /^(?:module\.exports|exports\.default)$/.test(other.expression.left.getText(sourceFile)));
    if (exports.length > 0) writes.whole ??= WHOLE_NOTE;
    WRITES.set(object, writes);
    return object;
  }
  return "unreadable";
}
