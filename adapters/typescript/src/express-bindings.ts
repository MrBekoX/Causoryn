import ts from "typescript";

import { isStaticRequireCall } from "./analyzer-primitives.js";

export function unwrap(expression: ts.Expression): ts.Expression {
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

/** Joins a mount path and a route path the way the Express layers do: `/` adds nothing, a trailing `/` of the mount path is dropped. */
export function joinExpressPaths(prefix: string, routePath: string): string {
  const base = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (routePath === "/") return base === "" ? "/" : base;
  return `${base}${routePath}`;
}

/** The module specifier text an import binding or a `require` binding comes from, with the name it binds ("default", "Router", ...). */
export function expressBindingOf(symbol: ts.Symbol | undefined): "default" | "Router" | undefined {
  for (const declaration of symbol?.getDeclarations() ?? []) {
    if (ts.isImportClause(declaration)) {
      const specifier = declaration.parent.moduleSpecifier;
      if (ts.isStringLiteralLike(specifier) && specifier.text === "express" && declaration.name !== undefined) return "default";
    } else if (ts.isNamespaceImport(declaration)) {
      const specifier = declaration.parent.parent.moduleSpecifier;
      if (ts.isStringLiteralLike(specifier) && specifier.text === "express") return "default";
    } else if (ts.isImportSpecifier(declaration)) {
      const specifier = declaration.parent.parent.parent.moduleSpecifier;
      if (!ts.isStringLiteralLike(specifier) || specifier.text !== "express") continue;
      const imported = (declaration.propertyName ?? declaration.name).text;
      if (imported === "Router") return "Router";
      if (imported === "default") return "default";
    } else if (ts.isImportEqualsDeclaration(declaration)) {
      const reference = declaration.moduleReference;
      if (ts.isExternalModuleReference(reference) && ts.isStringLiteralLike(reference.expression) && reference.expression.text === "express") return "default";
    } else if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)) {
      const required = isStaticRequireCall(declaration.initializer);
      if (required?.text === "express") return "default";
    } else if (ts.isBindingElement(declaration)) {
      const pattern = declaration.parent;
      const variable = pattern.parent;
      if (ts.isObjectBindingPattern(pattern) && ts.isVariableDeclaration(variable) && isStaticRequireCall(variable.initializer)?.text === "express") {
        const imported = (declaration.propertyName !== undefined && ts.isIdentifier(declaration.propertyName) ? declaration.propertyName : declaration.name);
        if (ts.isIdentifier(imported) && imported.text === "Router") return "Router";
      }
    }
  }
  return undefined;
}
