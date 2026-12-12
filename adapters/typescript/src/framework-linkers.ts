import ts from "typescript";

import type { FrameworkDetection } from "./types.js";
import {
  declarationSpan,
  evidenceFor,
  lazySlot,
  type AnalysisContext,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import {
  firstStatementLine,
  hasModifierOfKind,
  toPosix,
  unwrapAliasSymbol,
} from "./analyzer-primitives.js";
import { emitExpressRoutes } from "./express-route-edges.js";
import { nextBasePathOf } from "./next-config.js";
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

const NEXT_CONFIG_BASENAMES: ReadonlySet<string> = new Set([
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "next.config.mts",
]);

/** Next.js App Router intercepting route segment prefixes: `(.)`, `(..)`, `(..)(..)`, `(...)`. */
const NEXT_INTERCEPTING_SEGMENT = /^(?:\(\.\)|\(\.\.\)|\(\.\.\)\(\.\.\)|\(\.\.\.\)).+/;

function packageDeclaresNext(jsonText: string | undefined): boolean {
  if (jsonText === undefined) return false;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = rec[field];
      if (typeof deps === "object" && deps !== null && !Array.isArray(deps)) {
        if (Object.prototype.hasOwnProperty.call(deps, "next")) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Discovers Next.js project roots in the workspace: always includes `""` (workspace
 * root, preserving legacy projects without a `package.json`), plus any subpackage
 * directory that has a `next.config.{js,mjs,ts,mts}` or declares `"next"` in its
 * `package.json`. Sorted deepest-first so nested apps claim their own routes.
 */
function discoverNextProjectRoots(
  entries: readonly SourceEntry[],
  readProjectJson?: (relativePath: string) => string | undefined,
): readonly string[] {
  const roots = new Set<string>([""]);
  const checkedDirs = new Set<string>([""]);
  for (const entry of entries) {
    const posix = toPosix(entry.relativePath);
    const segments = posix.split("/");
    if (segments.some((segment) => segment.toLowerCase() === "node_modules")) continue;
    const base = segments[segments.length - 1] ?? "";
    if (NEXT_CONFIG_BASENAMES.has(base) && segments.length >= 2) {
      roots.add(segments.slice(0, -1).join("/"));
    }
    if (readProjectJson === undefined) continue;
    for (let len = segments.length - 1; len >= 1; len -= 1) {
      const dir = segments.slice(0, len).join("/");
      if (checkedDirs.has(dir)) break;
      checkedDirs.add(dir);
      if (packageDeclaresNext(readProjectJson(`${dir}/package.json`))) {
        roots.add(dir);
      }
    }
  }
  return [...roots].sort((a, b) => {
    const depthDiff = (b === "" ? 0 : b.split("/").length) - (a === "" ? 0 : a.split("/").length);
    if (depthDiff !== 0) return depthDiff;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function resolveNextProjectMatch(
  relativePath: string,
  projectRoots: readonly string[],
): { readonly projectRoot: string; readonly localPath: string } {
  const posix = toPosix(relativePath);
  for (const root of projectRoots) {
    if (root === "") return { projectRoot: "", localPath: posix };
    if (posix.startsWith(`${root}/`)) {
      return { projectRoot: root, localPath: posix.slice(root.length + 1) };
    }
  }
  return { projectRoot: "", localPath: posix };
}

/**
 * Next.js framework tespiti: App Router dosya kuralı. Kök veya monorepo
 * alt paketlerindeki `app/` ya da `src/app/` altındaki route/page dosyaları
 * dayanak listelenir.
 */
export function detectNextAppRouterFramework(
  entries: readonly SourceEntry[],
  readProjectJson?: (relativePath: string) => string | undefined,
): FrameworkDetection | undefined {
  const projectRoots = discoverNextProjectRoots(entries, readProjectJson);
  const basis: string[] = [];
  for (const entry of entries) {
    const match = resolveNextProjectMatch(entry.relativePath, projectRoots);
    if (nextAppConvention(match.localPath) !== undefined) {
      basis.push(`file-convention:${entry.relativePath}`);
    }
  }
  if (basis.length === 0) return undefined;
  return { framework: "nextjs", basis: [...basis].sort() };
}

/**
 * The App Router file conventions, from the Next.js 16 source (`next/dist`):
 * - `server/lib/find-page-file.js` `createValidFileMatcher`: a route file is `route.<ext>` and a page file is `page.<ext>`
 *   (`createLeafPattern(['page','route'])`: `(^page|[\\/]page)\.(tsx|ts|jsx|js)$`), lower case, with an extension of the
 *   default `pageExtensions` (`server/config-shared.js`: tsx, ts, jsx, js; a `next.config` may add more);
 * - `build/route-discovery.js` `collectAppFiles`: `ignorePartFilter: (part) => part.startsWith('_')`, a path with a part that
 *   starts with `_` (a private folder) is not routed;
 * - `shared/lib/router/utils/app-paths.js` `normalizeAppPath`: a group segment `(name)` and a parallel-route segment
 *   `@name` are left out of the URL, the leaf `page` / `route` too; every other segment (also an interception marker
 *   `(.)name`, `(..)name`) stays;
 * - `server/web/http.js` `HTTP_METHODS`: GET, HEAD, OPTIONS, POST, PUT, DELETE, PATCH, in upper case.
 * The application directory is `app/`; `src/app/` is used only when there is no `app/` (`lib/find-pages-dir`).
 */
const NEXT_PAGE_EXTENSIONS: ReadonlySet<string> = new Set(["tsx", "ts", "jsx", "js"]);
/** Extensions the adapter reads that Next.js 16 does not route unless `pageExtensions` in `next.config` adds them. */
const NEXT_OTHER_EXTENSIONS: ReadonlySet<string> = new Set(["mts", "cts", "mjs", "cjs"]);
const NEXT_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH"]);

interface NextConvention {
  readonly kind: "route" | "page";
  readonly routePath: string;
  /** False for an extension outside the default `pageExtensions`: Next.js routes it only when `next.config` says so, so no Endpoint is created. */
  readonly certain: boolean;
  /** True when any folder segment is an App Router intercepting route marker (`(.)`, `(..)`, `(..)(..)`, `(...)`). */
  readonly intercepting?: true;
}

function nextAppConvention(
  relativePath: string,
  hasRootAppDirectory = false,
): NextConvention | undefined {
  const segments = toPosix(relativePath).split("/");
  if (segments.length < 2) return undefined;
  const appIndex =
    segments[0] === "src" && segments[1] === "app"
      ? 1
      : segments[0] === "app"
        ? 0
        : -1;
  if (appIndex < 0) return undefined;
  // `src/app` is the application directory only when there is no `app` (`lib/find-pages-dir`).
  if (appIndex === 1 && hasRootAppDirectory) return undefined;
  const file = segments[segments.length - 1] ?? "";
  const dot = file.indexOf(".");
  if (dot < 0) return undefined;
  const stem = file.slice(0, dot);
  const extension = file.slice(dot + 1);
  if (stem !== "route" && stem !== "page") return undefined;
  const defaultExtension = NEXT_PAGE_EXTENSIONS.has(extension);
  if (!defaultExtension && !NEXT_OTHER_EXTENSIONS.has(extension)) return undefined;
  const directories = segments.slice(appIndex + 1, -1);
  // A private folder (`_name`) opts the folder and everything below it out of routing; a slot (`@name`) is a part of the
  // layout of its parent route, not a route of its own.
  if (directories.some((segment) => segment.startsWith("_") || segment.startsWith("@"))) return undefined;
  if (directories.some((segment) => NEXT_INTERCEPTING_SEGMENT.test(segment))) {
    return { kind: stem, routePath: "/", certain: defaultExtension, intercepting: true };
  }
  const routeSegments = directories.filter((segment) => !(segment.startsWith("(") && segment.endsWith(")")));
  const routePath = routeSegments.length === 0 ? "/" : `/${routeSegments.join("/")}`;
  return { kind: stem, routePath, certain: defaultExtension };
}

/**
 * Express linker pass: the Express applications and routers are found by symbol over the whole analysis set (a variable, a
 * parameter, a property, an import or a `require`), the `use(prefix, router)` mounts are read, and every registration is
 * emitted at the full path the framework serves (see `express-routes.ts`). A registration on a receiver that is not proven to
 * be an Express application or router is not an Express route; the generic route phase decides about it.
 */
export function collectExpressRoutes(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
): void {
  emitExpressRoutes(context, entry, sourceFile);
}

/** Route/page kural dosyasındaki exportu Endpoint + ROUTES_TO'ya bağlar. */
function emitNextRouteEdge(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  anchor: ts.Node,
  handlerRecord: NodeRecord,
  method: string,
  convention: NextConvention,
): void {
  const routePath = convention.routePath;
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

function resolveExportSpecifierRecord(
  context: AnalysisContext,
  entry: SourceEntry,
  statement: ts.ExportDeclaration,
  element: ts.ExportSpecifier,
): NodeRecord | undefined {
  const rawSymbol =
    statement.moduleSpecifier !== undefined
      ? context.checker.getSymbolAtLocation(element.name)
      : (context.checker.getExportSpecifierLocalTargetSymbol(element) ??
        context.checker.getSymbolAtLocation(element.propertyName ?? element.name));
  const symbol = unwrapAliasSymbol(context.checker, rawSymbol);
  const declaration = symbol?.getDeclarations()?.[0];
  return resolveSymbolRecord(context, entry, symbol, declaration);
}

/**
 * route.ts fiil exportları: `export function GET(...)` / `export const GET
 * = ...` / `export { fn as GET } from ...` biçimindeki HTTP fiil adlı exportlar
 * route handler'dır. Hiç tanınan fiil exportu yoksa kenar üretilmez ve tanı
 * notu düşer (uydurma yasak).
 */
function collectNextRouteHandlers(
  context: AnalysisContext,
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  convention: NextConvention,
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
      if (name === undefined || !NEXT_HTTP_METHODS.has(name.text)) continue;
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
        name.text,
        convention,
      );
      continue;
    }

    if (
      ts.isVariableStatement(statement) &&
      hasModifierOfKind(statement, ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        if (!NEXT_HTTP_METHODS.has(declaration.name.text)) continue;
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
          declaration.name.text,
          convention,
        );
      }
      continue;
    }

    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue;
        const exportedName = element.name.text;
        if (!NEXT_HTTP_METHODS.has(exportedName)) continue;
        const record = resolveExportSpecifierRecord(context, entry, statement, element);
        if (record === undefined) {
          assembler.addWarning(
            `Next.js route handler unresolved: ${entry.relativePath} '${exportedName}' (no edge created)`,
          );
          continue;
        }
        verbExports += 1;
        emitNextRouteEdge(
          context,
          entry,
          sourceFile,
          element,
          record,
          exportedName,
          convention,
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
  convention: NextConvention,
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
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      const defaultSpec = statement.exportClause.elements.find(
        (element) => !element.isTypeOnly && element.name.text === "default",
      );
      if (defaultSpec !== undefined) {
        defaultExportSeen = true;
        anchor = defaultSpec;
        handlerRecord = resolveExportSpecifierRecord(context, entry, statement, defaultSpec);
        break;
      }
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
      convention,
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
  const projectRoots = lazySlot(context, "nextProjectRoots", () =>
    discoverNextProjectRoots([...context.entryByRelativePath.values()], context.readProjectJson),
  );
  const match = resolveNextProjectMatch(entry.relativePath, projectRoots);
  const rootAppDirs = lazySlot(context, "nextRootAppByProject", () => new Map<string, boolean>());
  let hasRootApp = rootAppDirs.get(match.projectRoot);
  if (hasRootApp === undefined) {
    const appPrefix = match.projectRoot === "" ? "app/" : `${match.projectRoot}/app/`;
    hasRootApp = [...context.entryByRelativePath.keys()].some((relativePath) =>
      toPosix(relativePath).startsWith(appPrefix),
    );
    rootAppDirs.set(match.projectRoot, hasRootApp);
  }
  const convention = nextAppConvention(match.localPath, hasRootApp);
  if (convention === undefined) return;
  if (convention.intercepting === true) {
    context.assembler.addWarning(
      `Next.js intercepting route not modeled: ${entry.relativePath} uses an App Router intercepting route marker ((.), (..), (..)(..), or (...)); no literal Endpoint created`,
    );
    return;
  }
  if (!convention.certain) {
    context.assembler.addWarning(
      `Next.js route not modeled: ${entry.relativePath} has an extension outside the default pageExtensions (tsx, ts, jsx, js); next.config is not read, no Endpoint created`,
    );
    return;
  }
  // The base path of the project prefixes every route; a configuration the worker cannot read leaves the path unknown.
  const basePath = nextBasePathOf(context, match.projectRoot);
  if (basePath.kind === "unreadable") {
    const warned = lazySlot(context, "nextBasePathWarned", () => new Set<string>());
    const warnKey = `${match.projectRoot}:${basePath.reason}`;
    if (!warned.has(warnKey)) {
      warned.add(warnKey);
      context.assembler.addWarning(`Next.js route not modeled: the base path of the application is not known (${basePath.reason}); no Endpoint created for its App Router files`);
    }
    return;
  }
  const prefixed: NextConvention = basePath.prefix === "" ? convention : { ...convention, routePath: convention.routePath === "/" ? basePath.prefix : `${basePath.prefix}${convention.routePath}` };
  if (convention.kind === "route") {
    collectNextRouteHandlers(context, entry, sourceFile, prefixed);
  } else {
    collectNextPageHandler(context, entry, sourceFile, prefixed);
  }
}
