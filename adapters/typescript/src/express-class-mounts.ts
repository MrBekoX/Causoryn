import ts from "typescript";

import type { AnalysisContext } from "./analyzer-graph.js";
import { unwrapAliasSymbol } from "./analyzer-primitives.js";
import { concreteClassCountOf } from "./dispatch-overrides.js";
import { unwrap } from "./express-bindings.js";
import { writtenSymbolsOf } from "./reassigned-callees.js";

/**
 * Routers that a base class creates for every object. `router = Router()` in an abstract base class (or `this.router = Router()` in its
 * constructor) is one creation site, but one router per object of each concrete class that inherits it; the Express model uses these two
 * questions to tell which mount serves which registrations.
 */

/** The class that builds the object whose router `<x>.router` mounts: `new C().router`, or a `const` variable initialised with `new C()` that is never assigned again; undefined otherwise. */
export function builtClassOf(context: AnalysisContext, expression: ts.Expression): ts.ClassLikeDeclaration | undefined {
  const node = unwrap(expression);
  if (!ts.isPropertyAccessExpression(node)) return undefined;
  let owner = unwrap(node.expression);
  if (ts.isIdentifier(owner)) {
    const symbol = context.checker.getSymbolAtLocation(owner);
    const declarations = symbol?.getDeclarations() ?? [];
    const declaration = declarations[0];
    if (symbol === undefined || declarations.length !== 1 || declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
    if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 || writtenSymbolsOf(context).writes.has(symbol)) return undefined;
    owner = unwrap(declaration.initializer);
  }
  if (!ts.isNewExpression(owner)) return undefined;
  const raw = context.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(owner.expression) ? owner.expression.name : owner.expression);
  const symbol = raw === undefined ? undefined : unwrapAliasSymbol(context.checker, raw) ?? raw;
  const declarations = symbol?.getDeclarations()?.filter(ts.isClassLike) ?? [];
  return declarations.length === 1 ? declarations[0] : undefined;
}

/**
 * True when `creation` (a router or application) sits in an instance member of a class (a field initializer, a constructor, a method) that
 * several concrete classes inherit: the site runs once per object of each of them.
 */
export function creationSharedAcrossClasses(context: AnalysisContext, creation: ts.CallExpression): boolean {
  let member: ts.Node | undefined;
  for (let current: ts.Node | undefined = creation.parent; current !== undefined; current = current.parent) {
    if (ts.isClassLike(current)) return member !== undefined && concreteClassCountOf(context, current) >= 2;
    if (ts.isPropertyDeclaration(current) || ts.isMethodDeclaration(current) || ts.isConstructorDeclaration(current) || ts.isGetAccessorDeclaration(current) || ts.isSetAccessorDeclaration(current)) {
      const isStatic = ts.canHaveModifiers(current) && (ts.getModifiers(current)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ?? false);
      if (isStatic) return false;
      member = current;
    } else if (ts.isClassStaticBlockDeclaration(current)) return false;
  }
  return false;
}
