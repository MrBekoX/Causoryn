import ts from "typescript";

import { lazySlot, type AnalysisContext } from "./analyzer-graph.js";
import { unwrapAliasSymbol, walkPreOrder } from "./analyzer-primitives.js";

/**
 * Reassigned callees. A call `impl()` is bound by the TypeChecker through the declared type of `impl`, so after `let impl =
 * slow; impl = fast;` the checker still reports the declaration of `slow`, while the program runs `fast` (ECMA-262 13.15.2
 * assignment, 6.2.5 references: the value of the binding at call time). Following a variable or a property to the function
 * it was initialised with is therefore sound only when nothing in the analysis set assigns to it again. This module finds
 * the symbols that are assigned after their declaration; a call through such a symbol is `heuristic`, with the assigned
 * functions as candidates.
 */

/** One assignment to a symbol: the written target, and the assigned expression, which is `undefined` when the value cannot be read (a compound assignment, a destructuring target, a `for ... of` variable). */
export interface WriteSite {
  readonly target: ts.Node;
  readonly value: ts.Expression | undefined;
}

export interface WrittenSymbols {
  readonly writes: ReadonlyMap<ts.Symbol, readonly WriteSite[]>;
}

const ASSIGNMENT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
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

function stripWrappers(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** The symbol an assignment target writes: a name, or the property a `a.b` / `a["b"]` target names. */
function targetSymbol(checker: ts.TypeChecker, target: ts.Expression): ts.Symbol | undefined {
  const expression = stripWrappers(target);
  if (ts.isIdentifier(expression)) return unwrapAliasSymbol(checker, checker.getSymbolAtLocation(expression));
  if (ts.isPropertyAccessExpression(expression)) return checker.getSymbolAtLocation(expression.name);
  if (ts.isElementAccessExpression(expression)) {
    const key = expression.argumentExpression;
    return ts.isStringLiteralLike(key) ? checker.getSymbolAtLocation(key) : undefined;
  }
  return undefined;
}

/** Records the symbols a destructuring assignment target writes (`[a, b] = ...`, `({ a, b: c } = ...)`). */
function collectDestructured(
  checker: ts.TypeChecker,
  pattern: ts.Expression,
  add: (symbol: ts.Symbol | undefined, target: ts.Node, value: ts.Expression | undefined) => void,
): void {
  const stack: ts.Expression[] = [pattern];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const expression = stripWrappers(node);
    if (ts.isArrayLiteralExpression(expression)) {
      for (const element of expression.elements) stack.push(ts.isSpreadElement(element) ? element.expression : element);
    } else if (ts.isObjectLiteralExpression(expression)) {
      for (const property of expression.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          const local = checker.getShorthandAssignmentValueSymbol(property);
          add(unwrapAliasSymbol(checker, local), property, undefined);
          if (local !== undefined) add(local, property, undefined); // the local binding itself (a `let { a } = require(...)` written again)
        }
        else if (ts.isPropertyAssignment(property)) stack.push(property.initializer);
        else if (ts.isSpreadAssignment(property)) stack.push(property.expression);
      }
    } else if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      stack.push(expression.left); // a default value in a destructuring target: `[a = 1] = ...`
    } else {
      add(targetSymbol(checker, expression), expression, undefined);
      if (ts.isIdentifier(expression)) add(checker.getSymbolAtLocation(expression), expression, undefined);
    }
  }
}

/** Every symbol of the analysis set that is assigned after its declaration, with the assigned values. */
function collectWrittenSymbols(context: AnalysisContext): WrittenSymbols {
  const writes = new Map<ts.Symbol, WriteSite[]>();
  const add = (symbol: ts.Symbol | undefined, target: ts.Node, value: ts.Expression | undefined): void => {
    if (symbol === undefined) return;
    const sites = writes.get(symbol);
    if (sites === undefined) writes.set(symbol, [{ target, value }]);
    else sites.push({ target, value });
  };
  for (const entry of context.entryByRelativePath.values()) {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined) continue;
    try {
      walkPreOrder<undefined>(sourceFile, undefined, (node) => {
        if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
          const left = stripWrappers(node.left);
          if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left))) {
            collectDestructured(context.checker, left, add);
          } else {
            const value = node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? node.right : undefined;
            add(targetSymbol(context.checker, left), left, value);
            // `x = ...` on a local that aliases an import or a `require` binding: the local symbol itself is written, not only what it aliases
            if (ts.isIdentifier(left)) {
              const local = context.checker.getSymbolAtLocation(left);
              if (local !== undefined && local !== targetSymbol(context.checker, left)) add(local, left, value);
            }
          }
        } else if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
          collectDestructured(context.checker, node.initializer, add);
        }
        return undefined;
      });
    } catch {
      // a file the walk cannot finish keeps the writes found so far; the other files are still read
    }
  }
  return { writes };
}

/** The symbol a call expression's callee names (a variable, a property, a function), or undefined. */
export function calleeSymbolOf(checker: ts.TypeChecker, callee: ts.Expression): ts.Symbol | undefined {
  const expression = stripWrappers(callee);
  if (ts.isIdentifier(expression)) return unwrapAliasSymbol(checker, checker.getSymbolAtLocation(expression));
  if (ts.isPropertyAccessExpression(expression)) return checker.getSymbolAtLocation(expression.name);
  return undefined;
}

/** True when `site` is the assignment that declares the symbol (a JavaScript expando such as `exports.run = ...`), not a later assignment. */
function isDeclaringWrite(symbol: ts.Symbol, site: WriteSite): boolean {
  const target = ts.isExpression(site.target) ? stripWrappers(site.target) : site.target;
  const declarations = symbol.getDeclarations() ?? [];
  if (declarations.some((declaration: ts.Node) => declaration === target || declaration === target.parent || (ts.isPropertyAccessExpression(target) && declaration === target.name))) return true;
  // `this.f = f` in a constructor of the class that declares the property `f` initialises it.
  if (ts.isPropertyAccessExpression(target) && target.expression.kind === ts.SyntaxKind.ThisKeyword) {
    const constructor = ts.findAncestor(target, ts.isConstructorDeclaration);
    return constructor !== undefined && declarations.some((declaration: ts.Node) => ts.isPropertyDeclaration(declaration) && declaration.parent === constructor.parent);
  }
  return false;
}

/**
 * True when the binding a call goes through can hold another function at call time: it is assigned after its declaration,
 * it is declared by more than one assignment, or it is a `var` or a function declared more than once (the later
 * declaration wins at run time).
 */
export function isRebound(written: WrittenSymbols, symbol: ts.Symbol): boolean {
  const sites = written.writes.get(symbol) ?? [];
  const declarations = symbol.getDeclarations() ?? [];
  const later = sites.filter((site) => !isDeclaringWrite(symbol, site));
  if (sites.length > 1) return true; // several assignments: the later ones replace the earlier (`exports.f = a; exports.f = b`, `f = a; f = b`)
  if (later.length > 0) {
    // A method that is only declared (an interface or abstract member, `Svc.prototype.extra = function () {}`) is implemented by its one assignment.
    const implemented = declarations.some((declaration) => (ts.isMethodDeclaration(declaration) || ts.isFunctionDeclaration(declaration)) && declaration.body !== undefined);
    if ((symbol.flags & ts.SymbolFlags.Method) !== 0 && !implemented) return false;
    return true;
  }
  if ((symbol.flags & ts.SymbolFlags.FunctionScopedVariable) !== 0 && declarations.filter(ts.isVariableDeclaration).length > 1) return true;
  return (symbol.flags & ts.SymbolFlags.Function) !== 0 && declarations.filter((declaration) => ts.isFunctionDeclaration(declaration) && declaration.body !== undefined).length > 1;
}

/** The assignments of the analysis set, collected once per analysis. */
export function writtenSymbolsOf(context: AnalysisContext): WrittenSymbols {
  return lazySlot(context, "written", () => collectWrittenSymbols(context));
}
