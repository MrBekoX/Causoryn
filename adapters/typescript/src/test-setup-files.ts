/**
 * Setup files of a test runner. Jest runs every file of `setupFiles` and `setupFilesAfterEnv` before each test file (Jest
 * configuration: `setupFiles`, `setupFilesAfterEnv`), and Vitest runs every file of `test.setupFiles` (Vitest configuration:
 * `setupFiles`). A `jest.mock` / `vi.mock` call in such a file replaces the module in every test file the configuration
 * covers, so the tests run the replacement. This module finds the setup files of the runner a test file belongs to, so that
 * their mocks count as the mocks of the test file. A configuration option the worker cannot read, or a listed file the request
 * does not contain, makes the effect of the setup unknown; the caller then caps the edges of the tests.
 */

import { posix } from "node:path";

import ts from "typescript";

import { canonicalPath, isStaticRequireCall, walkPreOrder } from "./analyzer-primitives.js";
import { lazySlot, type AnalysisContext, type SourceEntry } from "./analyzer-graph.js";
import { collectedBy, configDirOf, dirOf, joinDir, runnerRulesOf, stringList, type Runner } from "./test-collection.js";

export interface SetupFiles {
  /** The setup files the request contains, and the project files they import (side-effect imports and `require`), nearest first. */
  readonly entries: readonly SourceEntry[];
  /** Why the setup of the file is not known, when it is not. */
  readonly unreadable?: string;
}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SETUP_OPTIONS: Readonly<Record<"jest" | "vitest", readonly string[]>> = {
  jest: ["setupFiles", "setupFilesAfterEnv"],
  vitest: ["setupFiles"],
};
const MAX_SETUP_FILES = 32;
const MAX_IMPORT_DEPTH = 3;

function entryAt(context: AnalysisContext, path: string): SourceEntry | undefined {
  const direct = context.entryByRelativePath.get(path);
  if (direct !== undefined) return direct;
  for (const extension of SOURCE_EXTENSIONS) {
    const entry = context.entryByRelativePath.get(`${path}${extension}`);
    if (entry !== undefined) return entry;
  }
  return undefined;
}

/** The files a setup file imports for their effects: relative `import "./x"`, `import ... from "./x"` and `require("./x")`. */
function importedEntries(context: AnalysisContext, entry: SourceEntry): SourceEntry[] {
  const sourceFile = entry.sourceFile;
  if (sourceFile === undefined) return [];
  const found: SourceEntry[] = [];
  const note = (specifier: string): void => {
    if (!specifier.startsWith(".")) return;
    const resolved = context.resolveModule(specifier, entry.absolutePath);
    const target = resolved === undefined ? undefined : context.entries.get(canonicalPath(resolved.resolvedFileName));
    if (target !== undefined && !found.includes(target)) found.push(target);
  };
  walkPreOrder<undefined>(sourceFile, undefined, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) note(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node)) {
      const specifier = isStaticRequireCall(node);
      if (specifier !== undefined) note(specifier.text);
    }
    return undefined;
  });
  return found;
}

function withImports(context: AnalysisContext, roots: readonly SourceEntry[]): SourceEntry[] {
  const seen = new Set<SourceEntry>();
  const ordered: SourceEntry[] = [];
  let level = [...roots];
  for (let depth = 0; depth <= MAX_IMPORT_DEPTH && level.length > 0; depth += 1) {
    const next: SourceEntry[] = [];
    for (const entry of level) {
      if (seen.has(entry) || ordered.length >= MAX_SETUP_FILES) continue;
      seen.add(entry);
      ordered.push(entry);
      if (depth < MAX_IMPORT_DEPTH) next.push(...importedEntries(context, entry));
    }
    level = next;
  }
  return ordered;
}

/** The setup entries of one runner configuration directory, read once per analysis. */
function setupOfRunner(context: AnalysisContext, runner: "jest" | "vitest", dir: string): SetupFiles {
  const memo = lazySlot(context, "setupFiles", () => new Map<string, SetupFiles>());
  const key = `${runner}:${dir}`;
  const known = memo.get(key);
  if (known !== undefined) return known;
  const found = readSetupOf(context, runner, dir);
  memo.set(key, found);
  return found;
}


function readSetupOf(context: AnalysisContext, runner: "jest" | "vitest", dir: string): SetupFiles {
  const rules = runnerRulesOf(context, runner, dir);
  const config = rules.config;
  if (config === undefined) return { entries: [] };
  const roots: SourceEntry[] = [];
  for (const option of SETUP_OPTIONS[runner]) {
    const value = config.option(option);
    if (value.kind === "absent") continue;
    const specifiers = stringList(value);
    if (specifiers === undefined) return { entries: [], unreadable: `${rules.source} sets '${option}' to a value that is not a list of strings` };
    for (const specifier of specifiers) {
      const explicit = specifier.startsWith("<rootDir>/") || specifier.startsWith("./") || specifier.startsWith("../");
      if (specifier.startsWith("/")) return { entries: [], unreadable: `${rules.source} lists the absolute setup file '${specifier}'` };
      const joined = posix.normalize(joinDir(dir, specifier.replace(/^<rootDir>\//, "")));
      const entry = joined.startsWith("../") ? undefined : entryAt(context, joined);
      // Vitest resolves an entry with `resolveModule(path, { paths: [root] }) ?? resolve(root, path)` (`resolvePath`), so a bare name is also the file of the root; Jest rejects a bare name that is no module.
      const packageLike = !explicit && !(runner === "vitest" && (entry !== undefined || (specifier.includes("/") && !specifier.startsWith("@"))));
      if (packageLike) continue; // a package: its code is not part of the request
      if (entry === undefined) {
        if (explicit) return { entries: [], unreadable: `${rules.source} lists the setup file '${specifier}', which the request does not contain` };
        continue;
      }
      if (!roots.includes(entry)) roots.push(entry);
    }
  }
  return { entries: withImports(context, roots) };
}

/** The setup files of the runners that collect `relativePath`, with the reason when a setup option cannot be read. */
export function setupFilesOf(context: AnalysisContext, runners: ReadonlySet<Runner>, relativePath: string): SetupFiles {
  const entries: SourceEntry[] = [];
  let unreadable: string | undefined;
  for (const runner of [...runners].sort()) {
    if ((runner !== "jest" && runner !== "vitest") || !collectedBy(context, runner, relativePath)) continue;
    const dir = configDirOf(context, runner, dirOf(relativePath));
    const found = setupOfRunner(context, runner, dir);
    unreadable ??= found.unreadable;
    for (const entry of found.entries) if (!entries.includes(entry)) entries.push(entry);
  }
  return { entries, ...(unreadable === undefined ? {} : { unreadable }) };
}
