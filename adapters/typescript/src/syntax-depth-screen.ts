import ts from "typescript";

import type { TypeScriptAdapterDiagnostic } from "./types.js";
import type { GraphAssembler, SourceEntry } from "./analyzer-graph.js";
import { canonicalPath, displayPathUnderRoot } from "./analyzer-primitives.js";

/**
 * Deepest syntax nesting handed to the TypeScript parser, binder and checker.
 * They recurse at least one stack frame per level and overflow the call stack
 * after a few thousand levels (logical-operator chains after about 1000), which
 * `program.getTypeChecker()` would throw for the whole program. A file nested
 * deeper is replaced by an empty module and indexed at file level only — as a
 * fixed bound, independent of the stack size of the hosting thread. Chains of
 * the binary operators TypeScript binds and checks iteratively do not count
 * (see `isIterativelyBoundBinary`).
 */
export const MAX_SYNTAX_NESTING_DEPTH = 500;

const SYNTAX_DEPTH_LIMIT_MESSAGE =
  `syntax nesting exceeds the analysis limit (${String(MAX_SYNTAX_NESTING_DEPTH)} levels); the file is indexed at file level only`;

/** Empty modules standing in for depth-limited files (recognized again when an incremental run reuses them). */
const depthLimitedSubstitutes = new WeakSet<ts.SourceFile>();
const syntaxDepthVerdicts = new WeakMap<ts.SourceFile, boolean>();

/**
 * Binary expressions whose operand chains TypeScript 5.9 handles without one
 * recursion per link. The parser builds left-associative chains (`,` and `||`
 * included) in a loop and right-associative `=`/`**` chains with one cheap
 * self-call per link; the binder (`createBindBinaryExpressionFlow`) and the
 * checker (`createCheckBinaryExpression`) walk every binary operator on a
 * trampoline. The exceptions are the logical operators `&&`, `||`, `??` and
 * their assignment forms, which the binder binds through the recursive
 * `bindLogicalLikeExpression`, and destructuring assignments, which the binder
 * and the checker hand back to their recursive `bind`/`checkExpression`.
 */
function isIterativelyBoundBinary(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  switch (node.operatorToken.kind) {
    case ts.SyntaxKind.AmpersandAmpersandToken:
    case ts.SyntaxKind.BarBarToken:
    case ts.SyntaxKind.QuestionQuestionToken:
    case ts.SyntaxKind.AmpersandAmpersandEqualsToken:
    case ts.SyntaxKind.BarBarEqualsToken:
    case ts.SyntaxKind.QuestionQuestionEqualsToken:
      return false;
    case ts.SyntaxKind.EqualsToken:
      return !ts.isObjectLiteralExpression(node.left) && !ts.isArrayLiteralExpression(node.left);
    default:
      return true;
  }
}

/** Iterative (explicit stack) nesting check, JSDoc included; memoized per SourceFile. */
function exceedsSyntaxNestingDepth(sourceFile: ts.SourceFile): boolean {
  const known = syntaxDepthVerdicts.get(sourceFile);
  if (known !== undefined) return known;
  let exceeds = false;
  const nodes: ts.Node[] = [sourceFile];
  const depths: number[] = [0];
  while (nodes.length > 0) {
    const node = nodes.pop() as ts.Node;
    const depth = depths.pop() as number;
    if (depth > MAX_SYNTAX_NESTING_DEPTH) {
      exceeds = true;
      break;
    }
    const nodeIsIterativeBinary = isIterativelyBoundBinary(node);
    const push = (child: ts.Node): undefined => {
      nodes.push(child);
      depths.push(nodeIsIterativeBinary && isIterativelyBoundBinary(child) ? depth : depth + 1);
      return undefined;
    };
    ts.forEachChild(node, push);
    const jsDoc = (node as { readonly jsDoc?: readonly ts.Node[] }).jsDoc;
    if (jsDoc !== undefined) for (const doc of jsDoc) push(doc);
  }
  syntaxDepthVerdicts.set(sourceFile, exceeds);
  return exceeds;
}

/**
 * Screens every SourceFile the program obtains from `host` (TypeScript lib
 * files excepted): a file nested deeper than `MAX_SYNTAX_NESTING_DEPTH`, or one
 * whose parse overflows the stack, is replaced by an empty module and reported
 * through `onLimited`.
 */
export function configureSyntaxDepthScreen(
  host: ts.CompilerHost,
  resolvedLibDir: string | undefined,
  onLimited: (fileName: string) => void,
): void {
  const libDirKey = resolvedLibDir === undefined ? undefined : canonicalPath(resolvedLibDir);
  const libDirKeyWithSlash =
    libDirKey === undefined ? undefined : libDirKey.endsWith("/") ? libDirKey : `${libDirKey}/`;

  const screen = (
    fileName: string,
    languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions,
    obtain: () => ts.SourceFile | undefined,
  ): ts.SourceFile | undefined => {
    if (libDirKeyWithSlash !== undefined && canonicalPath(fileName).startsWith(libDirKeyWithSlash)) {
      return obtain();
    }
    let sourceFile: ts.SourceFile | undefined;
    let parseOverflowed = false;
    try {
      sourceFile = obtain();
    } catch (error) {
      // The TypeScript parser recurses per nesting level too.
      if (!(error instanceof RangeError)) throw error;
      parseOverflowed = true;
    }
    if (sourceFile !== undefined) {
      if (depthLimitedSubstitutes.has(sourceFile)) {
        onLimited(fileName);
        return sourceFile;
      }
      if (!exceedsSyntaxNestingDepth(sourceFile)) return sourceFile;
    } else if (!parseOverflowed) {
      return undefined;
    }
    onLimited(fileName);
    const substitute = ts.createSourceFile(fileName, "", languageVersionOrOptions, true);
    depthLimitedSubstitutes.add(substitute);
    syntaxDepthVerdicts.set(substitute, false);
    return substitute;
  };

  const baseGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
    screen(fileName, languageVersionOrOptions, () =>
      baseGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile),
    );
  if (host.getSourceFileByPath !== undefined) {
    const baseGetSourceFileByPath = host.getSourceFileByPath.bind(host);
    host.getSourceFileByPath = (fileName, pathArg, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
      screen(fileName, languageVersionOrOptions, () =>
        baseGetSourceFileByPath(fileName, pathArg, languageVersionOrOptions, onError, shouldCreateNewSourceFile),
      );
  }
}

/** `program.getTypeChecker()` inside an error boundary: binding every file may still throw. */
export function createTypeCheckerWithinBoundary(
  program: ts.Program,
): { readonly checker?: ts.TypeChecker; readonly failure?: string } {
  try {
    return { checker: program.getTypeChecker() };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
}

export type ModuleResolver = (moduleName: string, containingFile: string) => ts.ResolvedModuleFull | undefined;

/** Longer specifiers are resolved without memoization, so memo keys stay small. */
const MAX_MEMOIZED_SPECIFIER_CHARS = 4096;

/**
 * Memoizes one analysis run's module resolution per (containing file,
 * specifier): the outcome is a pure function of both for a fixed source set,
 * and the program hook plus the IMPORTS phase ask for every pair again.
 */
export function memoizeModuleResolver(resolve: ModuleResolver): ModuleResolver {
  const outcomes = new Map<string, ts.ResolvedModuleFull | null>();
  return (moduleName, containingFile) => {
    if (moduleName.length > MAX_MEMOIZED_SPECIFIER_CHARS) return resolve(moduleName, containingFile);
    const key = `${containingFile}\0${moduleName}`;
    const known = outcomes.get(key);
    if (known !== undefined) return known ?? undefined;
    const resolved = resolve(moduleName, containingFile);
    outcomes.set(key, resolved ?? null);
    return resolved;
  };
}

/**
 * Reports the files the syntax nesting screen replaced: an ADAPTER_LIMIT
 * diagnostic per analyzed source (returned, in source order) and one warning per
 * other program file (for example a node_modules declaration file).
 */
export function reportSyntaxDepthLimits(
  assembler: GraphAssembler,
  sortedEntries: readonly SourceEntry[],
  depthLimitedKeys: ReadonlySet<string>,
  rootPosix: string,
): TypeScriptAdapterDiagnostic[] {
  const entryKeys = new Set(sortedEntries.map((entry) => entry.absoluteKey));
  for (const key of [...depthLimitedKeys].sort()) {
    if (entryKeys.has(key)) continue;
    assembler.addWarning(
      `declaration file ignored: ${displayPathUnderRoot(key, rootPosix)} (${SYNTAX_DEPTH_LIMIT_MESSAGE})`,
    );
  }
  return sortedEntries
    .filter((entry) => depthLimitedKeys.has(entry.absoluteKey))
    .map((entry) => ({
      relativePath: entry.relativePath,
      code: "ADAPTER_LIMIT",
      message: SYNTAX_DEPTH_LIMIT_MESSAGE,
      line: 0,
    }));
}
