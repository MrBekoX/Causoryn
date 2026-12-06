import type { SnapshotGraph } from "@causoryn/domain";

import { PreflightError } from "./errors.js";
import { COVERAGE_MAX_PATH_CHARS } from "./coverage-types.js";
import { filePathOf } from "./test-plan-signals.js";

/**
 * Path handling for coverage reports (WP8): lexical normalisation of the paths a report
 * states, and mapping them onto the file paths of a snapshot. No file system access:
 * everything is string work, so Windows and POSIX reports behave the same on every host.
 */

export type NormalizedPath =
  | { readonly kind: "ok"; readonly path: string }
  | { readonly kind: "outside" }
  | { readonly kind: "invalid" };

/**
 * Root kinds are never equal to each other: a POSIX root, a drive letter and a UNC share are
 * three different roots. "unusable" covers drive-relative paths (`C:foo`), UNC paths without a
 * share and device namespaces (`\\?\`, `\\.\`): none names a location relative to a root.
 */
type RootKind = "relative" | "posix" | "drive" | "unc" | "unusable";

interface SplitPath {
  readonly kind: RootKind;
  /** Lower-case drive letter ("drive") or lower-case "host/share" ("unc"); "" otherwise. */
  readonly anchor: string;
  /** Segments below the root with "." and empty parts removed and ".." resolved lexically. */
  readonly segments: readonly string[];
  /** A relative path stepped above its starting directory. */
  readonly escapes: boolean;
}

const UNUSABLE: SplitPath = { kind: "unusable", anchor: "", segments: [], escapes: false };

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAbsoluteKind(kind: RootKind): boolean {
  return kind === "posix" || kind === "drive" || kind === "unc";
}

function resolveSegments(parts: readonly string[], absolute: boolean): { segments: string[]; escapes: boolean } {
  const segments: string[] = [];
  let escapes = false;
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0) segments.pop();
      else if (!absolute) escapes = true;
      continue;
    }
    segments.push(part);
  }
  return { segments, escapes };
}

/** "//host/share/rest" (separators already unified); `UNUSABLE` when host or share is missing or unusable. */
function splitUnc(text: string): SplitPath {
  const parts = text.slice(2).split("/");
  const host = parts[0] as string;
  let index = 1;
  while (index < parts.length && parts[index] === "") index += 1;
  const share = parts[index];
  const bad = (value: string): boolean => value === "." || value === ".." || value === "?";
  if (bad(host) || share === undefined || bad(share)) return UNUSABLE;
  const { segments } = resolveSegments(parts.slice(index + 1), true);
  return { kind: "unc", anchor: `${host.toLowerCase()}/${share.toLowerCase()}`, segments, escapes: false };
}

function splitPath(raw: string): SplitPath {
  const text = raw.replace(/\\/g, "/");
  if (text.length >= 2 && text.charCodeAt(1) === 58 && isAsciiLetter(text.charCodeAt(0))) {
    // "C:foo" is relative to the current directory of drive C: and names no fixed location.
    if (text.length === 2 || text.charCodeAt(2) !== 47) return UNUSABLE;
    const { segments } = resolveSegments(text.slice(2).split("/"), true);
    return { kind: "drive", anchor: text.charAt(0).toLowerCase(), segments, escapes: false };
  }
  if (text.length > 2 && text.startsWith("//") && text.charCodeAt(2) !== 47) return splitUnc(text);
  const absolute = text.startsWith("/");
  const { segments, escapes } = resolveSegments(text.split("/"), absolute);
  return { kind: absolute ? "posix" : "relative", anchor: "", segments, escapes };
}

/** True for POSIX-absolute, UNC and drive-letter paths (either separator style). */
export function isAbsoluteReportPath(raw: string): boolean {
  return isAbsoluteKind(splitPath(raw).kind);
}

/**
 * Normalised workspace root, its alternative spellings and the prefixes shared by all paths of
 * one report. `aliases` names the same directory under another spelling (see
 * `ParseCoverageOptions.workspaceRootAliases`); it is empty unless a root was given.
 */
export interface PathContext {
  readonly root: SplitPath | undefined;
  readonly aliases: readonly SplitPath[];
  readonly prefixes: readonly (readonly string[])[];
}

/** Why `value` cannot be a workspace root or root alias, or the split root when it can. */
function checkRoot(value: unknown): { readonly split: SplitPath } | { readonly problem: string } {
  if (typeof value !== "string" || value.length === 0 || hasControlCharacter(value)) {
    return { problem: "must be a non-empty absolute path string" };
  }
  const split = splitPath(value);
  return isAbsoluteKind(split.kind) ? { split } : { problem: "must be an absolute path" };
}

/**
 * True when `value` is accepted as `workspaceRoot` or as a `workspaceRootAliases` entry: the same
 * check `parseCoverageReport` applies, so a caller can drop a spelling instead of failing the parse.
 */
export function isUsableWorkspaceRoot(value: unknown): boolean {
  return "split" in checkRoot(value);
}

function absoluteRoot(value: unknown, name: string): SplitPath {
  const checked = checkRoot(value);
  if ("problem" in checked) throw new PreflightError("preflight/invalid-input", `${name} ${checked.problem}`);
  return checked.split;
}

export function createPathContext(
  workspaceRoot: string | undefined,
  pathPrefixes: readonly string[] | undefined,
  workspaceRootAliases?: readonly string[],
): PathContext {
  const root = workspaceRoot === undefined ? undefined : absoluteRoot(workspaceRoot, "workspaceRoot");
  if (workspaceRootAliases !== undefined && !Array.isArray(workspaceRootAliases)) {
    throw new PreflightError("preflight/invalid-input", "workspaceRootAliases must be an array of absolute path strings");
  }
  if (root === undefined && workspaceRootAliases !== undefined && workspaceRootAliases.length > 0) {
    throw new PreflightError("preflight/invalid-input", "workspaceRootAliases requires workspaceRoot");
  }
  const aliases = (workspaceRootAliases ?? []).map((alias) => absoluteRoot(alias, "workspaceRootAliases entries"));
  const prefixes: string[][] = [];
  for (const prefix of pathPrefixes ?? []) {
    if (typeof prefix !== "string" || prefix.length === 0 || hasControlCharacter(prefix)) {
      throw new PreflightError("preflight/invalid-input", "pathPrefixes entries must be non-empty strings");
    }
    const split = splitPath(prefix);
    if (split.kind === "unusable") {
      throw new PreflightError("preflight/invalid-input", "pathPrefixes entries must be plain path prefixes");
    }
    if (split.segments.length > 0 && !split.escapes) prefixes.push([...split.segments]);
  }
  // Longest prefix first so the most specific one wins; ties keep a stable order.
  prefixes.sort((a, b) => b.length - a.length || a.join("/").localeCompare(b.join("/")));
  return { root, aliases, prefixes };
}

function startsWithSegments(
  segments: readonly string[],
  prefix: readonly string[],
  ignoreCase: boolean,
): boolean {
  if (prefix.length > segments.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    const a = segments[i] as string;
    const b = prefix[i] as string;
    if (ignoreCase ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false;
  }
  return true;
}

/** True when the absolute `path` lies under `root` (same root kind and anchor, then a segment prefix). */
function contains(root: SplitPath, path: SplitPath): boolean {
  if (path.kind !== root.kind || path.anchor !== root.anchor) return false;
  // Drive-letter and UNC paths live on case-insensitive file systems.
  return startsWithSegments(path.segments, root.segments, root.kind !== "posix");
}

/** Normalises one path stated by a report. Never echoes the input in its result. */
export function normalizeReportPath(raw: string, context: PathContext): NormalizedPath {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > COVERAGE_MAX_PATH_CHARS) {
    return { kind: "invalid" };
  }
  if (hasControlCharacter(raw)) return { kind: "invalid" };
  const split = splitPath(raw);
  if (split.kind === "unusable") return { kind: "invalid" };
  if (split.escapes) return { kind: "outside" };
  let segments = split.segments;
  if (isAbsoluteKind(split.kind) && context.root !== undefined) {
    // The primary root first, then its aliases in the order given: the first root that contains
    // the path wins. A path under none of them lies outside the workspace.
    const root = [context.root, ...context.aliases].find((candidate) => contains(candidate, split));
    if (root === undefined) return { kind: "outside" };
    segments = segments.slice(root.segments.length);
  }
  for (const prefix of context.prefixes) {
    if (segments.length > prefix.length && startsWithSegments(segments, prefix, false)) {
      segments = segments.slice(prefix.length);
      break;
    }
  }
  if (segments.length === 0) return { kind: "invalid" };
  return { kind: "ok", path: segments.join("/") };
}

export type PathResolution =
  | { readonly kind: "mapped"; readonly path: string }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unmatched" };

export interface PathIndex {
  resolve(reportPath: string): PathResolution;
}

/** Snapshot paths by whole key and by every "/"-aligned suffix key (keys are optionally case-folded). */
interface KeyedIndex {
  readonly whole: ReadonlyMap<string, readonly string[]>;
  readonly suffix: ReadonlyMap<string, readonly string[]>;
}

function addTo(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function indexPaths(paths: readonly string[], fold: boolean): KeyedIndex {
  const whole = new Map<string, string[]>();
  const suffix = new Map<string, string[]>();
  for (const path of paths) {
    const key = fold ? path.toLowerCase() : path;
    addTo(whole, key, path);
    addTo(suffix, key, path);
    let slash = key.indexOf("/");
    while (slash !== -1) {
      addTo(suffix, key.slice(slash + 1), path);
      slash = key.indexOf("/", slash + 1);
    }
  }
  return { whole, suffix };
}

function pick(candidates: readonly string[]): PathResolution {
  return candidates.length === 1 ? { kind: "mapped", path: candidates[0] as string } : { kind: "ambiguous" };
}

/**
 * Best relation of `subject` to the indexed paths, by hash lookups only (no scan of the
 * candidates): 1. equal; 2. the subject is a proper "/"-aligned suffix of a snapshot path (a
 * report path relative to a subdirectory), the strongest relation after equality; 3. a snapshot
 * path is a "/"-aligned suffix of the subject (CI-absolute paths, Go import paths), the
 * longest one wins. Several paths at the same level are ambiguous: never guessed.
 */
function lookup(index: KeyedIndex, subject: string): PathResolution | undefined {
  const equal = index.whole.get(subject);
  if (equal !== undefined) return pick(equal);
  const longer = index.suffix.get(subject);
  if (longer !== undefined) return pick(longer);
  let slash = subject.indexOf("/");
  while (slash !== -1) {
    const shorter = index.whole.get(subject.slice(slash + 1));
    if (shorter !== undefined) return pick(shorter);
    slash = subject.indexOf("/", slash + 1);
  }
  return undefined;
}

/**
 * Index of snapshot file paths. A report path maps to a snapshot path when they are equal or
 * one is a "/"-aligned suffix of the other (report-relative vs workspace-relative vs CI-absolute
 * paths, Go import paths). Case differences are retried only after every case-sensitive
 * relation failed. Ambiguity is never resolved by guessing. `resolve` costs
 * O(depth x path length) lookups, independent of how many snapshot files share a name.
 */
export function buildPathIndex(knownPaths: Iterable<string>): PathIndex {
  const unique = [...new Set(knownPaths)].sort();
  const exact = indexPaths(unique, false);
  let folded: KeyedIndex | undefined;
  return {
    resolve(reportPath: string): PathResolution {
      const direct = lookup(exact, reportPath);
      if (direct !== undefined) return direct;
      folded ??= indexPaths(unique, true);
      return lookup(folded, reportPath.toLowerCase()) ?? { kind: "unmatched" };
    },
  };
}

/** Path index over the File nodes of a snapshot (shared by file and test-name mapping). */
export function createSnapshotFileIndex(snapshot: SnapshotGraph): PathIndex {
  const paths: string[] = [];
  for (const node of snapshot.nodes) {
    if (node.kind === "File") paths.push(filePathOf(node));
  }
  return buildPathIndex(paths);
}
