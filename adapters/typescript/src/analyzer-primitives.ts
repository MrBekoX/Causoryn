import { isBuiltin } from "node:module";
import ts from "typescript";

import { DomainError, sha256Hex, utf8Encode } from "@causoryn/domain";

/** Adapter'ın route tespitinde tanıdığı HTTP fiilleri. */
export const HTTP_VERBS: ReadonlySet<string> = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
]);

/**
 * Node.js çekirdek modülleri (stabil genel liste). ts.resolveModuleName
 * bu ortamda bare/node: specifier'ları @types'a çözümlemediği için
 * bilinen-kural sınıflandırması kullanılır → resolution "heuristic".
 */
export const NODE_BUILTIN_MODULES: ReadonlySet<string> = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "sys",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

export function isNodeBuiltinSpecifier(specifier: string): boolean {
  if (isBuiltin(specifier)) return true;
  if (specifier.startsWith("node:")) {
    return NODE_BUILTIN_MODULES.has(specifier.slice(5));
  }
  return NODE_BUILTIN_MODULES.has(specifier);
}

export type SourceLanguage = "typescript" | "javascript";

/** TŞ §7: bu dilimde modellenmeyen yapılar açıkça beyan edilir. */
export const UNSUPPORTED_CONSTRUCTS: readonly string[] = [
  "decorators",
  "dynamic-import-with-computed-specifier",
  "reflection/metaprogramming",
  "inline-anonymous-route-handlers",
  "local-value-bindings",
  "static-initializers-and-blocks-at-module-level",
  "express-regular-expression-paths",
  "express-all-with-shared-path",
  "reassigned-callee-bindings",
  "unreadable-express-mount-prefixes",
  "next-non-default-route-file-extensions",
  "test-runner-configs-beyond-literal-patterns",
  "test-registrations-in-helper-functions",
];

const JS_EXTENSION_PATTERN = /\.(?:js|jsx|mjs|cjs)$/i;

/** Dosya uzantısına göre dil kimliği: .js/.jsx/.mjs/.cjs -> "javascript", diğerleri -> "typescript". */
export function languageForPath(relativePath: string): SourceLanguage {
  return JS_EXTENSION_PATTERN.test(relativePath) ? "javascript" : "typescript";
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

export function stripWindowsExtendedPrefix(raw: string): string {
  if (raw.startsWith("\\\\?\\UNC\\") || raw.startsWith("//?/UNC/")) {
    return `//${raw.slice(8)}`;
  }
  if (raw.startsWith("\\\\?\\") || raw.startsWith("//?/")) {
    return raw.slice(4);
  }
  return raw;
}

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Anahtar ad alanı: yol karşılaştırmaları için kanonik biçim.
 *
 * Denetim bulgusu düzeltmesi: `..`/`.` segmentleri ÇÖZÜMLLENİR. TS modül
 * çözümleme adayları normalize edilmemiş segmentler taşıyabilir
 * (`src/app/../lib/repo.ts` gibi); segmentler çözülmezse bellek-içi kaynak
 * haritası eşleşemez ve NodeNext bağ Wagner "Cannot find module" üretir
 * (diskteki kopyası olan fixture'da bu hata disk fallback'iyle maskelenir).
 */
export function normalizePosixPath(p: string): string {
  const posix = toPosix(stripWindowsExtendedPrefix(p));
  const drivePrefix = /^[a-zA-Z]:/.test(posix) ? posix.slice(0, 2) : undefined;
  const body = drivePrefix === undefined ? posix : posix.slice(2);
  const isAbsolute = body.startsWith("/");
  const segments: string[] = [];
  for (const segment of body.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      const last = segments[segments.length - 1];
      if (last !== undefined && last !== "..") {
        segments.pop();
        continue;
      }
      if (!isAbsolute) segments.push("..");
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join("/");
  if (drivePrefix !== undefined) return `${drivePrefix}/${joined}`;
  return isAbsolute ? `/${joined}` : joined;
}

export function canonicalPath(p: string): string {
  const normalized = normalizePosixPath(p);
  return ts.sys.useCaseSensitiveFileNames ? normalized : normalized.toLowerCase();
}

export function posixDirname(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "." : p.slice(0, idx);
}

export function posixJoin(base: string, relative: string): string {
  const segments = base === "" || base === "." ? [] : base.split("/").filter((s) => s !== "" && s !== ".");
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return "";
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

export function normalizeRootPosix(rawRootDir: string): string {
  const normalized = normalizePosixPath(rawRootDir);
  if (normalized === "/" || /^[a-zA-Z]:\/$/.test(normalized)) {
    return normalized;
  }
  return stripTrailingSlashes(normalized);
}

export function joinRootAndRelative(rootPosix: string, relativePath: string): string {
  return rootPosix.endsWith("/")
    ? `${rootPosix}${relativePath}`
    : `${rootPosix}/${relativePath}`;
}

export function normalizeRelativePath(raw: string): string {
  const posix = toPosix(raw);
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    throw new DomainError(
      "adapter/absolute-source-path",
      `Absolute source paths are not accepted: ${raw}`,
    );
  }
  for (const segment of posix.split("/")) {
    if (segment === "" || segment === ".") {
      throw new DomainError(
        "adapter/invalid-source-path",
        `Source path contains an empty or invalid segment: ${raw}`,
      );
    }
    if (segment === "..") {
      throw new DomainError(
        "adapter/source-path-escape",
        `Source path escapes the root: ${raw}`,
      );
    }
  }
  return posix;
}

/** Workspace-relative path of a program file for warnings, or its base name outside the root. */
export function displayPathUnderRoot(fileKey: string, rootPosix: string): string {
  const rootKey = canonicalPath(rootPosix);
  const rootKeyWithSlash = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  if (fileKey.startsWith(rootKeyWithSlash)) return fileKey.slice(rootKeyWithSlash.length);
  return fileKey.slice(fileKey.lastIndexOf("/") + 1);
}

const REGEX_META = /[.*+?^${}()|[\]\\]/g;

/**
 * Strips raw absolute workspace root prefixes from TypeScript compiler
 * diagnostics and error messages so machine paths never leak into MCP outputs.
 */
export function sanitizeWorkspacePaths(message: string, rootPosix: string, realRootPosix?: string): string {
  const roots = [rootPosix, realRootPosix]
    .filter((value): value is string => value !== undefined && value.length > 1 && value !== "/")
    .map((value) => stripTrailingSlashes(normalizePosixPath(value)))
    .filter((value) => value.length > 1 && value !== "/" && !/^[a-zA-Z]:$/.test(value));
  const uniqueRoots = [...new Set(roots)].sort((a, b) => b.length - a.length);
  let out = message;
  for (const root of uniqueRoots) {
    const flags = !ts.sys.useCaseSensitiveFileNames || /^[a-zA-Z]:/.test(root) ? "gi" : "g";
    const backslashRoot = root.replace(/\//g, "\\");
    const escapedBackslashRoot = backslashRoot.replace(/\\/g, "\\\\");
    for (const [withSep, bare] of [
      [`${root}/`, root],
      [`${backslashRoot}\\`, backslashRoot],
      [`${escapedBackslashRoot}\\\\`, escapedBackslashRoot],
    ] as const) {
      out = out.replace(new RegExp(withSep.replace(REGEX_META, "\\$&"), flags), "");
      out = out.replace(new RegExp(bare.replace(REGEX_META, "\\$&"), flags), "<workspace>");
    }
  }
  return out;
}

/**
 * Longest qualifiedName kept verbatim. A longer identifier, test title, route
 * path or composed name is cut to a head plus a marker with its full length and
 * a SHA-256 prefix of the full text, so one huge name cannot be copied into
 * every node key and per-call-site evidence rationale.
 */
export const MAX_QUALIFIED_NAME_CHARS = 512;
const TRUNCATED_NAME_HEAD_CHARS = 200;

/** Bounds one name; names up to `MAX_QUALIFIED_NAME_CHARS` are returned unchanged. */
export function boundName(raw: string): string {
  if (raw.length <= MAX_QUALIFIED_NAME_CHARS) return raw;
  let head = raw.slice(0, TRUNCATED_NAME_HEAD_CHARS);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  const digest = sha256Hex(utf8Encode(raw)).slice(0, 16);
  return `${head}...<${String(raw.length)} chars, sha256 ${digest}>`;
}

const boundedNamesByOwner = new WeakMap<object, { readonly raw: string; readonly bounded: string }>();

/**
 * `boundName` memoized on the AST node or symbol the name belongs to: an owner
 * name is composed into the name of every member, so it is hashed only once.
 */
export function boundNameOf(owner: object, raw: string): string {
  if (raw.length <= MAX_QUALIFIED_NAME_CHARS) return raw;
  const known = boundedNamesByOwner.get(owner);
  if (known !== undefined && known.raw === raw) return known.bounded;
  const bounded = boundName(raw);
  boundedNamesByOwner.set(owner, { raw, bounded });
  return bounded;
}

/** Bounded name of a named class/interface declaration (the owner part of member names). */
export function boundedDeclarationName(
  declaration: ts.ClassLikeDeclaration | ts.InterfaceDeclaration,
): string | undefined {
  const raw = declaration.name?.text;
  return raw === undefined ? undefined : boundNameOf(declaration, raw);
}

/**
 * Pushes the children of `node` onto an explicit traversal stack in reverse, so
 * they pop in source order: a pre-order walk that never recurses, for passes
 * that run over every file (expression chains may nest past the call stack).
 */
export function pushChildrenInReverse(stack: ts.Node[], node: ts.Node): void {
  const firstChild = stack.length;
  ts.forEachChild(node, (child) => {
    stack.push(child);
    return undefined;
  });
  for (let low = firstChild, high = stack.length - 1; low < high; low += 1, high -= 1) {
    const swapped = stack[low] as ts.Node;
    stack[low] = stack[high] as ts.Node;
    stack[high] = swapped;
  }
}

/**
 * A `walkPreOrder` visitor's choice of the nodes to descend into instead of the
 * node's own children, each with its context, in the order to visit them.
 */
export class ChosenChildren<C> {
  constructor(readonly entries: readonly (readonly [ts.Node, C])[]) {}
}

/**
 * Visits `root` and its descendants in pre-order (the order of a recursive
 * `ts.forEachChild` walk) on an explicit stack, so chains the TypeScript
 * binder accepts (thousands of `,` or `=` links) cannot overflow an analysis
 * phase. `visit` returns the context handed to the node's children, or the
 * `ChosenChildren` to descend into instead.
 */
export function walkPreOrder<C>(
  root: ts.Node,
  rootContext: C,
  visit: (node: ts.Node, context: C) => C | ChosenChildren<C>,
): void {
  const nodes: ts.Node[] = [root];
  const contexts: C[] = [rootContext];
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    const outcome = visit(node, contexts.pop() as C);
    if (outcome instanceof ChosenChildren) {
      for (let index = outcome.entries.length - 1; index >= 0; index -= 1) {
        const [child, childContext] = outcome.entries[index] as readonly [ts.Node, C];
        nodes.push(child);
        contexts.push(childContext);
      }
      continue;
    }
    const firstChild = nodes.length;
    pushChildrenInReverse(nodes, node);
    for (let index = firstChild; index < nodes.length; index += 1) contexts.push(outcome);
  }
}

export function unwrapParenthesizedExpression(
  expr: ts.Expression | undefined,
): ts.Expression | undefined {
  let current = expr;
  while (current !== undefined && ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

export function unwrapAliasSymbol(
  checker: ts.TypeChecker,
  symbol: ts.Symbol | undefined,
): ts.Symbol | undefined {
  if (symbol === undefined) return undefined;
  let current = symbol;
  let depth = 0;
  while ((current.flags & ts.SymbolFlags.Alias) !== 0 && depth < 16) {
    const aliased = checker.getAliasedSymbol(current);
    if (aliased === undefined || aliased === current || aliased.flags === 0) {
      break;
    }
    current = aliased;
    depth += 1;
  }
  return current;
}

export function hasModifierOfKind(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return modifiers?.some((modifier) => modifier.kind === kind) ?? false;
}

/** Bildirim satırı (1 tabanlı); dosya boşsa 1. Tanı notlarında kullanılır. */
export function firstStatementLine(
  sourceFile: ts.SourceFile,
): number {
  const first = sourceFile.statements[0];
  return first === undefined
    ? 1
    : sourceFile.getLineAndCharacterOfPosition(first.getStart(sourceFile)).line + 1;
}

/** Statik CommonJS `require("...")` çağrısını tanır; dinamik ifadeleri yoksayar. */
export function isStaticRequireCall(
  node: ts.Node | undefined,
): ts.StringLiteralLike | undefined {
  if (node === undefined || !ts.isCallExpression(node)) return undefined;
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "require") {
    return undefined;
  }
  if (node.arguments.length !== 1) return undefined;
  const arg = node.arguments[0];
  if (arg === undefined || !ts.isStringLiteralLike(arg) || arg.text.length === 0) {
    return undefined;
  }
  return arg;
}

/** `require("express")()` veya `require("express").Router()` zincirli çağrılarını tanır. */
export function isChainedExpressRequireCall(node: ts.Node | undefined): boolean {
  if (node === undefined || !ts.isCallExpression(node)) return false;
  const callee = node.expression;
  const directReq = isStaticRequireCall(callee);
  if (directReq !== undefined && directReq.text === "express") return true;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "Router") {
    const memberReq = isStaticRequireCall(callee.expression);
    if (memberReq !== undefined && memberReq.text === "express") return true;
  }
  return false;
}

export interface CjsExportFunctionMatch {
  readonly exportName: string;
  readonly kind: "Function" | "Handler";
  readonly lhs: ts.Expression;
  readonly rhs: ts.FunctionExpression | ts.ArrowFunction;
}

export function matchCjsExportAssignment(
  binary: ts.BinaryExpression,
): CjsExportFunctionMatch | undefined {
  if (binary.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return undefined;
  const rhs = binary.right;
  if (!ts.isFunctionExpression(rhs) && !ts.isArrowFunction(rhs)) return undefined;
  const lhs = binary.left;
  if (!ts.isPropertyAccessExpression(lhs)) return undefined;

  // exports.<name> = fn|arrow
  if (ts.isIdentifier(lhs.expression) && lhs.expression.text === "exports") {
    return {
      exportName: lhs.name.text,
      kind: ts.isFunctionExpression(rhs) ? "Function" : "Handler",
      lhs,
      rhs,
    };
  }
  // module.exports.<name> = fn|arrow
  if (
    ts.isPropertyAccessExpression(lhs.expression) &&
    ts.isIdentifier(lhs.expression.expression) &&
    lhs.expression.expression.text === "module" &&
    lhs.expression.name.text === "exports"
  ) {
    return {
      exportName: lhs.name.text,
      kind: ts.isFunctionExpression(rhs) ? "Function" : "Handler",
      lhs,
      rhs,
    };
  }
  // module.exports = function <name>(...)
  if (
    ts.isIdentifier(lhs.expression) &&
    lhs.expression.text === "module" &&
    lhs.name.text === "exports" &&
    ts.isFunctionExpression(rhs) &&
    rhs.name !== undefined
  ) {
    return {
      exportName: rhs.name.text,
      kind: "Function",
      lhs,
      rhs,
    };
  }
  return undefined;
}

export function extractDeclarationNameText(
  declaration: ts.Declaration,
): string | undefined {
  const name = ts.getNameOfDeclaration(declaration);
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isPropertyAccessExpression(name)) return name.name.text;
  return undefined;
}

export function inferCjsExportNodeKind(
  declaration: ts.FunctionExpression | ts.ArrowFunction,
): "Function" | "Handler" | undefined {
  const parent = declaration.parent;
  if (parent === undefined || !ts.isBinaryExpression(parent) || parent.right !== declaration) {
    return undefined;
  }
  const statement = parent.parent;
  if (statement === undefined || !ts.isExpressionStatement(statement)) {
    return undefined;
  }
  if (!ts.isSourceFile(statement.parent)) {
    return undefined;
  }
  return matchCjsExportAssignment(parent)?.kind;
}
