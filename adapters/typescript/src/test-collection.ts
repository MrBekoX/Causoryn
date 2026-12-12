/**
 * Which test runner collects a file, decided from what the request shows:
 * the file's own imports (`vitest`, `@jest/globals`, `node:test`, `mocha`), the
 * `package.json` files above it (dependencies, scripts, `jest` / `mocha`
 * keys) and the runner configuration files, read where they are plain JSON or
 * a literal object. A file is a test file when a runner it can belong to
 * collects it by that runner's patterns (Jest `testMatch`, Vitest `include`,
 * Mocha `spec`, `node --test` patterns). A configuration the worker cannot
 * read (a function, a computed pattern, `projects`, `roots`) is never guessed:
 * the files it governs are not declared as tests and the worker warns once.
 */

import ts from "typescript";

import { isStaticRequireCall, toPosix, unwrapParenthesizedExpression, walkPreOrder } from "./analyzer-primitives.js";
import { lazySlot, type AnalysisContext, type SourceEntry } from "./analyzer-graph.js";
import { globToRegExp } from "./glob-match.js";
import { exportedConfigObject, jsonObject, objectLiteralConfig, propertyName, type ConfigObject, type OptionValue } from "./test-config-objects.js";
import { createDiskConfigReader } from "./tsconfig-disk.js";
import type { TsAdapterSourceFile } from "./types.js";

export type Runner = "jest" | "vitest" | "mocha" | "node";

export interface FileCollection {
  readonly collected: boolean;
  /** True when a runner the file can belong to has a configuration the worker does not model (so `collected` is false for lack of knowledge, not because the runner skips the file). */
  readonly unmodeled: boolean;
  readonly runners: ReadonlySet<Runner>;
}

interface Rules {
  readonly include: readonly RegExp[];
  readonly exclude: readonly RegExp[];
}

type RulesOrUnreadable = Rules | { readonly unreadable: string };

// Jest 30 `jest-config` Defaults.testMatch.
const JEST_DEFAULT = ["**/__tests__/**/*.?([mc])[jt]s?(x)", "**/?(*.)+(spec|test).?([mc])[jt]s?(x)"];
const VITEST_DEFAULT = ["**/*.{test,spec}.?(c|m)[jt]s?(x)"];
// Vitest 5 `defaultInclude` and `defaultExclude`.
const VITEST_EXCLUDE = ["**/node_modules/**", "**/.git/**"];
const NODE_DEFAULT = [
  "**/*.test.?(c|m)[jt]s",
  "**/*-test.?(c|m)[jt]s",
  "**/*_test.?(c|m)[jt]s",
  "**/test-*.?(c|m)[jt]s",
  "**/test.?(c|m)[jt]s",
  "**/test/**/*.?(c|m)[jt]s",
];
const MOCHA_EXTENSIONS = ["js", "cjs", "mjs"];
const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JS_CONFIG_EXTENSIONS = ["js", "cjs", "mjs", "ts", "mts", "cts"];
const MAX_SCRIPT_TOKENS = 200;

function compileAll(globs: readonly string[]): RegExp[] | undefined {
  const compiled: RegExp[] = [];
  for (const glob of globs) {
    const expression = globToRegExp(glob);
    if (expression === undefined) return undefined;
    compiled.push(expression);
  }
  return compiled;
}

export function dirOf(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index < 0 ? "" : relativePath.slice(0, index);
}

export function joinDir(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/** `dir` and its ancestors, deepest first, ending with the root `""`. */
function ancestorDirs(dir: string): string[] {
  const dirs: string[] = [];
  let current = dir;
  for (;;) {
    dirs.push(current);
    if (current === "") return dirs;
    current = dirOf(current);
  }
}

interface Manifest {
  readonly dir: string;
  readonly record: Readonly<Record<string, unknown>>;
}

export interface ProjectState {
  readonly manifests: Map<string, Manifest | undefined>;
  readonly files: Map<string, FileCollection>;
  readonly warned: Set<string>;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateOf(context: AnalysisContext): ProjectState {
  return lazySlot<ProjectState>(context, "testProject", () => ({ manifests: new Map(), files: new Map(), warned: new Set() }));
}

function manifestAt(context: AnalysisContext, dir: string): Manifest | undefined {
  const state = stateOf(context);
  if (state.manifests.has(dir)) return state.manifests.get(dir);
  let manifest: Manifest | undefined;
  const text = context.readProjectJson(joinDir(dir, "package.json"));
  if (text !== undefined) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) manifest = { dir, record: parsed };
    } catch {
      manifest = undefined;
    }
  }
  state.manifests.set(dir, manifest);
  return manifest;
}

function jsonConfigAt(context: AnalysisContext, path: string): Readonly<Record<string, unknown>> | undefined {
  const text = context.readProjectJson(path);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The first Mocha configuration file in `dir` that the worker does not parse (`.mocharc.yaml`, `.mocharc.yml`, `.mocharc.jsonc`; mocha 12 `CONFIG_FILES`), or undefined. */
function unparsedMochaConfigAt(context: AnalysisContext, dir: string): string | undefined {
  return [".mocharc.yaml", ".mocharc.yml", ".mocharc.jsonc"].map((name) => joinDir(dir, name)).find((path) => context.readProjectJson(path) !== undefined);
}

/** The relative path of the first `<base>.<ext>` source file of the request in `dir`. */
function sourceConfigAt(context: AnalysisContext, dir: string, base: string): SourceEntry | undefined {
  for (const extension of JS_CONFIG_EXTENSIONS) {
    const entry = context.entryByRelativePath.get(joinDir(dir, `${base}.${extension}`));
    if (entry !== undefined) return entry;
  }
  return undefined;
}

/* ------------------------- file-level evidence ------------------------- */

const SPECIFIER_RUNNERS: ReadonlyMap<string, Runner> = new Map([
  ["vitest", "vitest"],
  ["@jest/globals", "jest"],
  ["node:test", "node"],
  ["test", "node"],
  ["mocha", "mocha"],
]);

function fileEvidence(sourceFile: ts.SourceFile): Set<Runner> {
  const found = new Set<Runner>();
  const note = (specifier: string): void => {
    const runner = SPECIFIER_RUNNERS.get(specifier);
    if (runner !== undefined) found.add(runner);
  };
  walkPreOrder<null>(sourceFile, null, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) note(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node)) {
      const specifier = isStaticRequireCall(node);
      if (specifier !== undefined) note(specifier.text);
    }
    return null;
  });
  return found;
}

/* ------------------------- project-level evidence ------------------------- */

function runnerOfPackageName(name: string): Runner | undefined {
  if (name === "jest" || name === "ts-jest" || name === "babel-jest" || name.startsWith("@jest/") || name === "@types/jest") return "jest";
  if (name === "vitest" || name === "@vitest/ui" || name === "@vitest/coverage-v8") return "vitest";
  if (name === "mocha" || name === "@types/mocha") return "mocha";
  return undefined;
}

function scriptTokens(script: string): string[] {
  return script.split(/\s+/).filter((token) => token.length > 0).slice(0, MAX_SCRIPT_TOKENS);
}

function projectEvidence(context: AnalysisContext, fileDir: string): Set<Runner> {
  const found = new Set<Runner>();
  for (const dir of ancestorDirs(fileDir)) {
    const manifest = manifestAt(context, dir);
    if (manifest !== undefined) {
      for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
        const deps = manifest.record[field];
        if (!isRecord(deps)) continue;
        for (const name of Object.keys(deps)) {
          const runner = runnerOfPackageName(name);
          if (runner !== undefined) found.add(runner);
        }
      }
      const scripts = manifest.record["scripts"];
      if (isRecord(scripts)) {
        for (const value of Object.values(scripts)) {
          if (typeof value !== "string") continue;
          for (const token of scriptTokens(value)) {
            const bare = token.replace(/^[./\\]*(?:node_modules\/\.bin\/)?/, "");
            if (bare === "jest") found.add("jest");
            else if (bare === "vitest") found.add("vitest");
            else if (bare === "mocha" || bare === "_mocha") found.add("mocha");
          }
        }
      }
      if (isRecord(manifest.record["jest"])) found.add("jest");
      if (isRecord(manifest.record["mocha"])) found.add("mocha");
    }
    if (sourceConfigAt(context, dir, "jest.config") !== undefined || jsonConfigAt(context, joinDir(dir, "jest.config.json")) !== undefined) found.add("jest");
    if (sourceConfigAt(context, dir, "vitest.config") !== undefined || sourceConfigAt(context, dir, "vitest.workspace") !== undefined) found.add("vitest");
    const viteConfig = sourceConfigAt(context, dir, "vite.config");
    if (viteConfig !== undefined && /\btest\s*:/.test(viteConfig.content)) found.add("vitest");
    if (sourceConfigAt(context, dir, ".mocharc") !== undefined || jsonConfigAt(context, joinDir(dir, ".mocharc.json")) !== undefined || unparsedMochaConfigAt(context, dir) !== undefined) found.add("mocha");
  }
  return found;
}

/* ------------------------- configuration reading ------------------------- */

function stripRootDir(pattern: string): string {
  return pattern.replace(/^<rootDir>\//, "");
}

function rulesFromGlobs(include: readonly string[], exclude: readonly string[], configDir: string): RulesOrUnreadable {
  const positives = include.filter((glob) => !glob.startsWith("!")).map(stripRootDir);
  const negatives = [...include.filter((glob) => glob.startsWith("!")).map((glob) => stripRootDir(glob.slice(1))), ...exclude.map(stripRootDir)];
  const includeRegexps = compileAll(positives);
  const excludeRegexps = compileAll(negatives);
  if (includeRegexps === undefined || excludeRegexps === undefined) return { unreadable: `a pattern in ${joinDir(configDir, "the configuration")} is not a glob this worker models` };
  return { include: includeRegexps, exclude: excludeRegexps };
}

export function stringList(value: OptionValue): readonly string[] | undefined {
  if (value.kind !== "value") return undefined;
  if (typeof value.value === "string") return [value.value];
  return Array.isArray(value.value) ? value.value : undefined;
}

const JEST_UNMODELED = ["testRegex", "roots", "rootDir", "projects", "testPathIgnorePatterns", "modulePathIgnorePatterns", "testPathPattern", "preset"];
const VITEST_UNMODELED = ["projects", "workspace", "dir", "root", "browser", "environmentMatchGlobs"];

interface RunnerRules {
  readonly rules: RulesOrUnreadable;
  readonly source: string;
  /** The options the configuration sets, when the worker read them (a configuration it cannot read has none). */
  readonly config?: ConfigObject;
}

function jestRules(context: AnalysisContext, dir: string): RunnerRules {
  const jsonPath = joinDir(dir, "jest.config.json");
  const manifest = manifestAt(context, dir);
  let config: ConfigObject | undefined;
  let source = joinDir(dir, "package.json");
  const sourceConfig = sourceConfigAt(context, dir, "jest.config");
  if (sourceConfig !== undefined) {
    source = sourceConfig.relativePath;
    const object = exportedConfigObject(sourceConfig.content, sourceConfig.relativePath);
    if (object === "unreadable") return { rules: { unreadable: `${source} does not export a plain object` }, source };
    config = objectLiteralConfig(object);
    if (config.spreads) return { rules: { unreadable: `${source} ${config.spreadNote}` }, source };
  } else {
    const json = jsonConfigAt(context, jsonPath);
    if (json !== undefined) {
      config = jsonObject(json);
      source = jsonPath;
    } else if (manifest !== undefined && isRecord(manifest.record["jest"])) {
      config = jsonObject(manifest.record["jest"]);
    }
  }
  if (config === undefined) return { rules: rulesFromGlobs(JEST_DEFAULT, [], dir), source };
  const jestConfig = config;
  for (const key of JEST_UNMODELED) {
    if (config.has(key)) return { rules: { unreadable: `${source} sets '${key}'` }, source };
  }
  const testMatch = config.option("testMatch");
  if (testMatch.kind === "absent") return { rules: rulesFromGlobs(JEST_DEFAULT, [], dir), source, config: jestConfig };
  const listed = stringList(testMatch);
  if (listed === undefined) return { rules: { unreadable: `${source} sets a testMatch that is not a list of strings` }, source };
  // Jest matches the absolute path of a file (`globsToMatcher`, `hasteFS.getAllFiles()`): a glob that starts with neither `/`, `**` nor `<rootDir>` matches no file.
  // picomatch drops every leading `./`, also right after a `!` (`removePrefix`, `negate()`), so `!./**/legacy/**` is the negation `!**/legacy/**`.
  const stripped = listed.map((glob) => glob.replace(/^(!?)(?:\.\/)+/, "$1"));
  const globs = stripped.filter((glob) => /^(\/|\*\*|<rootDir>)/.test(glob.replace(/^!/, "")));
  // A dropped negation is exact only for a plain relative path (it starts with a literal character, so it never matches an absolute path and Jest ignores it).
  // Anything else (an extglob such as `!(**/legacy/**)`, a brace group, a double negation) may exclude files the worker would keep.
  const odd = stripped.find((glob) => glob.startsWith("!") && !globs.includes(glob) && !/^[^/*?[\]{}()!+@\\<^|]/.test(glob.slice(1)));
  if (odd !== undefined) return { rules: { unreadable: `${source} lists the testMatch negation '${odd}', which the worker does not model` }, source, config: jestConfig };
  if (globs.length < stripped.length) warnOnce(context, `jest-relative:${source}`, `Test collection: ${source} lists a Jest testMatch glob that is relative (Jest matches absolute paths, so it matches no file); it is ignored.`);
  return { rules: rulesFromGlobs(globs, [], dir), source, config: jestConfig };
}

function vitestRules(context: AnalysisContext, dir: string): RunnerRules {
  const sourceConfig = sourceConfigAt(context, dir, "vitest.config") ?? sourceConfigAt(context, dir, "vite.config");
  if (sourceConfig === undefined) return { rules: rulesFromGlobs(VITEST_DEFAULT, VITEST_EXCLUDE, dir), source: dir };
  const source = sourceConfig.relativePath;
  const object = exportedConfigObject(sourceConfig.content, source);
  if (object === "unreadable") return { rules: { unreadable: `${source} does not export a plain object` }, source };
  const top = objectLiteralConfig(object);
  if (top.spreads) return { rules: { unreadable: `${source} ${top.spreadNote}` }, source };
  if (top.written("test")) return { rules: { unreadable: `${source} changes its 'test' after the literal` }, source };
  let testObject: ConfigObject = top;
  const testProperty = object.properties.find((property) => property.name !== undefined && propertyName(property.name) === "test");
  if (testProperty === undefined && top.has("test")) return { rules: { unreadable: `${source} gets its 'test' from a spread` }, source };
  if (testProperty !== undefined) {
    if (!ts.isPropertyAssignment(testProperty) || !ts.isObjectLiteralExpression(unwrapParenthesizedExpression(testProperty.initializer) ?? testProperty.initializer)) {
      return { rules: { unreadable: `${source} sets a 'test' that is not an object literal` }, source };
    }
    testObject = objectLiteralConfig((unwrapParenthesizedExpression(testProperty.initializer) ?? testProperty.initializer) as ts.ObjectLiteralExpression);
  }
  if (testObject.spreads) return { rules: { unreadable: `${source} spreads another object` }, source };
  for (const key of VITEST_UNMODELED) {
    if (testObject.has(key) || top.has(key)) return { rules: { unreadable: `${source} sets '${key}'` }, source };
  }
  const include = testObject.option("include");
  const exclude = testObject.option("exclude");
  if (include.kind === "unreadable" || exclude.kind === "unreadable") return { rules: { unreadable: `${source} sets include/exclude that are not lists of strings` }, source };
  const includeGlobs = include.kind === "absent" ? VITEST_DEFAULT : stringList(include);
  const excludeGlobs = exclude.kind === "absent" ? VITEST_EXCLUDE : stringList(exclude);
  if (includeGlobs === undefined || excludeGlobs === undefined) return { rules: { unreadable: `${source} sets include/exclude that are not lists of strings` }, source };
  return { rules: rulesFromGlobs(includeGlobs, excludeGlobs, dir), source, config: testObject };
}

interface MochaSettings {
  readonly specs: string[];
  recursive: boolean;
  readonly extensions: string[];
  unreadable?: string;
}

const MOCHA_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-r", "--require", "-R", "--reporter", "--extension", "--spec", "-g", "--grep", "-f", "--fgrep", "-t", "--timeout", "-s", "--slow",
  "-u", "--ui", "--config", "--file", "--ignore", "--exclude", "-O", "--reporter-option", "--reporter-options", "--node-option",
  "-j", "--jobs", "--retries", "--package", "--watch-files", "--watch-ignore", "--parallel-jobs",
]);

function mochaScriptSettings(scripts: Readonly<Record<string, unknown>>, settings: MochaSettings): void {
  for (const value of Object.values(scripts)) {
    if (typeof value !== "string") continue;
    const tokens = scriptTokens(value);
    for (let index = 0; index < tokens.length; index += 1) {
      const bare = (tokens[index] as string).replace(/^[./\\]*(?:node_modules\/\.bin\/)?/, "");
      if (bare !== "mocha" && bare !== "_mocha") continue;
      for (index += 1; index < tokens.length; index += 1) {
        const token = tokens[index] as string;
        if (token === "&&" || token === "||" || token === ";" || token === "|") break;
        if (token === "--recursive") settings.recursive = true;
        else if (token === "--spec" || token === "--extension") {
          const next = (tokens[index + 1] ?? "").replace(/^["']|["']$/g, "");
          (token === "--spec" ? settings.specs : settings.extensions).push(token === "--extension" ? next.replace(/^\./, "") : next);
          index += 1;
        } else if (token === "--config" || token === "--package") settings.unreadable ??= `a mocha script uses ${token}`;
        else if (MOCHA_VALUE_FLAGS.has(token)) index += 1;
        else if (!token.startsWith("-")) {
          const spec = token.replace(/^["']|["']$/g, "");
          if (/[$`]/.test(spec)) settings.unreadable ??= "a mocha script computes its spec";
          else settings.specs.push(spec);
        }
      }
    }
  }
}

function mochaRules(context: AnalysisContext, dir: string): { readonly rules: RulesOrUnreadable; readonly source: string; readonly check: (relative: string) => boolean } {
  const settings: MochaSettings = { specs: [], recursive: false, extensions: [] };
  let source = joinDir(dir, "package.json");
  const fromConfig = (config: ConfigObject, label: string): void => {
    source = label;
    if (config.spreads) settings.unreadable ??= `${label} ${config.spreadNote}`;
    for (const key of ["spec", "extension", "ignore", "exclude", "recursive", "config", "require", "file", "watch-files"]) {
      if (!config.has(key)) continue;
      const option = config.option(key);
      if (key === "spec" || key === "extension") {
        const list = stringList(option);
        if (list === undefined) settings.unreadable ??= `${label} sets '${key}' to a value that is not a string list`;
        else if (key === "spec") settings.specs.push(...list);
        else settings.extensions.push(...list.map((item) => item.replace(/^\./, "")));
      } else if (key === "recursive") {
        if (option.kind === "value" && typeof option.value === "boolean") settings.recursive = option.value;
        else settings.unreadable ??= `${label} sets 'recursive' to a non-literal`;
      } else if (key === "ignore" || key === "exclude") {
        settings.unreadable ??= `${label} sets '${key}'`;
      }
    }
  };
  const jsonRc = jsonConfigAt(context, joinDir(dir, ".mocharc.json"));
  const sourceRc = sourceConfigAt(context, dir, ".mocharc");
  const manifest = manifestAt(context, dir);
  if (sourceRc !== undefined) {
    const object = exportedConfigObject(sourceRc.content, sourceRc.relativePath);
    if (object === "unreadable") settings.unreadable = `${sourceRc.relativePath} does not export a plain object`;
    else fromConfig(objectLiteralConfig(object), sourceRc.relativePath);
  } else if (unparsedMochaConfigAt(context, dir) !== undefined) {
    // Mocha reads `.mocharc.yaml`, `.mocharc.yml` and `.mocharc.jsonc` before `.mocharc.json`; the worker parses none of them, so its `spec` is unknown.
    settings.unreadable = `${unparsedMochaConfigAt(context, dir)} is not read`;
  } else if (jsonRc !== undefined) {
    fromConfig(jsonObject(jsonRc), joinDir(dir, ".mocharc.json"));
  } else if (manifest !== undefined && isRecord(manifest.record["mocha"])) {
    fromConfig(jsonObject(manifest.record["mocha"]), joinDir(dir, "package.json"));
  }
  const scripts = manifest?.record["scripts"];
  if (isRecord(scripts)) mochaScriptSettings(scripts, settings);
  if (settings.unreadable !== undefined) return { rules: { unreadable: settings.unreadable }, source, check: () => false };
  const specs = settings.specs.length === 0 ? ["./test"] : settings.specs;
  const extensions = [...new Set([...MOCHA_EXTENSIONS, ...settings.extensions])];
  const matchers: Array<(relative: string) => boolean> = [];
  for (const rawSpec of specs) {
    const spec = rawSpec.replace(/^\.\//, "").replace(/\/+$/, "");
    if (/[*?[{(]/.test(spec)) {
      const expression = globToRegExp(spec);
      if (expression === undefined) return { rules: { unreadable: `${source} has a spec this worker does not model` }, source, check: () => false };
      matchers.push((relative) => expression.test(relative));
    } else {
      matchers.push((relative) => {
        if (relative === spec) return true;
        if (!relative.startsWith(`${spec}/`)) return false;
        const rest = relative.slice(spec.length + 1);
        const extension = rest.slice(rest.lastIndexOf(".") + 1);
        return extensions.includes(extension) && (settings.recursive || !rest.includes("/"));
      });
    }
  }
  return { rules: { include: [], exclude: [] }, source, check: (relative) => matchers.some((match) => match(relative)) };
}

/* ------------------------- decision ------------------------- */

function matchesRules(rules: Rules, relative: string): boolean {
  return rules.include.some((expression) => expression.test(relative)) && !rules.exclude.some((expression) => expression.test(relative));
}

/** The nearest directory (from the file up) holding a config file of `runner`, else the nearest manifest directory, else the root. */
export function configDirOf(context: AnalysisContext, runner: Runner, fileDir: string): string {
  let nearestManifest: string | undefined;
  for (const dir of ancestorDirs(fileDir)) {
    if (nearestManifest === undefined && manifestAt(context, dir) !== undefined) nearestManifest = dir;
    const has =
      runner === "jest"
        ? sourceConfigAt(context, dir, "jest.config") !== undefined || jsonConfigAt(context, joinDir(dir, "jest.config.json")) !== undefined || isRecord(manifestAt(context, dir)?.record["jest"])
        : runner === "vitest"
          ? sourceConfigAt(context, dir, "vitest.config") !== undefined || (sourceConfigAt(context, dir, "vite.config") !== undefined && /\btest\s*:/.test(sourceConfigAt(context, dir, "vite.config")?.content ?? ""))
          : runner === "mocha"
            ? sourceConfigAt(context, dir, ".mocharc") !== undefined || jsonConfigAt(context, joinDir(dir, ".mocharc.json")) !== undefined || unparsedMochaConfigAt(context, dir) !== undefined || isRecord(manifestAt(context, dir)?.record["mocha"])
            : false;
    if (has) return dir;
  }
  return nearestManifest ?? "";
}

function relativeTo(dir: string, relativePath: string): string | undefined {
  if (dir === "") return relativePath;
  return relativePath.startsWith(`${dir}/`) ? relativePath.slice(dir.length + 1) : undefined;
}

function warnOnce(context: AnalysisContext, key: string, message: string): void {
  const state = stateOf(context);
  if (state.warned.has(key)) return;
  state.warned.add(key);
  context.assembler.addWarning(message);
}

/** The rules of a Jest or Vitest configuration directory, read once per analysis. */
export function runnerRulesOf(context: AnalysisContext, runner: "jest" | "vitest", dir: string): RunnerRules {
  const memo = lazySlot(context, "runnerRules", () => new Map<string, RunnerRules>());
  const key = `${runner}:${dir}`;
  const known = memo.get(key);
  if (known !== undefined) return known;
  const found = runner === "jest" ? jestRules(context, dir) : vitestRules(context, dir);
  memo.set(key, found);
  return found;
}

export function collectedBy(context: AnalysisContext, runner: Runner, relativePath: string): boolean {
  return collectionVerdict(context, runner, relativePath) === "collected";
}

/** `unmodeled`: the runner's configuration (or an option of it) is not read by the worker, so the file is not declared a test, though the runner may collect it. */
function collectionVerdict(context: AnalysisContext, runner: Runner, relativePath: string): "collected" | "skipped" | "unmodeled" {
  const fileDir = dirOf(relativePath);
  const dir = configDirOf(context, runner, fileDir);
  const relative = relativeTo(dir, relativePath);
  if (relative === undefined) return "skipped";
  if (runner === "node") {
    const expression = compileAll(NODE_DEFAULT);
    return expression !== undefined && expression.some((item) => item.test(relative)) && !relative.split("/").includes("node_modules") ? "collected" : "skipped";
  }
  if (runner === "mocha") {
    const found = mochaRules(context, dir);
    if ("unreadable" in found.rules) {
      warnOnce(context, `mocha:${found.source}`, `Test collection not modeled: ${found.rules.unreadable}; the test files it governs are not declared as tests.`);
      return "unmodeled";
    }
    return found.check(relative) ? "collected" : "skipped";
  }
  const found = runnerRulesOf(context, runner, dir);
  if ("unreadable" in found.rules) {
    warnOnce(context, `${runner}:${found.source}`, `Test collection not modeled: ${found.rules.unreadable}; the test files it governs are not declared as tests.`);
    return "unmodeled";
  }
  if (!matchesRules(found.rules, relative)) return "skipped";
  if (runner === "jest" && found.config !== undefined) {
    // Jest crawls only the files whose extension `moduleFileExtensions` lists; the worker does not model that list: a file whose extension it omits is not declared
    const listed = found.config.option("moduleFileExtensions");
    const extension = SCRIPT_EXTENSIONS.find((candidate) => relative.endsWith(candidate))?.slice(1);
    const names = listed.kind === "absent" ? undefined : stringList(listed);
    if (listed.kind !== "absent" && (names === undefined || extension === undefined || !names.includes(extension))) {
      warnOnce(context, `jest-extensions:${found.source}`, `Test collection not modeled: ${found.source} sets 'moduleFileExtensions' without the extension of a candidate test file; that file is not declared as a test.`);
      return names === undefined ? "unmodeled" : "skipped";
    }
  }
  return "collected";
}

/** Whether a runner the file can belong to collects it, and which runners those are. */
export function collectionOf(context: AnalysisContext, entry: SourceEntry, sourceFile: ts.SourceFile): FileCollection {
  const state = stateOf(context);
  const cached = state.files.get(entry.relativePath);
  if (cached !== undefined) return cached;
  const relativePath = toPosix(entry.relativePath);
  let runners = fileEvidence(sourceFile);
  if (runners.size === 0) runners = projectEvidence(context, dirOf(relativePath));
  // Without any evidence the file is a candidate of the two runners whose test API is global.
  if (runners.size === 0) runners = new Set<Runner>(["jest", "vitest"]);
  const extension = SCRIPT_EXTENSIONS.find((candidate) => relativePath.endsWith(candidate));
  const inScope = extension !== undefined && !relativePath.endsWith(".d.ts") && !relativePath.split("/").includes("node_modules");
  const verdicts = inScope ? [...runners].map((runner) => collectionVerdict(context, runner, relativePath)) : [];
  const collected = verdicts.includes("collected");
  const result: FileCollection = { collected, unmodeled: !collected && verdicts.includes("unmodeled"), runners };
  state.files.set(entry.relativePath, result);
  return result;
}

/**
 * A read-only reader of the JSON files the runner decision needs (`package.json`,
 * `.mocharc.json`, `jest.config.json`): the in-memory `packageFiles` manifests when
 * the request carries them, otherwise the symlink- and size-guarded disk reader
 * the tsconfig loader uses. Returns undefined for a file that is not there.
 */
export function createProjectJsonReader(
  packageFiles: readonly TsAdapterSourceFile[] | undefined,
  rootDirOnDisk: string,
): (relativePath: string) => string | undefined {
  const cache = new Map<string, string | undefined>();
  const memory = packageFiles === undefined ? undefined : new Map(packageFiles.map((file) => [toPosix(file.relativePath), file.content]));
  // When in-memory `packageFiles` are supplied (historical commit analysis or hermetic tests),
  // never fall through to live disk for runner JSON/YAML configs (`jest.config.json`, `.mocharc.*`).
  const disk = memory === undefined ? createDiskConfigReader(rootDirOnDisk, () => undefined) : undefined;
  return (relativePath) => {
    const normalized = toPosix(relativePath);
    if (cache.has(normalized)) return cache.get(normalized);
    const text = memory !== undefined ? memory.get(normalized) : disk?.(normalized);
    cache.set(normalized, text);
    return text;
  };
}
