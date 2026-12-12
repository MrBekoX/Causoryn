/**
 * Read-only view of the files the C# project model consults: `*.csproj` files
 * per directory, the nearest `Directory.Build.props` and the text of those
 * files. Two implementations exist:
 *
 * - disk: the workspace root, read without following symbolic links (the
 *   behavior the project model always had; safe-fs.ts does the work);
 * - memory: a list of workspace-relative files, used when an analysis is
 *   about a git commit and the build files come from the commit's objects,
 *   never from the working tree (history tools, gate 8).
 *
 * The memory source accepts only normalized workspace-relative POSIX paths:
 * no leading slash, drive prefix, backslash, control character or `.` / `..` /
 * empty segment. It never touches the file system, so a path it holds cannot
 * escape anything. Duplicate paths keep the entry with the smallest content,
 * which makes the result independent of the input order.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, posix as pathPosix } from "node:path";
import {
  isInsideRealDir,
  isLinkFreeBelow,
  isSamePath,
  readBoundedFileNoFollow,
  resolveSafeRealRoot,
} from "./safe-fs.js";

export const PROJECT_EXTENSION = ".csproj";
export const DIRECTORY_BUILD_PROPS = "Directory.Build.props";
export const DIRECTORY_BUILD_TARGETS = "Directory.Build.targets";

/** What the project model needs to know about the files of one workspace. */
export interface ProjectFileSource {
  /**
   * Sorted (ordinal) names of the regular `*.csproj` files directly in
   * `relativeDir` ('' is the workspace root), or `unsafe` when the directory
   * cannot be trusted (a link on its path, outside the workspace).
   */
  listProjectFiles(relativeDir: string): readonly string[] | "unsafe";
  /** State of `<relativeDir>/Directory.Build.props`. */
  propsState(relativeDir: string): "file" | "missing" | "unsafe";
  /** State of `<relativeDir>/Directory.Build.targets`. */
  targetsState(relativeDir: string): "file" | "missing" | "unsafe";
  /** UTF-8 text of a regular file within `maxBytes`, or null (missing, unsafe, too large). */
  readText(relativePath: string, maxBytes: number): string | null;
  /**
   * Presence state of an arbitrary workspace-relative path without following symlinks,
   * distinguishing a missing file from an existing oversized/unsafe entry (`Exists(...)` in MSBuild).
   */
  fileState?(relativePath: string, maxBytes: number): "file" | "missing" | "oversized" | "unsafe";
}

function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isProjectFileName(name: string): boolean {
  return name.length > PROJECT_EXTENSION.length && name.toLowerCase().endsWith(PROJECT_EXTENSION);
}

export function propsPathIn(relativeDir: string): string {
  return relativeDir.length === 0 ? DIRECTORY_BUILD_PROPS : `${relativeDir}/${DIRECTORY_BUILD_PROPS}`;
}

export function targetsPathIn(relativeDir: string): string {
  return relativeDir.length === 0 ? DIRECTORY_BUILD_TARGETS : `${relativeDir}/${DIRECTORY_BUILD_TARGETS}`;
}

/* ------------------------------------------------------------------ */
/* Disk                                                                */
/* ------------------------------------------------------------------ */

function absoluteOf(realRoot: string, relativePosix: string): string {
  return relativePosix.length === 0 ? realRoot : join(realRoot, ...relativePosix.split("/"));
}

/**
 * A real directory under the root reached without any symbolic link: the leaf
 * is no link, and its real path equals the lexical path below the real root,
 * so no intermediate component is a link either.
 */
function isSafeDirectory(realRoot: string, relativeDir: string): boolean {
  const absolute = absoluteOf(realRoot, relativeDir);
  // Every component is inspected without following links before realpath runs.
  if (!isLinkFreeBelow(realRoot, absolute, "directory")) return false;
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const real = realpathSync(absolute);
    return isInsideRealDir(realRoot, real) && isSamePath(real, absolute);
  } catch {
    return false;
  }
}

/** `missing` when nothing is there; `unsafe` for a link or a non-regular file. */
function regularFileState(absolute: string): "file" | "missing" | "unsafe" {
  try {
    const stat = lstatSync(absolute);
    return !stat.isSymbolicLink() && stat.isFile() ? "file" : "unsafe";
  } catch {
    return "missing";
  }
}

/**
 * Inspects a workspace-relative path below `realRoot` segment by segment using `lstatSync`
 * (never following symlinks), distinguishing truly missing paths from existing oversized or
 * unsafe entries (symlinks, directories, permission errors).
 */
function inspectRelativeFileState(
  realRoot: string,
  relativePath: string,
  maxBytes: number,
): "file" | "missing" | "oversized" | "unsafe" {
  if (!isNormalizedRelativePath(relativePath)) return "unsafe";
  const segments = relativePath.split("/");
  let current = realRoot;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]!);
    let stat;
    try {
      stat = lstatSync(current, { throwIfNoEntry: false });
    } catch {
      return "unsafe";
    }
    if (stat === undefined) return "missing";
    if (stat.isSymbolicLink()) return "unsafe";
    const isLast = index === segments.length - 1;
    if (!isLast) {
      if (!stat.isDirectory()) return "unsafe";
      continue;
    }
    if (!stat.isFile()) return "unsafe";
    if (stat.size > maxBytes) return "oversized";
    try {
      const real = realpathSync(current);
      if (!isInsideRealDir(realRoot, real) || !isSamePath(real, current)) return "unsafe";
    } catch {
      return "unsafe";
    }
    return "file";
  }
  return "missing";
}

/** The workspace root on disk; null when the root is unusable (empty, relative, UNC, a link). */
export function createDiskProjectFileSource(rootDir: string): ProjectFileSource | null {
  const realRoot = resolveSafeRealRoot(rootDir);
  if (realRoot === null) return null;
  return {
    listProjectFiles(relativeDir) {
      if (!isSafeDirectory(realRoot, relativeDir)) return "unsafe";
      const directory = absoluteOf(realRoot, relativeDir);
      let names: string[];
      try {
        names = readdirSync(directory);
      } catch {
        return [];
      }
      return names
        .filter((name) => isProjectFileName(name) && regularFileState(join(directory, name)) === "file")
        .sort(ordinal);
    },
    propsState(relativeDir) {
      const state = regularFileState(absoluteOf(realRoot, propsPathIn(relativeDir)));
      if (state === "missing") return "missing";
      return state === "unsafe" || !isSafeDirectory(realRoot, relativeDir) ? "unsafe" : "file";
    },
    targetsState(relativeDir) {
      const state = regularFileState(absoluteOf(realRoot, targetsPathIn(relativeDir)));
      if (state === "missing") return "missing";
      return state === "unsafe" || !isSafeDirectory(realRoot, relativeDir) ? "unsafe" : "file";
    },
    readText(relativePath, maxBytes) {
      return readBoundedFileNoFollow(absoluteOf(realRoot, relativePath), realRoot, maxBytes);
    },
    fileState(relativePath, maxBytes) {
      return inspectRelativeFileState(realRoot, relativePath, maxBytes);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Memory (git commit)                                                 */
/* ------------------------------------------------------------------ */

/** A normalized workspace-relative POSIX path: the only form the memory source holds. */
export function isNormalizedRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || /^[a-zA-Z]:/.test(path)) return false;
  // Control characters are refused.
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export interface InMemoryProjectFile {
  readonly relativePath: string;
  readonly content: string;
}

/** The files of a commit (or any in-memory workspace); paths that are not normalized are ignored. */
export function createMemoryProjectFileSource(files: readonly InMemoryProjectFile[]): ProjectFileSource {
  const contentByPath = new Map<string, string>();
  const projectsByDirectory = new Map<string, string[]>();
  const accepted = files
    .filter((file) => isNormalizedRelativePath(file.relativePath))
    .sort((a, b) => ordinal(a.relativePath, b.relativePath) || ordinal(a.content, b.content));
  for (const file of accepted) {
    if (contentByPath.has(file.relativePath)) continue;
    contentByPath.set(file.relativePath, file.content);
    const name = pathPosix.basename(file.relativePath);
    if (!isProjectFileName(name)) continue;
    const directory = pathPosix.dirname(file.relativePath);
    const key = directory === "." ? "" : directory;
    const names = projectsByDirectory.get(key);
    if (names === undefined) projectsByDirectory.set(key, [name]);
    else names.push(name);
  }
  return {
    listProjectFiles: (relativeDir) => projectsByDirectory.get(relativeDir) ?? [],
    propsState: (relativeDir) => (contentByPath.has(propsPathIn(relativeDir)) ? "file" : "missing"),
    targetsState: (relativeDir) => (contentByPath.has(targetsPathIn(relativeDir)) ? "file" : "missing"),
    readText(relativePath, maxBytes) {
      const content = contentByPath.get(relativePath);
      if (content === undefined || Buffer.byteLength(content, "utf8") > maxBytes) return null;
      return content;
    },
    fileState(relativePath, maxBytes) {
      const content = contentByPath.get(relativePath);
      if (content === undefined) return "missing";
      return Buffer.byteLength(content, "utf8") > maxBytes ? "oversized" : "file";
    },
  };
}

/* ------------------------------------------------------------------ */
/* Nearest Directory.Build.props                                       */
/* ------------------------------------------------------------------ */

/**
 * The nearest `Directory.Build.props` between the project directory and the
 * root (inclusive), or null when there is none. MSBuild stops at the nearest
 * one, so an unsafe nearest file (a link, a directory, an unsafe parent) is
 * reported as `unsafe` instead of silently falling back to a farther ancestor.
 */
export function findNearestPropsFile(
  source: ProjectFileSource,
  projectDir: string,
): { readonly path: string; readonly state: "file" | "unsafe" } | null {
  let cursor = projectDir;
  for (;;) {
    const relativeDir = cursor === "." ? "" : cursor;
    const state = source.propsState(relativeDir);
    if (state !== "missing") return { path: propsPathIn(relativeDir), state };
    if (relativeDir.length === 0) return null;
    cursor = pathPosix.dirname(cursor);
  }
}

/** The nearest `Directory.Build.targets`, found like {@link findNearestPropsFile} (MSBuild's own lookup is the same). */
export function findNearestTargetsFile(
  source: ProjectFileSource,
  projectDir: string,
): { readonly path: string; readonly state: "file" | "unsafe" } | null {
  let cursor = projectDir;
  for (;;) {
    const relativeDir = cursor === "." ? "" : cursor;
    const state = source.targetsState(relativeDir);
    if (state !== "missing") return { path: targetsPathIn(relativeDir), state };
    if (relativeDir.length === 0) return null;
    cursor = pathPosix.dirname(cursor);
  }
}
