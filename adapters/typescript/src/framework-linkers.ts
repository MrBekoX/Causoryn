import ts from "typescript";

import type { FrameworkDetection } from "./types.js";
import {
  declarationSpan,
  evidenceFor,
  type AnalysisContext,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import {
  firstStatementLine,
  hasModifierOfKind,
  HTTP_VERBS,
  isChainedExpressRequireCall,
  isStaticRequireCall,
  toPosix,
  walkPreOrder,
} from "./analyzer-primitives.js";
import { tryRoutePattern } from "./extract-calls-routes.js";
import { collectModuleSpecifiers } from "./extract-imports.js";
import { resolveSymbolRecord } from "./symbol-resolution.js";

/* ------------------------------------------------------------------ */
/* Faz 2.5: framework linker'ları (sprint-2 B3, TŞ §7 L3)              */
/*                                                                     */
/* İki linker vardır ve ikisi de uydurma disiplinine tabidir:          */
/* - Express : import specifier'ı tam "express" olan dosya varsa        */
/*   framework algılanır; `<app|router>.<verb>("/path", handler)`       */
/*   kayıtları jenerik route fazıyla AYNI shared helper üzerinden      */
/*   Endpoint (framework öznitelikli) + ROUTES_TO üretir.              */
/* - Next.js : App Router dosya kuralı (app/**\/route.ts fiil exportları,*/
/*   app/**\/page.tsx default export). Yol türetimi yalnızca dosya     */
/*   yolundan yapılır; handler sembolü TypeChecker/registry ile        */
/*   çözümlenir; tanınmayan kalıpta node icat EDİLMEZ, tanı notu düşer.*/
/* ------------------------------------------------------------------ */

/** Express framework tespiti: herhangi bir dosyada tam "express" importu. */
export function detectExpressFramework(
  entries: readonly SourceEntry[],
  onFileError: (entry: SourceEntry, error: unknown) => void,
): FrameworkDetection | undefined {
  const basis: string[] = [];
  for (const entry of entries) {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined) continue;
    // Per-file error boundary, as for every other analysis phase.
    try {
      for (const specifier of collectModuleSpecifiers(sourceFile)) {
        if (specifier.text === "express") {
          basis.push(`import:express@${entry.relativePath}`);
          break;
        }
      }
    } catch (error) {
      onFileError(entry, error);
    }
  }
  if (basis.length === 0) return undefined;
  return { framework: "express", basis: [...basis].sort() };
}

/**
 * Next.js framework tespiti: App Router dosya kuralı. `app/` veya
 * `src/app/` altındaki route/page kural dosyaları dayanak listelenir.
 */
export function detectNextAppRouterFramework(
  entries: readonly SourceEntry[],
): FrameworkDetection | undefined {
  const basis: string[] = [];
  for (const entry of entries) {
    if (nextAppConvention(entry.relativePath) !== undefined) {
      basis.push(`file-convention:${entry.relativePath}`);
    }
  }
  if (basis.length === 0) return undefined;
  return { framework: "nextjs", basis: [...basis].sort() };
}

/**
 * Dosya yolundan App Router kuralı türetir: `app/` (veya `src/app/`)
 * segmentinden sonraki segmentler route yoludur; kök kural dosyası "/"
 * olur. Dinamik segmentler (`[id]`) olduğu gibi korunur.
 */
const NEXT_APP_ROUTE_BASENAMES: ReadonlySet<string> = new Set([
  "route.ts",
  "route.tsx",
  "route.mts",
  "route.cts",
  "route.js",
  "route.jsx",
  "route.mjs",
  "route.cjs",
]);

const NEXT_APP_PAGE_BASENAMES: ReadonlySet<string> = new Set([
  "page.ts",
  "page.tsx",
  "page.mts",
  "page.cts",
  "page.js",
  "page.jsx",
  "page.mjs",
  "page.cjs",
]);

function nextAppConvention(
  relativePath: string,
): { readonly kind: "route" | "page"; readonly routePath: string } | undefined {
  const segments = toPosix(relativePath).split("/");
  if (segments.length < 2) return undefined;
  const appIndex =
    segments[0] === "src" && segments[1] === "app"
      ? 1
      : segments[0] === "app"
        ? 0
        : -1;
  if (appIndex < 0) return undefined;
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  const kind = NEXT_APP_ROUTE_BASENAMES.has(base)
    ? "route"
    : NEXT_APP_PAGE_BASENAMES.has(base)
      ? "page"
      : undefined;
  if (kind === undefined) return undefined;
  const routeSegments = segments.slice(appIndex + 1, -1);
  const routePath =
    routeSegments.length === 0 ? "/" : `/${routeSegments.join("/")}`;
  return { kind, routePath };
}

/**
 * Dosya içinde Express instance'ına bağlanan değişken adlarını toplar:
 * `const x = express()`, `const x = express.Router()` ve `const x = Router()`
 * (Router "express" specifier'ından ESM import veya CommonJS require ile
 * alındıysa). Denetim bulgusu 2 düzeltmesi: framework etiketi yalnızca bu
 * receiver'ların kayıtlarına yazılır — proje-geneli değil.
 */
function collectExpressInstanceVars(
  sourceFile: ts.SourceFile,
): ReadonlySet<string> {
  const instanceVars = new Set<string>();
  let defaultBinding: string | undefined;
  const namedBindings = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      const moduleSpecifier = statement.moduleSpecifier;
      if (
        moduleSpecifier === undefined ||
        !ts.isStringLiteralLike(moduleSpecifier) ||
        moduleSpecifier.text !== "express"
      ) {
        continue;
      }
      const importClause = statement.importClause;
      if (importClause === undefined) continue;
      if (importClause.name !== undefined) {
        defaultBinding = importClause.name.text;
      }
      const named = importClause.namedBindings;
      if (named !== undefined && ts.isNamedImports(named)) {
        for (const element of named.elements) {
          namedBindings.add(element.name.text);
        }
      }
      continue;
    }

    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const reqArg = isStaticRequireCall(declaration.initializer);
        if (reqArg !== undefined && reqArg.text === "express") {
          if (ts.isIdentifier(declaration.name)) {
            defaultBinding = declaration.name.text;
          } else if (ts.isObjectBindingPattern(declaration.name)) {
            for (const element of declaration.name.elements) {
              if (ts.isIdentifier(element.name)) {
                namedBindings.add(element.name.text);
              }
            }
          }
          continue;
        }
        // Zincirli CommonJS deyimleri: `const app = require("express")()`
        // ve `const router = require("express").Router()`.
        if (
          ts.isIdentifier(declaration.name) &&
          isChainedExpressRequireCall(declaration.initializer)
        ) {
          instanceVars.add(declaration.name.text);
        }
      }
    }
  }
  if (defaultBinding === undefined && namedBindings.size === 0) {
    return instanceVars;
  }

  walkPreOrder(sourceFile, undefined, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const initializer = node.initializer;
      if (initializer !== undefined && ts.isCallExpression(initializer)) {
        if (isChainedExpressRequireCall(initializer)) {
          instanceVars.add(node.name.text);
        } else {
          const callee = initializer.expression;
          const isDefaultCall =
            defaultBinding !== undefined &&
            ts.isIdentifier(callee) &&
            callee.text === defaultBinding;
          const isDefaultRouterMember =
            defaultBinding !== undefined &&
            ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === defaultBinding &&
            callee.name.text === "Router";
          const isNamedRouterCall =
            ts.isIdentifier(callee) && namedBindings.has(callee.text);
          if (isDefaultCall || isDefaultRouterMember || isNamedRouterCall) {
            instanceVars.add(node.name.text);
          }
        }
      }
    }
    return undefined;
  });
  return instanceVars;
}

/**
 * Express linker geçişi: yalnızca Express instance receiver'lı
 * `<app|router>.<verb>("/path", handler)` kayıtları framework etiketiyle
 * jenerik route helper'ına verilir (denetim bulgusu 2). Diğer verb kalıpları
 * linker'dan geçmez; Faz A jenerik fazı bunları etiketsiz üretmeye devam
 * eder. Cross-file receiver (import edilen app instance) bu dilimde
 * modellenmez — jenerik üretim etkilenmez, yalnızca etiket eksik kalır.
 */
export function collectExpressRoutes(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
): void {
  const expressInstanceVars = collectExpressInstanceVars(sourceFile);
  if (expressInstanceVars.size === 0) return;
  walkPreOrder(sourceFile, undefined, (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        expressInstanceVars.has(callee.expression.text)
      ) {
        tryRoutePattern(context, entry, sourceFile, node, "express");
      }
    }
    return undefined;
  });
}

/** Route/page kural dosyasındaki exportu Endpoint + ROUTES_TO'ya bağlar. */
function emitNextRouteEdge(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  anchor: ts.Node,
  handlerRecord: NodeRecord,
  method: string,
  routePath: string,
): void {
  const endpoint = context.assembler.ensureNode({
    kind: "Endpoint",
    qualifiedName: `${method} ${routePath}`,
    relativePath: entry.relativePath,
    language: entry.language,
    attributes: { method, path: routePath, framework: "nextjs" },
    location: declarationSpan(entry, sourceFile, anchor),
  });
  context.framework.nodeKeys.add(endpoint.key);
  const edge = context.assembler.addEdge({
    kind: "ROUTES_TO",
    from: endpoint,
    to: handlerRecord,
    resolution: "verified",
    evidence: evidenceFor(
      entry,
      sourceFile,
      anchor,
      "route-attribute",
      `ROUTES_TO: Next.js App Router convention export '${endpoint.node.qualifiedName}' (${entry.relativePath}) was resolved by the TypeChecker to symbol ${handlerRecord.node.qualifiedName}.`,
    ),
  });
  context.framework.edges.push(edge);
}

/**
 * route.ts fiil exportları: `export function GET(...)` / `export const GET
 * = ...` biçimindeki HTTP fiil adlı exportlar route handler'dır. Hiç tanınan
 * fiil exportu yoksa kenar üretilmez ve tanı notu düşer (uydurma yasak).
 */
function collectNextRouteHandlers(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  routePath: string,
): void {
  const { assembler } = context;
  let verbExports = 0;

  const handlerRecordOf = (name: ts.Identifier): NodeRecord | undefined => {
    const symbol = context.checker.getSymbolAtLocation(name);
    const declaration = symbol?.getDeclarations()?.[0];
    return resolveSymbolRecord(context, entry, symbol, declaration);
  };

  for (const statement of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      hasModifierOfKind(statement, ts.SyntaxKind.ExportKeyword)
    ) {
      const name = statement.name;
      if (name === undefined || !HTTP_VERBS.has(name.text.toLowerCase())) continue;
      const record = handlerRecordOf(name);
      if (record === undefined) {
        assembler.addWarning(
          `Next.js route handler unresolved: ${entry.relativePath} '${name.text}' (no edge created)`,
        );
        continue;
      }
      verbExports += 1;
      emitNextRouteEdge(
        context,
        entry,
        sourceFile,
        statement,
        record,
        name.text.toUpperCase(),
        routePath,
      );
      continue;
    }

    if (
      ts.isVariableStatement(statement) &&
      hasModifierOfKind(statement, ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        if (!HTTP_VERBS.has(declaration.name.text.toLowerCase())) continue;
        const record = handlerRecordOf(declaration.name);
        if (record === undefined) {
          assembler.addWarning(
            `Next.js route handler unresolved: ${entry.relativePath} '${declaration.name.text}' (no edge created)`,
          );
          continue;
        }
        verbExports += 1;
        emitNextRouteEdge(
          context,
          entry,
          sourceFile,
          statement,
          record,
          declaration.name.text.toUpperCase(),
          routePath,
        );
      }
      continue;
    }
  }

  if (verbExports === 0) {
    context.framework.diagnostics.push({
      relativePath: entry.relativePath,
      code: "FRAMEWORK_PATTERN_UNKNOWN",
      message: `Next.js App Router route file ('${entry.relativePath}') has no recognized HTTP verb export (expected: export function GET|POST|... or export const GET = ...); no edge created, no node invented.`,
      line: firstStatementLine(sourceFile),
    });
  }
}

/**
 * page.tsx default exportu: `export default function Name(...)` /
 * `export default Name` sembolü registry/TypeChecker ile çözümlenir ve
 * `GET <routePath>` Endpoint'ine bağlanır. Anonim default export için sembol
 * icat EDİLMEZ; tanı notu düşer.
 */
function collectNextPageHandler(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  routePath: string,
): void {
  let handlerRecord: NodeRecord | undefined;
  let anchor: ts.Node | undefined;
  let defaultExportSeen = false;

  for (const statement of sourceFile.statements) {
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      hasModifierOfKind(statement, ts.SyntaxKind.DefaultKeyword)
    ) {
      defaultExportSeen = true;
      anchor = statement;
      const name = statement.name;
      if (name !== undefined && ts.isIdentifier(name)) {
        const symbol = context.checker.getSymbolAtLocation(name);
        const declaration = symbol?.getDeclarations()?.[0];
        handlerRecord = resolveSymbolRecord(context, entry, symbol, declaration);
      }
      break;
    }
    if (ts.isExportAssignment(statement)) {
      defaultExportSeen = true;
      anchor = statement;
      if (ts.isIdentifier(statement.expression)) {
        const symbol = context.checker.getSymbolAtLocation(statement.expression);
        const declaration = symbol?.getDeclarations()?.[0];
        handlerRecord = resolveSymbolRecord(context, entry, symbol, declaration);
      }
      break;
    }
  }

  if (handlerRecord !== undefined && anchor !== undefined) {
    emitNextRouteEdge(
      context,
      entry,
      sourceFile,
      anchor,
      handlerRecord,
      "GET",
      routePath,
    );
    return;
  }

  context.framework.diagnostics.push({
    relativePath: entry.relativePath,
    code: "FRAMEWORK_PATTERN_UNKNOWN",
    message: defaultExportSeen
      ? `Next.js App Router page file ('${entry.relativePath}') has an unnamed/anonymous default export; no symbol invented, no edge created.`
      : `Next.js App Router page file ('${entry.relativePath}') has no recognized default export; no edge created, no node invented.`,
    line: firstStatementLine(sourceFile),
  });
}

/** Next.js linker geçişi: kural dosyasına göre route/page çıkarımı. */
export function collectNextAppRouterRoutes(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
): void {
  const convention = nextAppConvention(entry.relativePath);
  if (convention === undefined) return;
  if (convention.kind === "route") {
    collectNextRouteHandlers(context, entry, sourceFile, convention.routePath);
  } else {
    collectNextPageHandler(context, entry, sourceFile, convention.routePath);
  }
}
