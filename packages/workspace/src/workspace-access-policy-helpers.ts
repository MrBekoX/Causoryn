import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import {
  describeWindowsPathSegmentIssue,
  findWindowsUnsafePathSegment,
} from "./path-safety.js";
import type { WorkspacePolicyConfig } from "./policy-config.js";
import type { PolicyErrorCode } from "./policy-error.js";

export const IS_WIN = process.platform === "win32";

/**
 * Volumes that alias names (Windows 8.3 short names and letter case, macOS letter
 * case) need ignore rules re-applied to the native canonical long-name path:
 * `fs.realpathSync` keeps the spelling it was given (`GIT~1`, `.GIT`), while
 * `fs.realpathSync.native` reports the name stored on disk.
 */
export const CHECK_NATIVE_NAME_ALIASES = IS_WIN || process.platform === "darwin";

/**
 * Where there is no native canonical name (Linux and the BSDs), a
 * caller-supplied path is checked against the stored spelling in the directory
 * listings instead (Claude Security F44, see on-disk-spelling.ts).
 */
export const CHECK_ON_DISK_SPELLING_BY_DEFAULT = !CHECK_NATIVE_NAME_ALIASES;

export const ON_DISK_SPELLING_DENY_REASON =
  "the on-disk spelling of the candidate could not be verified; the path is denied (fail closed)";

/** Upper bound for the per-instance root caches (roots are few in practice). */
export const ROOT_CACHE_CAP = 256;

/**
 * The one reason given for every root outside the declared allowRoots, whatever the
 * filesystem holds at that path (Claude Security F21: no existence/file-type oracle).
 */
export const ROOT_NOT_DECLARED_REASON =
  "root is not inside a user-declared allowRoot (explicit authorization required)";

export type IgnoreRuleOutcome =
  | { readonly kind: "matched"; readonly pattern: string }
  | { readonly kind: "none" }
  | { readonly kind: "budget-exhausted" };

export const IGNORE_BUDGET_DENY_REASON =
  "ignore rule matching for this path exceeded its work budget; the path is denied (fail closed)";

export type PolicyAllow = {
  readonly allowed: true;
  /** Canonical root resolved via realpath. */
  readonly canonicalRoot: string;
  /** POSIX-separated root-relative path; "." for the root itself. */
  readonly relativePath: string;
};

export type PolicyDeny = {
  readonly allowed: false;
  readonly code: PolicyErrorCode;
  readonly reason: string;
  /** Rule that produced the decision (ignore pattern, extension, "maxFileBytes"). */
  readonly rule?: string;
};

export type PolicyDecision = PolicyAllow | PolicyDeny;

/**
 * Accumulates the ignore-matching work of the decisions it is handed to, so a
 * caller that runs many decisions (the inventory) can bound their total
 * (Claude Security F32). The policy only adds to it.
 */
export interface IgnoreWorkMeter {
  /** Matcher steps spent, summed over every ignore pass of every decision. */
  steps: number;
  /** Decisions denied because one of their ignore passes ran out of its budget. */
  budgetDenials: number;
}

export interface PolicyCheckOptions {
  /** Receives the ignore-matching work of this decision. */
  readonly ignoreWork?: IgnoreWorkMeter;
  /**
   * Every component of the candidate is a name a directory listing returned
   * (the inventory walk), so it already is the stored spelling and the on-disk
   * spelling re-check (F44) is skipped. Leave it unset for a path a caller or a
   * tool argument supplied.
   */
  readonly namesFromDirectoryListing?: boolean;
}

export function nativeRealpath(target: string): string {
  // Mocked `node:fs` modules may not carry `.native`; fall back to the JS realpath.
  const native = (realpathSync as { native?: (p: string) => string }).native;
  return typeof native === "function" ? native(target) : realpathSync(target);
}

export function rememberBounded<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= ROOT_CACHE_CAP) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export function deny(code: PolicyErrorCode, reason: string, rule?: string): PolicyDeny {
  return rule === undefined ? { allowed: false, code, reason } : { allowed: false, code, reason, rule };
}

/** Strips `\\?\C:\...` and `\\?\UNC\srv\share` prefixes into comparable form. */
export function stripWin32DevicePrefix(p: string): string {
  if (!IS_WIN) return p;
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

/** Produces a platform-normalized key for containment comparisons. */
export function comparablePath(p: string): string {
  const stripped = stripWin32DevicePrefix(p);
  return IS_WIN ? stripped.toLowerCase() : stripped;
}

/** Returns true when `target` is inside (or equal to) `root`. */
export function isInside(root: string, target: string): boolean {
  const r = comparablePath(root);
  const t = comparablePath(target);
  if (t === r) return true;
  const boundary = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(boundary);
}

/** `paths` without repeats (compared like containment: case-folded on Windows), first spelling kept. */
export function uniquePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((candidate) => {
    const key = comparablePath(candidate);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function toPosixRelative(nativeRelative: string): string {
  const posix = nativeRelative.split(path.sep).join("/");
  return posix.length === 0 ? "." : posix;
}

/**
 * Boundary-aware traversal check: in `path.relative` output only an exact ".."
 * segment or "../" prefix escapes the root; "..foo" is a valid file/dir name.
 */
export function isLexicalEscape(nativeRelative: string): boolean {
  return (
    nativeRelative === ".." ||
    nativeRelative.startsWith(".." + path.sep) ||
    path.isAbsolute(nativeRelative)
  );
}

/** Windows-only lexical check shared by root and candidate paths. */
export function windowsSegmentDeny(
  code: PolicyErrorCode,
  rawPath: string,
  label: string,
): PolicyDeny | undefined {
  if (!IS_WIN) return undefined;
  const finding = findWindowsUnsafePathSegment(rawPath);
  if (finding === undefined) return undefined;
  return deny(code, `${label}: ${describeWindowsPathSegmentIssue(finding)}`, `windows-${finding.issue}`);
}

export function existsAsFile(absolutePath: string): boolean {
  try {
    return statSync(absolutePath).isFile();
  } catch {
    return false;
  }
}

export function readFileBytesIfFile(absolutePath: string): number | undefined {
  try {
    const st = statSync(absolutePath);
    return st.isFile() ? st.size : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves realpath for an existing path, or for a planned path resolves the
 * deepest existing ancestor plus remaining segments (still blocking symlink
 * escapes along ancestor directories — CWE-59).
 */
export function resolvePartialRealpath(
  absolutePath: string,
  realpath: (target: string) => string = realpathSync,
): string | undefined {
  try {
    return realpath(absolutePath);
  } catch {
    // Missing leaf: walk up the ancestor chain.
  }
  let prefix = absolutePath;
  const missing: string[] = [];
  for (;;) {
    const parent = path.dirname(prefix);
    const base = path.basename(prefix);
    if (parent === prefix) {
      return undefined;
    }
    missing.unshift(base);
    prefix = parent;
    try {
      return path.join(realpath(prefix), ...missing);
    } catch {
      // Ancestor also missing: continue walking up.
    }
  }
}

/** Applies extension filter (blacklist/whitelist) and maxFileBytes limit to an allowed path. */
export function checkFileExtensionAndSize(
  config: WorkspacePolicyConfig,
  decision: PolicyAllow,
  sizeBytes?: number,
): PolicyDecision {
  const extension = path.extname(decision.relativePath).toLowerCase();
  if (config.extensionFilterMode === "blacklist") {
    if (extension !== "" && config.binaryExtensions.includes(extension)) {
      return deny(
        "workspace/path-denied",
        `extension is on the binary blacklist: ${extension}`,
        extension,
      );
    }
  } else {
    const allowed = config.allowedExtensions.includes(extension);
    if (!allowed) {
      return deny(
        "workspace/path-denied",
        extension === ""
          ? "files without an extension are not allowed in whitelist mode"
          : `extension is not in the whitelist: ${extension}`,
        extension === "" ? "(no extension)" : extension,
      );
    }
  }

  let effectiveSize = sizeBytes;
  if (effectiveSize === undefined) {
    const statTarget =
      decision.relativePath === "."
        ? decision.canonicalRoot
        : path.resolve(decision.canonicalRoot, decision.relativePath);
    effectiveSize = readFileBytesIfFile(statTarget);
  }
  if (effectiveSize !== undefined && effectiveSize > config.maxFileBytes) {
    return deny(
      "workspace/limit-exceeded",
      `file size (${String(effectiveSize)} bytes) exceeds the maxFileBytes limit (${String(config.maxFileBytes)})`,
      "maxFileBytes",
    );
  }
  return decision;
}
