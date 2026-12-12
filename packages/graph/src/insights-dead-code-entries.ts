import { cmp, MAX_LISTED_ITEMS, posixBase, posixDir, posixJoin } from "./insights-graph-shared.js";
import { classifyNextjsConventionalFile } from "./insights-dead-code-nextjs.js";
import type { ParsedManifest } from "./insights-manifest-parse.js";

/**
 * Entry-point knowledge for the dead-code insight: which graph files are package entries
 * (public API, executables, script targets) according to the supplied manifests, plus the
 * name/file conventions the adapters and frameworks treat as implicit entries.
 *
 * Work is bounded for hostile manifests: wildcard targets are resolved with a binary search over
 * the sorted file paths (cost proportional to the matches, not to every file), each wildcard
 * is evaluated once, and a global budget stops runaway patterns (`budgetExceeded` is reported).
 */

export interface UnmatchedEntry {
  readonly manifestPath: string;
  readonly entry: string;
}

export interface ResolvedEntries {
  /** Library-facing package entries (main/module/types/exports). */
  readonly public: ReadonlySet<string>;
  readonly bin: ReadonlySet<string>;
  readonly scripts: ReadonlySet<string>;
  /** The first MAX_LISTED_ITEMS unmatched entries in (manifestPath, entry) order. */
  readonly unmatched: readonly UnmatchedEntry[];
  /** Distinct unmatched entries before the list was capped. */
  readonly unmatchedTotal: number;
  /** Directories of manifests that declared at least one unmatched entry (complete, not capped). */
  readonly unmatchedManifestDirs: ReadonlySet<string>;
  /** True when wildcard resolution hit its work or match budget: the entry list may be incomplete. */
  readonly budgetExceeded: boolean;
  /** Directories of package.json manifests: TS/JS files below them have known entry points. */
  readonly npmDirs: readonly string[];
  readonly executableProjectDirs: readonly string[];
  readonly csprojDirs: readonly string[];
}

const MAX_TOKENS_PER_MANIFEST = 5000;
const MAX_WILDCARD_MATCHES_PER_ENTRY = 2000;
/** Paths visited by wildcard matching over one resolveEntries call (all manifests together). */
const MAX_WILDCARD_WORK = 200_000;
const OUTPUT_DIRS = ["dist", "lib", "build", "out"];
const OPTION_ENTRY_MANIFEST = "<option entryPoints>";

function extensionVariants(path: string): string[] {
  const declaration = /\.d\.(ts|mts|cts)$/.exec(path);
  if (declaration !== null) return [path.replace(/\.d\.(ts|mts|cts)$/, `.${declaration[1] ?? "ts"}`), path.replace(/\.d\.(ts|mts|cts)$/, ".tsx")];
  const compiled = /\.(js|mjs|cjs|jsx)$/.exec(path);
  if (compiled === null) return [];
  const stem = path.slice(0, path.length - compiled[0].length);
  switch (compiled[1]) {
    case "jsx":
      return [`${stem}.tsx`];
    case "mjs":
      return [`${stem}.mts`, `${stem}.ts`];
    case "cjs":
      return [`${stem}.cts`, `${stem}.ts`];
    default:
      return [`${stem}.ts`, `${stem}.tsx`];
  }
}

/** Candidate source paths for a declared entry: itself, then extension / output-dir mappings (heuristic). */
function variantsOf(path: string): string[] {
  const out = [path, ...extensionVariants(path)];
  const first = path.split("/")[0] ?? "";
  if (OUTPUT_DIRS.includes(first)) {
    const swapped = `src${path.slice(first.length)}`;
    out.push(swapped, ...extensionVariants(swapped));
  }
  return out;
}

/** Index of the first element >= `value` in a code-unit-sorted array. */
function lowerBound(sorted: readonly string[], value: string): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((sorted[mid] as string) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

class WildcardMatcher {
  private work = 0;
  private readonly memo = new Map<string, readonly string[]>();
  /** Per target bucket: the variants whose matches were already copied into it. */
  private readonly applied = new Map<Set<string>, Set<string>>();
  budgetExceeded = false;

  constructor(private readonly sortedPaths: readonly string[]) {}

  /**
   * Copies the matches of a wildcard `variant` into `bucket`, at most once per (bucket,
   * variant). Every copy is charged to the work budget, so repeated or aliased entries cannot
   * multiply the cost. Returns true when the variant matches at least one path.
   */
  addTo(bucket: Set<string>, variant: string): boolean {
    const matches = this.match(variant);
    let done = this.applied.get(bucket);
    if (done === undefined) {
      done = new Set<string>();
      this.applied.set(bucket, done);
    }
    if (!done.has(variant)) {
      done.add(variant);
      this.work += matches.length;
      if (this.work > MAX_WILDCARD_WORK) this.budgetExceeded = true;
      else for (const path of matches) bucket.add(path);
    }
    return matches.length > 0;
  }

  /** Paths matching `prefix*suffix` (a `*` inside the suffix is dropped, as before). */
  private match(variant: string): readonly string[] {
    const cached = this.memo.get(variant);
    if (cached !== undefined) return cached;
    const star = variant.indexOf("*");
    const prefix = variant.slice(0, star);
    const suffix = variant.slice(star + 1).replace(/\*/g, "");
    const matches: string[] = [];
    for (let index = lowerBound(this.sortedPaths, prefix); index < this.sortedPaths.length; index += 1) {
      const path = this.sortedPaths[index] as string;
      if (!path.startsWith(prefix)) break;
      this.work += 1;
      if (this.work > MAX_WILDCARD_WORK) {
        this.budgetExceeded = true;
        break;
      }
      if (path.length >= prefix.length + suffix.length && path.endsWith(suffix)) {
        matches.push(path);
        if (matches.length >= MAX_WILDCARD_MATCHES_PER_ENTRY) {
          this.budgetExceeded = true;
          break;
        }
      }
    }
    this.memo.set(variant, matches);
    return matches;
  }
}

/** Adds the files a declared entry resolves to into `bucket`; true when it resolves to any. */
function matchEntry(joined: string, bucket: Set<string>, filePaths: ReadonlySet<string>, wildcards: WildcardMatcher): boolean {
  const variants = variantsOf(joined);
  if (!joined.includes("*")) {
    for (const variant of variants) {
      if (filePaths.has(variant)) {
        bucket.add(variant);
        return true;
      }
    }
    return false;
  }
  let matched = false;
  for (const variant of variants) {
    if (variant.includes("*") && wildcards.addTo(bucket, variant)) matched = true;
  }
  return matched;
}

function pythonModuleCandidates(dir: string, module: string): string[] {
  const relative = module.replace(/\./g, "/");
  const roots = [dir, dir.length === 0 ? "src" : `${dir}/src`];
  return roots.flatMap((root) => {
    const prefix = root.length === 0 ? "" : `${root}/`;
    return [`${prefix}${relative}.py`, `${prefix}${relative}/__init__.py`, `${prefix}${relative}/__main__.py`];
  });
}

function compareUnmatched(a: UnmatchedEntry, b: UnmatchedEntry): number {
  return cmp(a.manifestPath, b.manifestPath) || cmp(a.entry, b.entry);
}

/** Counts every distinct unmatched entry but keeps only the smallest MAX_LISTED_ITEMS. */
class UnmatchedCollector {
  total = 0;
  readonly kept: UnmatchedEntry[] = [];
  readonly dirs = new Set<string>();

  add(entry: UnmatchedEntry, manifestDir: string | undefined): void {
    this.total += 1;
    if (manifestDir !== undefined) this.dirs.add(manifestDir);
    const last = this.kept[this.kept.length - 1];
    if (this.kept.length >= MAX_LISTED_ITEMS && last !== undefined && compareUnmatched(entry, last) >= 0) return;
    let low = 0;
    let high = this.kept.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareUnmatched(this.kept[mid] as UnmatchedEntry, entry) < 0) low = mid + 1;
      else high = mid;
    }
    this.kept.splice(low, 0, entry);
    if (this.kept.length > MAX_LISTED_ITEMS) this.kept.pop();
  }
}

export function resolveEntries(
  manifests: readonly ParsedManifest[],
  filePaths: ReadonlySet<string>,
  explicit: readonly string[],
): ResolvedEntries {
  const wildcards = new WildcardMatcher([...filePaths].sort());
  const publicEntries = new Set<string>();
  const bin = new Set<string>();
  const scripts = new Set<string>();
  const unmatched = new UnmatchedCollector();
  const npmDirs: string[] = [];
  const executableProjectDirs: string[] = [];
  const csprojDirs: string[] = [];

  const optionSeen = new Set<string>();
  for (const entry of explicit) {
    const normalized = posixJoin("", entry);
    if (normalized !== undefined && filePaths.has(normalized)) publicEntries.add(normalized);
    else if (!optionSeen.has(entry)) {
      optionSeen.add(entry);
      unmatched.add({ manifestPath: OPTION_ENTRY_MANIFEST, entry }, undefined);
    }
  }

  for (const manifest of manifests) {
    if (manifest.kind === "package.json") npmDirs.push(manifest.dir);
    if (manifest.kind === "csproj") {
      csprojDirs.push(manifest.dir);
      if (manifest.outputType === "exe") executableProjectDirs.push(manifest.dir);
    }
    // Manifest paths are unique, so deduping within one manifest dedupes globally.
    const seenInManifest = new Set<string>();
    const targets: Array<[readonly string[], Set<string>]> = [
      [manifest.entries.public, publicEntries],
      [manifest.entries.bin, bin],
    ];
    for (const [entries, bucket] of targets) {
      // Different spellings (`../*`, `./x/../*`) can join to the same path: resolve each once.
      const resolvedByJoined = new Map<string, boolean>();
      for (const entry of entries.slice(0, MAX_TOKENS_PER_MANIFEST)) {
        if (!entry.startsWith("./") && !entry.startsWith("../") && !/^[\w@*-]/.test(entry)) continue;
        const joined = posixJoin(manifest.dir, entry);
        let matched = false;
        if (joined !== undefined) {
          const known = resolvedByJoined.get(joined);
          matched = known ?? matchEntry(joined, bucket, filePaths, wildcards);
          if (known === undefined) resolvedByJoined.set(joined, matched);
        }
        if (!matched) {
          // Only path-like entries are worth reporting (exports conditions can be plain words).
          if (/[/.]/.test(entry)) {
            const shown = entry.replace(/^\.\//, "");
            if (!seenInManifest.has(shown)) {
              seenInManifest.add(shown);
              unmatched.add({ manifestPath: manifest.relativePath, entry: shown }, manifest.dir);
            }
          }
        }
      }
    }
    for (const token of manifest.entries.scriptTokens.slice(0, MAX_TOKENS_PER_MANIFEST)) {
      const joined = posixJoin(manifest.dir, token);
      if (joined !== undefined && joined.length > 0 && filePaths.has(joined)) scripts.add(joined);
    }
    for (const module of manifest.entries.pythonModules) {
      for (const candidate of pythonModuleCandidates(manifest.dir, module)) {
        if (filePaths.has(candidate)) bin.add(candidate);
      }
    }
  }
  return {
    public: publicEntries,
    bin,
    scripts,
    unmatched: unmatched.kept,
    unmatchedTotal: unmatched.total,
    unmatchedManifestDirs: unmatched.dirs,
    budgetExceeded: wildcards.budgetExceeded,
    npmDirs,
    executableProjectDirs,
    csprojDirs,
  };
}

/**
 * Lookup of the longest manifest directory that contains a path (the most specific governing
 * project). Walks the path's ancestors once per directory (memoized), never scans all dirs.
 */
export function createDirLookup(dirs: readonly string[]): (path: string) => string | undefined {
  const known = new Set(dirs);
  const memo = new Map<string, string | undefined>();
  // Iterative on purpose: a hostile path with tens of thousands of segments must not overflow the stack.
  const resolve = (start: string): string | undefined => {
    const pending: string[] = [];
    let found: string | undefined;
    let dir = start;
    for (;;) {
      if (memo.has(dir)) {
        found = memo.get(dir);
        break;
      }
      pending.push(dir);
      if (known.has(dir)) {
        found = dir;
        break;
      }
      if (dir.length === 0) break;
      dir = posixDir(dir);
    }
    for (const visited of pending) memo.set(visited, found);
    return found;
  };
  return (path) => resolve(posixDir(path));
}

const ENTRY_NAMES: ReadonlySet<string> = new Set(["main", "Main", "__main__", "init", "Init", "Program", "Startup"]);

/** Names the runtime/framework calls by convention: entry functions and Python protocol methods. */
export function isEntryName(simple: string): boolean {
  return ENTRY_NAMES.has(simple) || /^__\w+__$/.test(simple);
}

const CONVENTIONAL_FILES: ReadonlySet<string> = new Set([
  "main.go",
  "main.rs",
  "lib.rs",
  "mod.rs",
  "build.rs",
  "Program.cs",
  "Startup.cs",
  "__main__.py",
  "__init__.py",
  "conftest.py",
  "setup.py",
  "manage.py",
  "wsgi.py",
  "asgi.py",
]);

const CONVENTIONAL_FILE_PATTERNS: readonly RegExp[] = [
  /\.config\.[cm]?[jt]s$/i,
  /(^|\/)\.[^/]*rc\.[cm]?[jt]s$/i,
  /\.d\.[cm]?ts$/i,
  /\.(setup|globalsetup)\.[cm]?[jt]s$/i,
  /(^|\/)(page|layout|route|loading|error|global-error|not-found|template|middleware|instrumentation)\.(?:[cm]?[jt]s|[jt]sx)$/i,
  /(^|\/)(gulpfile|Gruntfile|Dangerfile)\.[cm]?[jt]s$/i,
  /\.generated\.[a-z]+$/i,
  /\.Designer\.cs$/i,
];

/** Files executed or loaded by convention without any import edge pointing at them (tests are a separate check). */
export function isConventionalFile(relativePath: string): boolean {
  if (CONVENTIONAL_FILES.has(posixBase(relativePath))) return true;
  if (classifyNextjsConventionalFile(relativePath) !== undefined) return true;
  return CONVENTIONAL_FILE_PATTERNS.some((pattern) => pattern.test(relativePath));
}
