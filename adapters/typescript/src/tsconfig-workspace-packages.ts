import ts from "typescript";

import { utf8Encode } from "@causoryn/domain";

import type { TsAdapterSourceFile } from "./types.js";
import { createConfinedDirScanner, createDiskConfigReader } from "./tsconfig-disk.js";
import {
  canonicalRelKey,
  checkPrototypeInjection,
  FORBIDDEN_KEYS,
  invalidPackageJsonWarning,
  isPlainRecord,
  isWorkspacePackageJsonPath,
  MAX_PACKAGE_JSON_BYTES,
  MAX_TSCONFIG_WARNINGS,
  MAX_WORKSPACE_DIR_VISITS,
  MAX_WORKSPACE_MANIFESTS,
  MAX_WORKSPACE_PATTERNS,
  MAX_WORKSPACE_SCAN_DEPTH,
  ownProperty,
  relativeDirPrefix,
  segmentDepth,
  toPosix,
  trimSlashes,
  validateRelativeConfigPath,
  type LoadedWorkspacePackages,
  type RawConfigEntry,
  type WorkspacePackageManifest,
} from "./tsconfig-paths.js";

const PACKAGE_NAME_PATTERN = /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/;

export function extractRootWorkspacePatterns(
  rootPkg: Record<string, unknown>,
  addWarning: (message: string) => void,
): {
  readonly includes: readonly string[];
  readonly excludes: readonly string[];
} {
  const rawWorkspaces = ownProperty(rootPkg, "workspaces");
  let rawList: unknown[] = [];
  if (Array.isArray(rawWorkspaces)) {
    rawList = rawWorkspaces;
  } else if (isPlainRecord(rawWorkspaces)) {
    const packagesField = ownProperty(rawWorkspaces, "packages");
    if (Array.isArray(packagesField)) {
      rawList = packagesField;
    }
  }

  // Duplicates are dropped and each list is capped: every include pattern costs
  // directory scans and every exclude is matched against every candidate.
  const includes: string[] = [];
  const excludes: string[] = [];
  const seenIncludes = new Set<string>();
  const seenExcludes = new Set<string>();
  let capped = false;
  const addPattern = (list: string[], seen: Set<string>, pattern: string): void => {
    if (seen.has(pattern)) return;
    if (list.length >= MAX_WORKSPACE_PATTERNS) {
      capped = true;
      return;
    }
    seen.add(pattern);
    list.push(pattern);
  };
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = toPosix(item.trim());
    if (trimmed.length === 0 || trimmed.includes("\0")) continue;
    if (trimmed.startsWith("!")) {
      const cleaned = trimSlashes(trimmed.slice(1));
      if (cleaned.length > 0 && !cleaned.split("/").includes("..")) {
        addPattern(excludes, seenExcludes, cleaned);
      }
    } else {
      const cleaned = trimSlashes(trimmed.replace(/^\.\/+/, ""));
      if (cleaned.length > 0 && !cleaned.split("/").includes("..")) {
        addPattern(includes, seenIncludes, cleaned);
      }
    }
  }
  if (capped) {
    addWarning(
      `package.json workspaces pattern limit (${String(MAX_WORKSPACE_PATTERNS)}) exceeded; remaining patterns were ignored: package.json`,
    );
  }
  return { includes, excludes };
}

function matchGlobSegment(patternSegment: string, name: string): boolean {
  if (patternSegment === "*") return true;
  const starIdx = patternSegment.indexOf("*");
  if (starIdx < 0) {
    return ts.sys.useCaseSensitiveFileNames
      ? patternSegment === name
      : patternSegment.toLowerCase() === name.toLowerCase();
  }
  if (starIdx !== patternSegment.lastIndexOf("*")) return false;
  const prefix = patternSegment.slice(0, starIdx);
  const suffix = patternSegment.slice(starIdx + 1);
  if (name.length < prefix.length + suffix.length) return false;
  if (ts.sys.useCaseSensitiveFileNames) {
    return name.startsWith(prefix) && name.endsWith(suffix);
  }
  const lowerName = name.toLowerCase();
  return lowerName.startsWith(prefix.toLowerCase()) && lowerName.endsWith(suffix.toLowerCase());
}

export function isExcludedByWorkspacePatterns(
  dirRel: string,
  excludes: readonly string[],
): boolean {
  if (excludes.length === 0) return false;
  const dirSegments = dirRel.split("/");
  for (const pattern of excludes) {
    const patSegments = pattern.split("/").filter((s) => s.length > 0);
    if (patSegments.length !== dirSegments.length) continue;
    let allMatch = true;
    for (let i = 0; i < patSegments.length; i += 1) {
      if (!matchGlobSegment(patSegments[i]!, dirSegments[i]!)) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

export function expandWorkspacePatternDirs(
  pattern: string,
  scanner: { readonly listSafeChildDirs: (dirRel: string) => readonly string[] },
  excludes: readonly string[],
): string[] {
  const segments = pattern.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.length > MAX_WORKSPACE_SCAN_DEPTH) {
    return [];
  }
  if (segments.some((s) => s === ".." || s === "**" || s.toLowerCase() === "node_modules")) {
    return [];
  }
  let currentDirs: string[] = [""];
  for (const seg of segments) {
    const nextDirs: string[] = [];
    for (const dirRel of currentDirs) {
      const children = scanner.listSafeChildDirs(dirRel);
      for (const child of children) {
        if (!matchGlobSegment(seg, child)) continue;
        const nextRel = dirRel === "" ? child : `${dirRel}/${child}`;
        nextDirs.push(nextRel);
        if (nextDirs.length >= MAX_WORKSPACE_MANIFESTS) break;
      }
      if (nextDirs.length >= MAX_WORKSPACE_MANIFESTS) break;
    }
    currentDirs = nextDirs;
    if (currentDirs.length === 0) break;
  }
  return currentDirs.filter((dir) => !isExcludedByWorkspacePatterns(dir, excludes));
}

function parseSafePackageManifest(
  relativePath: string,
  content: string,
  addWarning: (msg: string) => void,
): { readonly manifest?: WorkspacePackageManifest; readonly rawRecord?: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    addWarning(invalidPackageJsonWarning(relativePath));
    return {};
  }
  if (!isPlainRecord(parsed)) return {};
  checkPrototypeInjection(parsed, relativePath, addWarning);

  const rawName = ownProperty(parsed, "name");
  if (typeof rawName !== "string") {
    return { rawRecord: parsed };
  }
  const name = rawName.trim();
  if (
    name.length === 0 ||
    name.includes("\0") ||
    FORBIDDEN_KEYS.has(name) ||
    !PACKAGE_NAME_PATTERN.test(name)
  ) {
    return { rawRecord: parsed };
  }

  const readOptString = (field: string): string | undefined => {
    const value = ownProperty(parsed, field);
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 && !trimmed.includes("\0") ? trimmed : undefined;
  };

  const exportsField = ownProperty(parsed, "exports");
  const main = readOptString("main");
  const moduleField = readOptString("module");
  const types = readOptString("types");
  const typings = readOptString("typings");

  return {
    rawRecord: parsed,
    manifest: {
      name,
      dirPrefix: relativeDirPrefix(relativePath),
      manifestRelativePath: relativePath,
      ...(exportsField === undefined ? {} : { exports: exportsField }),
      ...(main === undefined ? {} : { main }),
      ...(moduleField === undefined ? {} : { module: moduleField }),
      ...(types === undefined ? {} : { types }),
      ...(typings === undefined ? {} : { typings }),
    },
  };
}

function directoryHasAnalyzedSources(
  dirPrefix: string,
  sourceDirs: ReadonlySet<string>,
): boolean {
  if (dirPrefix === "") return sourceDirs.size > 0;
  return sourceDirs.has(canonicalRelKey(dirPrefix));
}

function shouldPreferManifest(
  candidate: WorkspacePackageManifest,
  existing: WorkspacePackageManifest,
  sourceDirs: ReadonlySet<string>,
): boolean {
  const candHas = directoryHasAnalyzedSources(candidate.dirPrefix, sourceDirs);
  const existHas = directoryHasAnalyzedSources(existing.dirPrefix, sourceDirs);
  if (candHas !== existHas) return candHas;
  const depthDiff = segmentDepth(candidate.dirPrefix) - segmentDepth(existing.dirPrefix);
  if (depthDiff !== 0) return depthDiff < 0;
  return candidate.dirPrefix < existing.dirPrefix;
}

/**
 * The directories of the analyzed sources: every ancestor directory (the root
 * `""` included) in `ancestorDirs`, and the same without the root, as
 * canonical keys, in `sourceDirs`. Paths that are invalid or inside
 * `node_modules` are skipped.
 */
export function collectSourceDirs(sourceRelativePaths: readonly string[] | undefined): {
  readonly sourceDirs: Set<string>;
  readonly ancestorDirs: Set<string>;
} {
  const sourceDirs = new Set<string>();
  const ancestorDirs = new Set<string>([""]);
  if (sourceRelativePaths === undefined) return { sourceDirs, ancestorDirs };
  const sortedSources = [...sourceRelativePaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const rel of sortedSources) {
    const valid = validateRelativeConfigPath(rel);
    if (valid === undefined) continue;
    if (valid.split("/").some((seg) => seg.toLowerCase() === "node_modules")) {
      continue;
    }
    let dir = relativeDirPrefix(valid);
    while (dir.length > 0) {
      sourceDirs.add(canonicalRelKey(dir));
      ancestorDirs.add(dir);
      dir = relativeDirPrefix(dir);
    }
  }
  return { sourceDirs, ancestorDirs };
}

/**
 * Discovers workspace `package.json` manifests inside `rootPosix` strictly
 * read-only, bounded to max depth 4 and max 256 manifests, rejecting all
 * symlinks and `node_modules` paths.
 */
export function loadWorkspacePackages(
  rootPosix: string,
  packageFiles?: readonly TsAdapterSourceFile[],
  rootDirOnDisk?: string,
  sourceRelativePaths?: readonly string[],
): LoadedWorkspacePackages {
  void rootPosix;
  const warnings: string[] = [];
  const warningSeen = new Set<string>();
  const addWarning = (message: string): void => {
    if (warnings.length >= MAX_TSCONFIG_WARNINGS) return;
    if (warningSeen.has(message)) return;
    warningSeen.add(message);
    warnings.push(message);
  };

  const { sourceDirs, ancestorDirs } = collectSourceDirs(sourceRelativePaths);

  const rawByCanonRel = new Map<string, RawConfigEntry>();

  if (packageFiles !== undefined) {
    const sortedInputs = [...packageFiles].sort((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
    );
    for (const file of sortedInputs) {
      const validRel = validateRelativeConfigPath(file.relativePath);
      if (validRel === undefined || !isWorkspacePackageJsonPath(validRel)) {
        continue;
      }
      if (utf8Encode(file.content).byteLength > MAX_PACKAGE_JSON_BYTES) {
        addWarning(`package.json exceeds the 256 KB limit: ${validRel}`);
        continue;
      }
      if (rawByCanonRel.size >= MAX_WORKSPACE_MANIFESTS) break;
      const key = canonicalRelKey(validRel);
      if (!rawByCanonRel.has(key)) {
        rawByCanonRel.set(key, { relativePath: validRel, content: file.content });
      }
    }
  } else if (rootDirOnDisk !== undefined) {
    const readDiskJson = createDiskConfigReader(rootDirOnDisk, addWarning);
    if (readDiskJson !== undefined) {
      const candidateDirs = new Set<string>();
      const addCandidateDir = (dirRel: string): void => {
        if (candidateDirs.size >= MAX_WORKSPACE_MANIFESTS) return;
        if (segmentDepth(dirRel) > MAX_WORKSPACE_SCAN_DEPTH) return;
        candidateDirs.add(dirRel);
      };

      const scanner = createConfinedDirScanner(rootDirOnDisk, addWarning);
      const rootContent = readDiskJson("package.json");
      let excludes: readonly string[] = [];
      if (rootContent !== undefined) {
        rawByCanonRel.set(canonicalRelKey("package.json"), {
          relativePath: "package.json",
          content: rootContent,
        });
        const rootParsed = parseSafePackageManifest("package.json", rootContent, addWarning);
        if (rootParsed.rawRecord !== undefined && scanner !== undefined) {
          const patterns = extractRootWorkspacePatterns(rootParsed.rawRecord, addWarning);
          excludes = patterns.excludes;
          for (const pat of patterns.includes) {
            // A full candidate set cannot grow: further patterns would only scan.
            if (candidateDirs.size >= MAX_WORKSPACE_MANIFESTS) break;
            for (const matchedDir of expandWorkspacePatternDirs(pat, scanner, excludes)) {
              addCandidateDir(matchedDir);
            }
          }
        }
      }

      // Ancestor directories of all policy-approved analyzed TS/JS sources.
      const sortedAncestors = [...ancestorDirs].sort((a, b) => {
        const depthDiff = segmentDepth(a) - segmentDepth(b);
        if (depthDiff !== 0) return depthDiff;
        return a < b ? -1 : a > b ? 1 : 0;
      });
      for (const dir of sortedAncestors) {
        if (dir === "") continue;
        if (!isExcludedByWorkspacePatterns(dir, excludes)) {
          addCandidateDir(dir);
        }
      }

      // Bounded BFS fallback scan (max depth 4, max 512 dirs, max 256 manifests).
      if (scanner !== undefined && candidateDirs.size < MAX_WORKSPACE_MANIFESTS) {
        const queue: Array<{ readonly dirRel: string; readonly depth: number }> = [
          { dirRel: "", depth: 0 },
        ];
        const visitedDirs = new Set<string>([""]);
        let dirVisits = 0;
        while (
          queue.length > 0 &&
          dirVisits < MAX_WORKSPACE_DIR_VISITS &&
          candidateDirs.size < MAX_WORKSPACE_MANIFESTS
        ) {
          const current = queue.shift()!;
          dirVisits += 1;
          if (current.depth >= MAX_WORKSPACE_SCAN_DEPTH) continue;
          const children = scanner.listSafeChildDirs(current.dirRel);
          for (const child of children) {
            const nextRel = current.dirRel === "" ? child : `${current.dirRel}/${child}`;
            const nextKey = canonicalRelKey(nextRel);
            if (visitedDirs.has(nextKey)) continue;
            visitedDirs.add(nextKey);
            if (isExcludedByWorkspacePatterns(nextRel, excludes)) continue;
            addCandidateDir(nextRel);
            queue.push({ dirRel: nextRel, depth: current.depth + 1 });
            if (candidateDirs.size >= MAX_WORKSPACE_MANIFESTS) break;
          }
        }
      }

      const sortedCandidateDirs = [...candidateDirs].sort((a, b) => {
        const depthDiff = segmentDepth(a) - segmentDepth(b);
        if (depthDiff !== 0) return depthDiff;
        return a < b ? -1 : a > b ? 1 : 0;
      });
      for (const dir of sortedCandidateDirs) {
        if (rawByCanonRel.size >= MAX_WORKSPACE_MANIFESTS) break;
        const relPath = dir === "" ? "package.json" : `${dir}/package.json`;
        const key = canonicalRelKey(relPath);
        if (rawByCanonRel.has(key)) continue;
        const content = readDiskJson(relPath);
        if (content !== undefined) {
          rawByCanonRel.set(key, { relativePath: relPath, content });
        }
      }
    }
  }

  const packages = new Map<string, WorkspacePackageManifest>();
  const sortedRaw = [...rawByCanonRel.values()].sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  for (const raw of sortedRaw) {
    const { manifest } = parseSafePackageManifest(raw.relativePath, raw.content, addWarning);
    if (manifest === undefined) continue;
    const existing = packages.get(manifest.name);
    if (existing === undefined || shouldPreferManifest(manifest, existing, sourceDirs)) {
      packages.set(manifest.name, manifest);
    }
  }

  return { packages, warnings };
}
