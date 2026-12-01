import ts from "typescript";

import { DomainError } from "@causoryn/domain";

import type { TypeScriptAdapterInput } from "./types.js";
import type { SourceEntry } from "./analyzer-graph.js";
import {
  canonicalPath,
  joinRootAndRelative,
  normalizePosixPath,
} from "./analyzer-primitives.js";
import {
  createConfinedDiskAccess,
  withTrailingSlash,
  type ConfinedCompilerHostOptions,
} from "./confined-host-policy.js";
import { loadPackageModuleScopes, type PackageModuleScope } from "./tsconfig-loader.js";

export type { ConfinedCompilerHostOptions } from "./confined-host-policy.js";

/**
 * Maps each workspace `package.json` (canonical absolute path) to a minimal
 * JSON projection carrying only its `"type"` field. TypeScript reads the
 * nearest package.json through the compiler host to decide whether a
 * `.ts`/`.js` file is ESM or CommonJS (`impliedNodeFormat`); without this the
 * confined host hides every workspace manifest and all such files are treated
 * as CommonJS (false TS1470 for `import.meta` in `"type": "module"` packages).
 * Other manifest fields are deliberately not exposed, so module resolution
 * behaves exactly as before.
 */
function buildPackageJsonProjections(
  rootPosix: string,
  scopes: readonly PackageModuleScope[],
): ReadonlyMap<string, string> {
  const projections = new Map<string, string>();
  for (const scope of scopes) {
    const absolutePath = normalizePosixPath(
      joinRootAndRelative(rootPosix, scope.manifestRelativePath),
    );
    projections.set(
      canonicalPath(absolutePath),
      JSON.stringify(scope.moduleType === undefined ? {} : { type: scope.moduleType }),
    );
  }
  return projections;
}

/**
 * Loads the nearest-`package.json` `"type"` scopes for every analyzed file
 * (in-memory `packageFiles`, otherwise the guarded read-only disk reader) and
 * the compiler-host projections TypeScript uses for ESM/CommonJS detection.
 */
export function loadModuleFormatScopes(
  input: TypeScriptAdapterInput,
  rootPosix: string,
  sortedEntries: readonly SourceEntry[],
): {
  readonly scopes: readonly PackageModuleScope[];
  readonly warnings: readonly string[];
  readonly projections: ReadonlyMap<string, string>;
} {
  const loaded = loadPackageModuleScopes(
    input.packageFiles,
    input.packageFiles === undefined ? input.rootDir : undefined,
    sortedEntries.map((entry) => entry.relativePath),
  );
  return {
    scopes: loaded.scopes,
    warnings: loaded.warnings,
    projections: buildPackageJsonProjections(rootPosix, loaded.scopes),
  };
}

/**
 * SEC-04: confines the CompilerHost + ModuleResolutionHost disk fallback.
 * Workspace files outside `entries` (.env.js, ../secret.js, links, bundles,
 * ...) are never read from disk. Disk access is limited to:
 * (a) the bundled TypeScript `lib*.d.ts` directory (`resolvedLibDir`), and
 * (b) `.d.ts` / `.d.mts` / `.d.cts` / `package.json` files under a
 *     `node_modules` directory inside `rootPosix`.
 *
 * No path is handed to a following file system call: every candidate is
 * first checked lexically (NUL, UNC/device/NT prefixes, reserved Windows
 * device names, region and policy), then walked component by component with
 * `lstat`. Links are resolved by reading their target; a UNC/device target or
 * a target outside the regions is never touched. Reads are bounded per file
 * and per run and refuse non-regular files. The host never writes, never
 * exposes the process environment and never enumerates the disk.
 */
export function configureConfinedCompilerHost(
  host: ts.CompilerHost,
  entries: ReadonlyMap<string, { readonly absolutePath: string; readonly content: string }>,
  rootPosix: string,
  resolvedLibDir: string | undefined,
  packageJsonProjections: ReadonlyMap<string, string> = new Map(),
  options: ConfinedCompilerHostOptions = {},
): ts.ModuleResolutionHost {
  const disk = createConfinedDiskAccess(rootPosix, resolvedLibDir, options);

  /* --------------------------- memory model --------------------------- */

  const memoryDirectories = new Set<string>();
  const memoryChildDirs = new Map<string, Set<string>>();
  for (const entry of entries.values()) {
    const normAbs = normalizePosixPath(entry.absolutePath);
    let slash = normAbs.indexOf("/");
    while (slash >= 0) {
      const dirAbs = slash === 0 ? "/" : normAbs.slice(0, slash);
      const dirKey = canonicalPath(dirAbs);
      memoryDirectories.add(dirKey);
      const nextSlash = normAbs.indexOf("/", slash + 1);
      if (nextSlash > slash + 1) {
        const childName = normAbs.slice(slash + 1, nextSlash);
        let childSet = memoryChildDirs.get(dirKey);
        if (childSet === undefined) {
          childSet = new Set<string>();
          memoryChildDirs.set(dirKey, childSet);
        }
        childSet.add(childName);
      }
      slash = nextSlash;
    }
  }

  /* ------------------------- host overrides ------------------------- */

  // Workspace package.json manifests are never read from disk here; the host
  // serves only their module-format projection (see buildPackageJsonProjections).
  host.fileExists = (p: string): boolean => {
    if (p.includes("\0")) return false;
    const key = canonicalPath(p);
    if (entries.has(key) || packageJsonProjections.has(key)) return true;
    return disk.resolveDiskFile(p) !== undefined;
  };

  host.readFile = (p: string): string | undefined => {
    if (p.includes("\0")) return undefined;
    const key = canonicalPath(p);
    const hit = entries.get(key);
    if (hit !== undefined) return hit.content;
    const projected = packageJsonProjections.get(key);
    if (projected !== undefined) return projected;
    return disk.readDiskFile(p);
  };

  const confinedDirectoryExists = (p: string): boolean =>
    !p.includes("\0") &&
    (memoryDirectories.has(canonicalPath(p)) || disk.resolveDiskDir(p) !== undefined);
  host.directoryExists = confinedDirectoryExists;

  const confinedRealpath = (p: string): string => {
    if (p.includes("\0")) return p;
    if (entries.has(canonicalPath(p))) return p;
    if (!disk.isAllowedDiskFile(p) && !disk.isAllowedDiskDir(p)) return p;
    // An escaping link is not hidden behind its lexical path: the (never
    // touched) target is returned so `isAllowedResolved` rejects it.
    const result = disk.walk(p);
    if (result.kind === "resolved") return result.real;
    if (result.kind === "escaped") return result.target;
    return p;
  };
  host.realpath = confinedRealpath;

  host.getDirectories = (p: string): string[] => {
    if (p.includes("\0")) return [];
    const key = canonicalPath(p);
    const memChildren = memoryChildDirs.get(key);
    const memList = memChildren === undefined ? [] : [...memChildren].sort();
    const realDir = disk.probe === undefined ? undefined : disk.resolveDiskDir(p);
    if (disk.probe === undefined || realDir === undefined) return memList;
    const childPrefix = p.endsWith("/") || p.endsWith("\\") ? p : `${p}/`;
    const names = disk.probe.readdir(realDir) ?? [];
    const diskDirs = names.filter(
      (name) =>
        name.length > 0 &&
        !name.includes("\0") &&
        !name.includes("/") &&
        !name.includes("\\") &&
        disk.resolveDiskDir(`${childPrefix}${name}`) !== undefined,
    );
    if (memList.length === 0) return diskDirs;
    return [...new Set([...memList, ...diskDirs])].sort();
  };

  // The disk is never enumerated: only in-memory sources under `rootDir` are
  // listed (extension and depth filters apply; include/exclude globs do not).
  host.readDirectory = (
    rootDir: string,
    extensions: readonly string[] | undefined,
    _excludes: readonly string[] | undefined,
    _includes: readonly string[] | undefined,
    depth?: number,
  ): string[] => {
    if (rootDir.includes("\0")) return [];
    const dirKeyWithSlash = withTrailingSlash(canonicalPath(rootDir));
    const lowerExtensions = extensions?.map((extension) => extension.toLowerCase());
    const listed: string[] = [];
    for (const entry of entries.values()) {
      const key = canonicalPath(entry.absolutePath);
      if (!key.startsWith(dirKeyWithSlash)) continue;
      const nestedDirs = key.slice(dirKeyWithSlash.length).split("/").length - 1;
      if (depth !== undefined && depth > 0 && nestedDirs >= depth) continue;
      if (
        lowerExtensions !== undefined &&
        lowerExtensions.length > 0 &&
        !lowerExtensions.some((extension) => key.toLowerCase().endsWith(extension))
      ) {
        continue;
      }
      listed.push(entry.absolutePath);
    }
    return listed.sort();
  };

  const refuseWrite = (): never => {
    throw new DomainError(
      "adapter/confined-host-write",
      "The confined compiler host never writes files or creates directories",
    );
  };
  host.writeFile = refuseWrite;
  // `createDirectory` is part of the runtime host (used by emit) but not of the public type.
  (host as { createDirectory?: (directory: string) => void }).createDirectory = refuseWrite;
  // The analyzed workspace never sees the process environment.
  host.getEnvironmentVariable = () => "";
  // stdout carries only the MCP protocol: resolution traces are discarded.
  host.trace = () => undefined;

  return {
    fileExists: (p: string) => host.fileExists(p),
    readFile: (p: string) => host.readFile(p),
    directoryExists: confinedDirectoryExists,
    realpath: confinedRealpath,
  };
}
