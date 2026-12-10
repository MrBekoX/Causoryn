import ts from "typescript";

/**
 * Registrations under a condition. A statement runs when control reaches it. A call that sits in a branch of an `if`, in
 * the arm of `?:`, in the right operand of `&&`, `||` or `??`, in a `case` or `default` clause or in a `catch` clause, or that
 * follows a statement of its block which can `return` or `throw`, runs only when that condition holds at run time (ECMA-262
 * 14.6 `if`, 13.14 conditional, 13.13 binary logical, 14.12 `switch`, 14.15 `try`, 14.10 `return`). The request does not
 * decide the condition (an environment variable, an option of a factory, a feature flag), so a route or a mount made by such a
 * call is not proven. The walk stops at the enclosing function body (or the file): a call of that function is not followed.
 */

function isFunctionBoundary(node: ts.Node): boolean {
  return (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node)
  );
}

/** True when `statement` can leave its block early: a `return` or `throw` that is not inside a nested function. */
function canExitEarly(statement: ts.Node): boolean {
  let found = false;
  const stack: ts.Node[] = [statement];
  for (let node = stack.pop(); node !== undefined && !found; node = stack.pop()) {
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
      found = true;
      break;
    }
    if (isFunctionBoundary(node) || ts.isClassLike(node)) continue; // a declaration or expression of a function does not run here
    ts.forEachChild(node, (child) => {
      stack.push(child);
    });
  }
  return found;
}

/** True when `node` runs only under a condition, between the node and its enclosing function body (or file). */
export function isConditionalSite(node: ts.Node): boolean {
  let child: ts.Node = node;
  for (let parent: ts.Node | undefined = node.parent; parent !== undefined; child = parent, parent = parent.parent) {
    if (isFunctionBoundary(parent) || ts.isSourceFile(parent)) {
      if (ts.isSourceFile(parent) && precedingStatementExits(parent.statements, child)) return true;
      return false;
    }
    if (ts.isIfStatement(parent) && (child === parent.thenStatement || child === parent.elseStatement)) return true;
    if (ts.isConditionalExpression(parent) && (child === parent.whenTrue || child === parent.whenFalse)) return true;
    if (
      ts.isBinaryExpression(parent) &&
      child === parent.right &&
      (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return true;
    }
    if (ts.isCaseClause(parent) || ts.isDefaultClause(parent) || ts.isCatchClause(parent)) return true;
    if ((ts.isBlock(parent) || ts.isModuleBlock(parent)) && precedingStatementExits(parent.statements, child)) return true;
  }
  return false;
}

function precedingStatementExits(statements: ts.NodeArray<ts.Statement>, child: ts.Node): boolean {
  for (const statement of statements) {
    if (statement === child) return false;
    if (canExitEarly(statement)) return true;
  }
  return false;
}
