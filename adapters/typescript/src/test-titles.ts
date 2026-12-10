/**
 * Reading of the test-declaring calls of a JavaScript test file:
 * `describe` / `it` / `test` and their aliases and modifiers, the title of a
 * block, and the titles a `.each` table expands to. Every reader returns
 * undefined where the title the runner prints is not determined by the
 * request (a variable, a template with expressions, a table row that is not a
 * literal); the caller then declares no Test for that block.
 */

import { format as formatLikeNode } from "node:util";

import ts from "typescript";

import { unwrapParenthesizedExpression } from "./analyzer-primitives.js";

export interface EachTable {
  /** Array form: the table expression. Template form: the tagged template. */
  readonly node: ts.Expression;
  readonly template: boolean;
}

export interface BlockCallee {
  readonly block: "suite" | "test";
  readonly mods: ReadonlySet<string>;
  readonly each?: EachTable;
  /** A modifier whose call form is not modelled (`for`, `extend`): the block's titles are not determined. */
  readonly unmodeled: boolean;
}

const SUITE_BASES: ReadonlyMap<string, readonly string[]> = new Map([
  ["describe", []],
  ["xdescribe", ["skip"]],
  ["fdescribe", ["only"]],
]);
const TEST_BASES: ReadonlyMap<string, readonly string[]> = new Map([
  ["it", []],
  ["test", []],
  ["xit", ["skip"]],
  ["xtest", ["skip"]],
  ["fit", ["only"]],
]);
const PLAIN_MODIFIERS: ReadonlySet<string> = new Set(["only", "skip", "todo", "concurrent", "sequential", "shuffle", "fails", "failing"]);
const CONDITION_MODIFIERS: ReadonlySet<string> = new Set(["skipIf", "runIf"]);
const UNMODELED_CALL_MODIFIERS: ReadonlySet<string> = new Set(["for"]);

/** What a callee expression declares: a suite or test block with its modifiers, or undefined when it is neither. */
export function parseBlockCallee(callee: ts.Expression): BlockCallee | undefined {
  const target = unwrapParenthesizedExpression(callee) ?? callee;
  if (ts.isIdentifier(target)) {
    const suite = SUITE_BASES.get(target.text);
    if (suite !== undefined) return { block: "suite", mods: new Set(suite), unmodeled: false };
    const test = TEST_BASES.get(target.text);
    if (test !== undefined) return { block: "test", mods: new Set(test), unmodeled: false };
    return undefined;
  }
  if (ts.isPropertyAccessExpression(target)) {
    const inner = parseBlockCallee(target.expression);
    if (inner === undefined || !PLAIN_MODIFIERS.has(target.name.text)) return undefined;
    if (target.name.text === "todo" && inner.block === "suite") return undefined;
    return { ...inner, mods: new Set([...inner.mods, target.name.text]) };
  }
  if (ts.isCallExpression(target) && ts.isPropertyAccessExpression(target.expression)) {
    const modifier = target.expression.name.text;
    const inner = parseBlockCallee(target.expression.expression);
    if (inner === undefined) return undefined;
    if (modifier === "each" && target.arguments.length === 1 && inner.each === undefined) {
      return { ...inner, each: { node: target.arguments[0] as ts.Expression, template: false } };
    }
    if (CONDITION_MODIFIERS.has(modifier)) return { ...inner, mods: new Set([...inner.mods, "conditional"]) };
    if (UNMODELED_CALL_MODIFIERS.has(modifier)) return { ...inner, unmodeled: true };
    return undefined;
  }
  if (ts.isTaggedTemplateExpression(target) && ts.isPropertyAccessExpression(target.tag) && target.tag.name.text === "each") {
    const inner = parseBlockCallee(target.tag.expression);
    if (inner === undefined || inner.each !== undefined) return undefined;
    return { ...inner, each: { node: target, template: true } };
  }
  return undefined;
}

/** True when the call's callee is a `describe`/`it`/`test` form (cheap pre-check before reading the title). */
export function mentionsTestBlocks(content: string): boolean {
  return /\b(?:describe|it|test|xdescribe|xit|xtest|fit|fdescribe)\b/.test(content);
}

type Primitive = string | number | boolean | null | undefined;

function primitiveOf(expression: ts.Expression): { readonly value: Primitive } | undefined {
  const node = unwrapParenthesizedExpression(expression) ?? expression;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { value: node.text };
  if (ts.isNumericLiteral(node)) return { value: Number(node.text) };
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { value: false };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { value: null };
  if (ts.isIdentifier(node) && node.text === "undefined") return { value: undefined };
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return { value: -Number(node.operand.text) };
  }
  return undefined;
}

const MAX_TITLE_DEPTH = 6;

/** The text a title expression evaluates to, or undefined when the request does not determine it. */
export function readTitle(checker: ts.TypeChecker, expression: ts.Expression, depth = 0): string | undefined {
  if (depth > MAX_TITLE_DEPTH) return undefined;
  const node = unwrapParenthesizedExpression(expression) ?? expression;
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
    return readTitle(checker, node.expression, depth + 1);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return String(Number(node.text));
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = readTitle(checker, node.left, depth + 1);
    const right = left === undefined ? undefined : readTitle(checker, node.right, depth + 1);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const part = readTitle(checker, span.expression, depth + 1);
      if (part === undefined) return undefined;
      text += part + span.literal.text;
    }
    return text;
  }
  if (ts.isIdentifier(node)) return readIdentifierTitle(checker, node, depth);
  return undefined;
}

function readIdentifierTitle(checker: ts.TypeChecker, identifier: ts.Identifier, depth: number): string | undefined {
  let symbol = checker.getSymbolAtLocation(identifier);
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
  const declaration = symbol?.valueDeclaration;
  if (declaration === undefined) return undefined;
  if ((ts.isClassDeclaration(declaration) || ts.isFunctionDeclaration(declaration)) && declaration.name !== undefined) {
    return declaration.name.text;
  }
  if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
    const list = declaration.parent;
    if (!ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const) === 0) return undefined;
    const init = unwrapParenthesizedExpression(declaration.initializer) ?? declaration.initializer;
    if (ts.isClassExpression(init) || ts.isFunctionExpression(init)) return init.name?.text ?? declaration.name.text;
    if (ts.isArrowFunction(init)) return declaration.name.text;
    return readTitle(checker, init, depth + 1);
  }
  return undefined;
}

const SUPPORTED_PLACEHOLDERS = /%[#Odfijops]/;

function stringifyForTitle(value: Primitive): string {
  return String(value);
}

/** Jest's `formatTitle` for one array-table row of primitives (`%s %d %i %f %j %p %# %$ %%`); undefined when a placeholder needs a non-primitive. */
function formatArrayRowTitle(title: string, row: readonly Primitive[], index: number, jestOnly: boolean): string | undefined {
  const escape = "@@__EACH_ESCAPE__@@";
  // Vitest appends the arguments the title has no placeholder for; Jest drops them: only an exact fit is the same text in both.
  // Vitest counts `%` characters (`template.split("%").length - 1`, Vitest 5 `formatTitle`), so a `%%` takes an argument there; Jest prints a literal `%`.
  if (!jestOnly && title.includes("%%")) return undefined;
  // Vitest's `formatRegExp` is `/%[sdjifoOc%]/g`: it has no `%p`, so the text stays literal there while Jest prints the value.
  if (!jestOnly && title.includes("%p")) return undefined;
  if (!jestOnly) {
    const placeholders = title.replaceAll("%%", "").replaceAll("%#", "").replaceAll("%$", "").match(/%[Odfijops]/g)?.length ?? 0;
    if (placeholders !== row.length) return undefined;
  }
  let current = title.replaceAll("%%", escape).replace("%#", String(index)).replace("%$", String(index + 1));
  for (const value of row) {
    const placeholder = SUPPORTED_PLACEHOLDERS.exec(current)?.[0];
    if (placeholder === undefined) break;
    const normalised = typeof value === "string" ? value.replaceAll("%", escape) : value;
    if (placeholder === "%p") {
      if (typeof value === "string" || value === undefined) return undefined;
      current = current.replace("%p", () => stringifyForTitle(value));
    } else if (placeholder === "%j") {
      if (value === undefined) return undefined;
      current = current.replace("%j", () => JSON.stringify(value));
    } else if (placeholder === "%o" || placeholder === "%O") {
      return undefined;
    } else {
      current = formatLikeNode(current, normalised);
    }
  }
  return current.replaceAll(escape, "%");
}

function objectRowOf(row: ts.Expression): Map<string, Primitive> | undefined {
  const node = unwrapParenthesizedExpression(row) ?? row;
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  const values = new Map<string, Primitive>();
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return undefined;
    const primitive = primitiveOf(property.initializer);
    if (primitive === undefined) return undefined;
    values.set(property.name.text, primitive.value);
  }
  return values;
}

/** Jest's `interpolateVariables` for number, boolean and null cells; strings are not rendered the same by every runner. */
function interpolateObjectTitle(title: string, row: ReadonlyMap<string, Primitive>, index: number, jestOnly: boolean): string | undefined {
  if (!jestOnly && title.includes("$#")) return undefined; // Vitest `formatTitle` replaces only `%#` and `%$`: `$#` stays literal, Jest's `$#` is the row index
  let unsupported = false;
  const keys = [...row.keys()].filter((key) => key.length > 0).sort((a, b) => b.length - a.length);
  let result = title;
  if (keys.length > 0) {
    const alternation = keys.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    result = result.replaceAll(new RegExp(`\\$(${alternation})([.\\w]*)`, "g"), (_match, key: string, rest: string) => {
      const value = row.get(key);
      if (rest.length > 0 || typeof value === "string" || value === undefined) {
        unsupported = true;
        return "";
      }
      return String(value);
    });
  }
  if (unsupported) return undefined;
  return result.replace("$#", String(index));
}

function templateTable(node: ts.Expression): { readonly headers: string[]; readonly rows: Map<string, Primitive>[] } | undefined {
  if (!ts.isTaggedTemplateExpression(node)) return undefined;
  const template = node.template;
  if (ts.isNoSubstitutionTemplateLiteral(template)) return undefined;
  const headers = template.head.text.split("|").map((header) => header.trim()).filter((header) => header.length > 0);
  if (headers.length === 0 || template.templateSpans.length === 0 || template.templateSpans.length % headers.length !== 0) return undefined;
  const rows: Map<string, Primitive>[] = [];
  for (let start = 0; start < template.templateSpans.length; start += headers.length) {
    const row = new Map<string, Primitive>();
    for (let column = 0; column < headers.length; column += 1) {
      const span = template.templateSpans[start + column] as ts.TemplateSpan;
      const primitive = primitiveOf(span.expression);
      if (primitive === undefined) return undefined;
      row.set(headers[column] as string, primitive.value);
    }
    rows.push(row);
  }
  return { headers, rows };
}

/**
 * The titles a `.each` block prints, one per table row, or undefined when the
 * rows are not literal primitives. `jestOnly` is true when Jest is the only
 * runner the file can belong to; `jestPossible` when Jest is one of them.
 */
export function expandEachTitles(each: EachTable, title: string, jestOnly: boolean, jestPossible: boolean): string[] | undefined {
  if (each.template) {
    // Only Jest accepts a tagged template table.
    if (!jestPossible) return undefined;
    const table = templateTable(each.node);
    if (table === undefined) return undefined;
    const titles: string[] = [];
    for (const [index, row] of table.rows.entries()) {
      const interpolated = interpolateObjectTitle(title, row, index, jestOnly);
      if (interpolated === undefined) return undefined;
      titles.push(interpolated);
    }
    return titles;
  }
  // Vitest takes an argument for every `%` of the title (`%%` too, Vitest 5 `formatTitle`), also for a row that is an object; Jest prints a literal `%`.
  if (!jestOnly && title.includes("%%")) return undefined;
  if (!jestOnly && title.includes("%p")) return undefined; // see `formatArrayRowTitle`: Vitest keeps `%p` literal
  const node = unwrapParenthesizedExpression(each.node) ?? each.node;
  if (!ts.isArrayLiteralExpression(node) || node.elements.length === 0) return undefined;
  const allArrays = node.elements.every((element) => ts.isArrayLiteralExpression(unwrapParenthesizedExpression(element) ?? element));
  const titles: string[] = [];
  for (const [index, element] of node.elements.entries()) {
    const row = unwrapParenthesizedExpression(element) ?? element;
    let formatted: string | undefined;
    if (allArrays && ts.isArrayLiteralExpression(row)) {
      const cells: Primitive[] = [];
      for (const cell of row.elements) {
        const primitive = primitiveOf(cell);
        if (primitive === undefined) return undefined;
        cells.push(primitive.value);
      }
      formatted = formatArrayRowTitle(title, cells, index, jestOnly);
    } else {
      const objectRow = objectRowOf(row);
      if (objectRow !== undefined && !SUPPORTED_PLACEHOLDERS.test(title.replaceAll("%%", ""))) {
        formatted = interpolateObjectTitle(title, objectRow, index, jestOnly);
      } else {
        const primitive = primitiveOf(row);
        if (primitive === undefined) return undefined;
        formatted = formatArrayRowTitle(title, [primitive.value], index, jestOnly);
      }
    }
    if (formatted === undefined) return undefined;
    titles.push(formatted);
  }
  return titles;
}
