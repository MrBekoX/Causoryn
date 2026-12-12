/**
 * Which of the analysed C# sources an SDK-style project compiles: the `Compile` items.
 *
 * Source (read on disk, .NET SDK 10.0.115): `Sdks/Microsoft.NET.Sdk/targets/Microsoft.NET.Sdk.DefaultItems.props`
 * adds `<Compile Include="**\/*.cs" Exclude="$(DefaultItemExcludes);$(DefaultExcludesInProjectFolder)"
 * Condition="'$(EnableDefaultCompileItems)' == 'true'" />` (inside `EnableDefaultItems`), and
 * `Microsoft.NET.Sdk.DefaultItems.targets` / `Microsoft.NET.DefaultOutputPaths.targets` append to
 * `DefaultItemExcludes`: `bin/**;obj/**` (BaseOutputPath, BaseIntermediateOutputPath), `**\/*.user`,
 * `**\/*.*proj`, `**\/*.sln`, `**\/*.slnx`, `**\/*.vssscc`, `**\/.DS_Store`; `DefaultExcludesInProjectFolder`
 * adds `**\/.*\/**`. Items are evaluated in import order: `Directory.Build.props`, the SDK props (the default
 * glob), then the project body, so a `Compile Remove` of `Directory.Build.props` runs before the glob exists.
 *
 * `Directory.Build.targets` (the nearest one) is imported after the project body, so its operations run last; a plain
 * `<Import>` of a readable literal path is read for its `Compile` items at the import's position.
 *
 * A `Compile Include` the worker cannot evaluate only adds files, so it is a warning and no cap. A `Compile Remove`
 * with a literal spec and an unevaluated condition marks only the files its spec matches. A `Compile` item the worker
 * cannot evaluate in any other way (a condition other than a comparison of a modeled property, an
 * MSBuild expression, a `Choose` block, a glob whose case differs from the file) makes the project's compile set
 * uncertain: a warning, and the worker keeps the project's tests but only as `heuristic`.
 */
import { COMPILE_UNCERTAIN_KEY, snippet, type CompileOperation, type UncertainRemove } from "./msbuild-eval.js";

/** `MaxFileCount` of the worker: a request carries at most this many sources, so no project excludes more. */
export const MAX_EXCLUDED_SOURCES_PER_PROJECT = 5000;

/** The SDK's appended `DefaultItemExcludes` and `DefaultExcludesInProjectFolder` (see the header). */
const SDK_DEFAULT_EXCLUDES: readonly string[] = [
  "bin/**",
  "obj/**",
  "**/*.user",
  "**/*.*proj",
  "**/*.sln",
  "**/*.slnx",
  "**/*.vssscc",
  "**/.DS_Store",
  "**/.*/**",
];

export interface CompileResolution {
  /** Workspace-relative paths of the analysed sources of the project that it does not compile. */
  readonly excluded: readonly string[];
  /** A `Compile` item or a property it depends on could not be evaluated: every file of the project is uncertain. */
  readonly uncertain: boolean;
  /** Files a `Compile Remove` with a literal spec but an unevaluated condition may remove (sources the project otherwise compiles). */
  readonly uncertainFiles: readonly string[];
}

/** Maximum character length of a single MSBuild glob spec evaluated statically (ReDoS/CPU guard). */
export const MAX_GLOB_SPEC_CHARS = 4096;

function normalizeSpec(spec: string): string {
  let text = spec.replace(/\\/g, "/");
  while (text.startsWith("./")) text = text.slice(2);
  return text;
}

/** Collapses adjacent `*` wildcards within a single segment so `*` runs never multiply work. */
function collapseStars(segment: string): string {
  let out = "";
  let prevStar = false;
  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment[index]!;
    if (ch === "*") {
      if (!prevStar) out += ch;
      prevStar = true;
    } else {
      out += ch;
      prevStar = false;
    }
  }
  return out;
}

/** Splits and simplifies a normalized MSBuild glob into segments, collapsing adjacent `**` segments. */
function compileGlobSegments(spec: string, ignoreCase: boolean): readonly string[] {
  const normalized = normalizeSpec(spec);
  const raw = (ignoreCase ? normalized.toLowerCase() : normalized).split("/");
  const segments: string[] = [];
  for (const segment of raw) {
    if (segment === "**") {
      if (segments[segments.length - 1] !== "**") segments.push("**");
    } else {
      segments.push(collapseStars(segment));
    }
  }
  return segments;
}

/**
 * Polynomial two-pointer wildcard match for one path segment (`*` = 0+ chars, `?` = 1 char).
 * No backtracking RegExp engine: immune to ReDoS on repeated `*` patterns like `"a*".repeat(30) + "b.cs"`.
 */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let matchAfterStar = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p;
      matchAfterStar = t;
      p += 1;
    } else if (star !== -1) {
      p = star + 1;
      matchAfterStar += 1;
      t = matchAfterStar;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/**
 * Polynomial DP matcher for `/`-separated MSBuild glob segments (`*`, `?`, `**`).
 * Semantics match MSBuild globs: a trailing `**` matches 1+ remaining segments (requiring the preceding `/`),
 * while a non-trailing `**` matches 0+ non-empty segments.
 */
function matchGlobSegments(patternSegments: readonly string[], pathSegments: readonly string[]): boolean {
  const pathLen = pathSegments.length;
  let reachable = new Uint8Array(pathLen + 1);
  reachable[0] = 1;
  for (let p = 0; p < patternSegments.length; p += 1) {
    const segment = patternSegments[p]!;
    const isLast = p === patternSegments.length - 1;
    if (segment === "**") {
      if (isLast) {
        for (let t = 0; t < pathLen; t += 1) {
          if (reachable[t] === 1) return true;
        }
        return false;
      }
      for (let t = 0; t < pathLen; t += 1) {
        if (reachable[t] === 1 && pathSegments[t]!.length > 0) {
          reachable[t + 1] = 1;
        }
      }
      continue;
    }
    const next = new Uint8Array(pathLen + 1);
    let any = false;
    for (let t = 0; t < pathLen; t += 1) {
      if (reachable[t] === 1 && matchSegment(segment, pathSegments[t]!)) {
        next[t + 1] = 1;
        any = true;
      }
    }
    if (!any) return false;
    reachable = next;
  }
  return reachable[pathLen] === 1;
}

interface Matcher {
  readonly matches: (path: string) => boolean;
  /** Matches only when the case is ignored. */
  readonly matchesIgnoringCase: (path: string) => boolean;
}

function matcherFor(specs: readonly string[]): Matcher {
  const exact = specs.map((spec) => compileGlobSegments(spec, false));
  const loose = specs.map((spec) => compileGlobSegments(spec, true));
  return {
    matches: (path) => {
      const pathSegments = path.split("/");
      return exact.some((pattern) => matchGlobSegments(pattern, pathSegments));
    },
    matchesIgnoringCase: (path) => {
      const pathSegments = path.toLowerCase().split("/");
      return loose.some((pattern) => matchGlobSegments(pattern, pathSegments));
    },
  };
}

function isOutside(spec: string): boolean {
  const text = normalizeSpec(spec);
  return text.startsWith("../") || text.startsWith("/") || /^[a-zA-Z]:/.test(text);
}

function isFalse(properties: ReadonlyMap<string, string>, name: string): boolean {
  return (properties.get(name) ?? "").trim().toLowerCase() === "false";
}

/**
 * The compile set of one project, from its owned sources (workspace-relative) and the `Compile` operations of
 * `Directory.Build.props` (first) and the project body (last).
 */
export function resolveCompileItems(
  projectDir: string,
  ownedSources: readonly string[],
  properties: ReadonlyMap<string, string>,
  propsOperations: readonly CompileOperation[],
  projectOperations: readonly CompileOperation[],
  targetsOperations: readonly CompileOperation[],
  uncertainRemoves: readonly UncertainRemove[],
  issues: readonly string[],
  label: string,
  warnings: string[],
): CompileResolution {
  const prefix = projectDir === "." || projectDir === "" ? "" : `${projectDir}/`;
  const relativeOf = new Map<string, string>();
  for (const path of ownedSources) {
    if (path.startsWith(prefix)) relativeOf.set(path.slice(prefix.length), path);
  }
  const problems: string[] = [...issues];
  const marker = properties.get(COMPILE_UNCERTAIN_KEY);
  if (marker !== undefined) problems.push(marker);

  const included = new Set<string>();
  const apply = (operations: readonly CompileOperation[]): void => {
    for (const operation of operations) {
      const specs = operation.specs.filter((spec) => !isOutside(spec));
      if (specs.length === 0) continue;
      if (
        specs.some((spec) => spec.length > MAX_GLOB_SPEC_CHARS) ||
        operation.excludes.some((spec) => spec.length > MAX_GLOB_SPEC_CHARS)
      ) {
        problems.push(
          `a Compile ${operation.kind} pattern exceeds the ${String(MAX_GLOB_SPEC_CHARS)}-character glob limit and was not evaluated`,
        );
        continue;
      }
      const include = matcherFor(specs);
      const exclude = matcherFor(operation.excludes);
      for (const relative of relativeOf.keys()) {
        const hit = include.matches(relative) && !exclude.matches(relative);
        if (operation.kind === "include" && hit) included.add(relative);
        else if (operation.kind === "remove" && hit) included.delete(relative);
        else if (include.matchesIgnoringCase(relative) && !include.matches(relative)) {
          problems.push(`a Compile ${operation.kind} pattern matches '${snippet(relative)}' only when the case is ignored`);
        }
      }
    }
  };

  apply(propsOperations);
  const defaultsOn = !isFalse(properties, "enabledefaultitems") && !isFalse(properties, "enabledefaultcompileitems");
  if (defaultsOn) {
    const custom = (properties.get("defaultitemexcludes") ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !isOutside(part));
    if (custom.some((part) => part.length > MAX_GLOB_SPEC_CHARS)) {
      problems.push(`a DefaultItemExcludes pattern exceeds the ${String(MAX_GLOB_SPEC_CHARS)}-character glob limit and was not evaluated`);
    }
    const excluded = matcherFor([
      ...SDK_DEFAULT_EXCLUDES,
      ...custom.filter((part) => part.length <= MAX_GLOB_SPEC_CHARS),
    ]);
    for (const relative of relativeOf.keys()) {
      if (relative.endsWith(".cs") && !excluded.matches(relative)) included.add(relative);
    }
  }
  apply(projectOperations);
  // `Directory.Build.targets` is imported after the project body (Microsoft.Common.targets), so its operations come last.
  apply(targetsOperations);

  const uncertainFiles = new Set<string>();
  for (const remove of uncertainRemoves) {
    const specs = remove.specs.filter((spec) => !isOutside(spec));
    if (specs.length === 0) continue;
    if (specs.some((spec) => spec.length > MAX_GLOB_SPEC_CHARS)) {
      problems.push(`a conditional Compile Remove pattern exceeds the ${String(MAX_GLOB_SPEC_CHARS)}-character glob limit`);
      continue;
    }
    const matcher = matcherFor(specs);
    const hits = [...included].filter((relative) => matcher.matchesIgnoringCase(relative));
    if (hits.length === 0) continue;
    for (const hit of hits) uncertainFiles.add(relativeOf.get(hit) ?? hit);
    warnings.push(
      `${label}: ${remove.reason}; the ${String(hits.length)} file(s) its spec matches (${snippet(hits.slice(0, 3).join(", "))}${hits.length > 3 ? ", ..." : ""}) keep heuristic tests and get no route endpoint`,
    );
  }

  const excluded = [...relativeOf.entries()]
    .filter(([relative]) => !included.has(relative))
    .map(([, path]) => path)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const problem of [...new Set(problems)]) {
    warnings.push(`${label}: ${problem}; the project's tests are kept as heuristic facts`);
  }
  return {
    excluded: excluded.slice(0, MAX_EXCLUDED_SOURCES_PER_PROJECT),
    uncertain: problems.length > 0,
    uncertainFiles: [...uncertainFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_EXCLUDED_SOURCES_PER_PROJECT),
  };
}
