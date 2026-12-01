import { realpathSync } from "node:fs";
import path from "node:path";

import { isUncOrDevicePath } from "@causoryn/workspace";

export const SAFE_CLIENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function stripWin32DevicePrefix(value: string): string {
  if (process.platform !== "win32") return value;
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

export function normalizeComparablePath(value: string): string {
  const resolved = stripWin32DevicePrefix(path.resolve(value));
  const root = path.parse(resolved).root;
  const trimmed =
    resolved.length > root.length && resolved.endsWith(path.sep)
      ? resolved.slice(0, -1)
      : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function isSameComparablePath(a: string, b: string): boolean {
  return normalizeComparablePath(a) === normalizeComparablePath(b);
}

export function isSameOrInsideComparable(targetPath: string, containerPath: string): boolean {
  const target = normalizeComparablePath(targetPath);
  const container = normalizeComparablePath(containerPath);
  if (target === container) return true;
  const boundary = container.endsWith(path.sep) ? container : `${container}${path.sep}`;
  return target.startsWith(boundary);
}

/**
 * Resolves the deepest existing ancestor of `inputPath` via `realpathSync` so
 * symlink and Windows 8.3 short-name escapes are detected even for paths that
 * do not yet exist on disk.
 */
export function resolveRealOrLexical(inputPath: string): string {
  if (isUncOrDevicePath(inputPath)) {
    return inputPath;
  }
  const abs = path.resolve(inputPath);
  if (isUncOrDevicePath(abs)) {
    return abs;
  }
  const tailSegments: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const realAncestor = stripWin32DevicePrefix(realpathSync(cursor));
      return tailSegments.length === 0
        ? realAncestor
        : path.join(realAncestor, ...tailSegments.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Like `resolveRealOrLexical`, but with the native realpath (8.3 short names expanded). */
export function resolveNativeRealOrLexical(inputPath: string): string {
  const abs = path.resolve(inputPath);
  if (isUncOrDevicePath(inputPath) || isUncOrDevicePath(abs)) {
    return abs;
  }
  // Mocked `node:fs` modules may not carry `.native`; fall back to the JS realpath.
  const native = (realpathSync as { native?: (p: string) => string }).native;
  const realpath = typeof native === "function" ? native : realpathSync;
  const tailSegments: string[] = [];
  let cursor = abs;
  for (;;) {
    try {
      const realAncestor = stripWin32DevicePrefix(realpath(cursor));
      return tailSegments.length === 0 ? realAncestor : path.join(realAncestor, ...tailSegments.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function enumeratePathPrefixes(targetPath: string): string[] {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const remainder = resolved.slice(parsed.root.length);
  const segments = remainder.split(path.sep).filter((segment) => segment.length > 0);
  const prefixes: string[] = [parsed.root];
  let current = parsed.root;
  for (const segment of segments) {
    current = path.join(current, segment);
    prefixes.push(current);
  }
  return prefixes;
}

export interface ResolvedDirEntry {
  readonly raw: string;
  readonly real: string;
}

export function toResolvedDirEntry(dir: string): ResolvedDirEntry {
  return { raw: dir, real: resolveRealOrLexical(dir) };
}

export function isInsideResolvedDirs(
  targetPath: string,
  realTargetPath: string,
  entries: readonly ResolvedDirEntry[],
): boolean {
  for (const entry of entries) {
    if (
      isSameOrInsideComparable(targetPath, entry.raw) ||
      isSameOrInsideComparable(targetPath, entry.real) ||
      isSameOrInsideComparable(realTargetPath, entry.raw) ||
      isSameOrInsideComparable(realTargetPath, entry.real)
    ) {
      return true;
    }
  }
  return false;
}

export function isSameAsResolvedDirs(
  targetPath: string,
  realTargetPath: string,
  entries: readonly ResolvedDirEntry[],
): boolean {
  for (const entry of entries) {
    if (
      isSameComparablePath(targetPath, entry.raw) ||
      isSameComparablePath(targetPath, entry.real) ||
      isSameComparablePath(realTargetPath, entry.raw) ||
      isSameComparablePath(realTargetPath, entry.real)
    ) {
      return true;
    }
  }
  return false;
}
