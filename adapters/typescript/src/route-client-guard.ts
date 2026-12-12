import ts from "typescript";

import type { AnalysisContext } from "./analyzer-graph.js";
import { unwrapAliasSymbol, unwrapParenthesizedExpression } from "./analyzer-primitives.js";

const KNOWN_HTTP_CLIENT_PACKAGES: ReadonlySet<string> = new Set([
  "axios",
  "got",
  "ky",
  "superagent",
  "undici",
]);

const HTTP_CLIENT_FACTORY_METHODS: ReadonlySet<string> = new Set([
  "create",
  "extend",
  "agent",
]);

function importedModuleNameOf(symbol: ts.Symbol | undefined): string | undefined {
  if (symbol === undefined) return undefined;
  for (const decl of symbol.getDeclarations() ?? []) {
    if (
      ts.isImportClause(decl) ||
      ts.isImportSpecifier(decl) ||
      ts.isNamespaceImport(decl)
    ) {
      let cur: ts.Node | undefined = decl;
      while (cur !== undefined && !ts.isImportDeclaration(cur)) cur = cur.parent;
      if (cur !== undefined && ts.isStringLiteralLike(cur.moduleSpecifier)) {
        return cur.moduleSpecifier.text;
      }
    }
  }
  return undefined;
}

function isKnownClientPackageName(name: string | undefined): boolean {
  if (name === undefined) return false;
  if (KNOWN_HTTP_CLIENT_PACKAGES.has(name)) return true;
  const slash = name.indexOf("/");
  return slash > 0 && KNOWN_HTTP_CLIENT_PACKAGES.has(name.slice(0, slash));
}

function declarationFromClientPackage(symbol: ts.Symbol | undefined): boolean {
  if (symbol === undefined) return false;
  for (const decl of symbol.getDeclarations() ?? []) {
    const file = decl.getSourceFile().fileName.replace(/\\/g, "/").toLowerCase();
    for (const pkg of KNOWN_HTTP_CLIENT_PACKAGES) {
      if (file.includes(`/node_modules/${pkg}/`) || file.includes(`/node_modules/@types/${pkg}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when `receiver` is provably an HTTP client instance (e.g. `axios`,
 * `axios.create(...)`, `ky.create(...)`, `got.extend(...)`, or typed from
 * `axios`/`got`/`ky`/`superagent`/`undici`).
 */
export function isKnownHttpClientReceiver(
  context: AnalysisContext,
  receiver: ts.Expression,
): boolean {
  const expr = unwrapParenthesizedExpression(receiver);
  if (expr === undefined) return false;

  const rawSym = context.checker.getSymbolAtLocation(expr);
  if (isKnownClientPackageName(importedModuleNameOf(rawSym))) return true;
  const unwrappedSym = unwrapAliasSymbol(context.checker, rawSym);
  if (declarationFromClientPackage(unwrappedSym)) return true;

  const typeSym = context.checker.getTypeAtLocation(expr).getSymbol();
  if (declarationFromClientPackage(typeSym)) return true;

  // Check `const apiClient = axios.create(...)` even when axios types are not installed.
  if (ts.isIdentifier(expr) && unwrappedSym !== undefined) {
    for (const decl of unwrappedSym.getDeclarations() ?? []) {
      if (!ts.isVariableDeclaration(decl) || decl.initializer === undefined) continue;
      const init = unwrapParenthesizedExpression(decl.initializer);
      if (init === undefined || !ts.isCallExpression(init)) continue;
      const factory = unwrapParenthesizedExpression(init.expression);
      if (factory === undefined) continue;
      if (
        ts.isPropertyAccessExpression(factory) &&
        HTTP_CLIENT_FACTORY_METHODS.has(factory.name.text)
      ) {
        const baseSym = context.checker.getSymbolAtLocation(factory.expression);
        if (
          isKnownClientPackageName(importedModuleNameOf(baseSym)) ||
          declarationFromClientPackage(unwrapAliasSymbol(context.checker, baseSym))
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * True when an argument cannot be a route handler function (e.g. an Axios
 * request body or config object literal, an array/primitive literal, or a
 * statically typed non-callable DTO/config value).
 */
function isProvablyNonCallableArgument(
  context: AnalysisContext,
  arg: ts.Expression,
): boolean {
  const expr = unwrapParenthesizedExpression(arg);
  if (expr === undefined) return true;
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return false;
  if (
    ts.isObjectLiteralExpression(expr) ||
    ts.isArrayLiteralExpression(expr) ||
    ts.isStringLiteralLike(expr) ||
    ts.isTemplateExpression(expr) ||
    ts.isNumericLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  const type = context.checker.getTypeAtLocation(expr);
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) !== 0) {
    return false;
  }
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) {
    return false;
  }
  if (type.isUnion()) {
    return type.types.every(
      (part) =>
        (part.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) === 0 &&
        part.getCallSignatures().length === 0,
    );
  }
  return true;
}

/** True when at least one non-path argument could plausibly be a route handler. */
export function hasPotentialRouteHandlerArg(
  context: AnalysisContext,
  argsAfterPath: readonly ts.Expression[],
): boolean {
  return argsAfterPath.some((arg) => !isProvablyNonCallableArgument(context, arg));
}

/**
 * True when an unproven `<x>.<verb>("/path", ...)` call is an obvious outgoing
 * HTTP client request (known client package or provably non-callable request
 * body/config arguments), so the noisy server-route warning should be skipped
 * while keeping the unproven site on the File node for the contract layer.
 */
export function shouldSuppressClientRouteWarning(
  context: AnalysisContext,
  receiver: ts.Expression,
  argsAfterPath: readonly ts.Expression[],
): boolean {
  return (
    isKnownHttpClientReceiver(context, receiver) ||
    !hasPotentialRouteHandlerArg(context, argsAfterPath)
  );
}
