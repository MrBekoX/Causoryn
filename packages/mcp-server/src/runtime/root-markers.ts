import { existsSync, lstatSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";

import {
  inspectLinkTargets,
  isUncOrDevicePath,
  LINK_TARGET_INSPECTION_ENABLED,
  readBoundedTextFileSync,
} from "@causoryn/workspace";

import {
  isInsideResolvedDirs,
  isPlainObject,
  resolveRealOrLexical,
  stripWin32DevicePrefix,
  type ResolvedDirEntry,
} from "./path-utils.js";

function hasInstallCacheSegment(targetPath: string): boolean {
  const normalized = stripWin32DevicePrefix(path.resolve(targetPath));
  const segments = normalized.split(/[/\\]+/);
  for (const segment of segments) {
    const lowered = process.platform === "win32" ? segment.toLowerCase() : segment;
    if (lowered === "node_modules" || lowered === "_npx") {
      return true;
    }
  }
  return false;
}

/**
 * Root-safety probe of entries below a candidate directory:
 * - components are lstat'd top down so nothing below a link is touched;
 * - a link whose target chain reaches a UNC/device path (Windows) is refused
 *   from lstat/readlink alone before anything follows it (outbound SMB/NTLM);
 * - file contents are read only with the descriptor-bound bounded reader.
 */

/** What lstat reports for an entry (a link is never followed). */
type ProbedKind = "file" | "directory" | "link" | "other" | "missing";

/** Top-down lstat of `root/<segments...>`: the first link met ends the walk. */
function probeBelow(root: string, segments: readonly string[]): ProbedKind {
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] as string);
    let st: Stats;
    try {
      st = lstatSync(current);
    } catch {
      return "missing";
    }
    if (st.isSymbolicLink()) return "link";
    const isLast = index === segments.length - 1;
    if (isLast) return st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    if (!st.isDirectory()) return "missing";
  }
  return "missing";
}

/** Why following `target` (below the canonical `root`) is refused, or undefined when its links are local. */
function unsafeLinkReason(root: string, target: string): string | undefined {
  if (!LINK_TARGET_INSPECTION_ENABLED) return undefined;
  const inspection = inspectLinkTargets(target, { startDir: root });
  return inspection.ok ? undefined : inspection.reason;
}

/** Result of probing a plugin/bundle marker, which rejects the root when present. */
export type MarkerProbe =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly text?: string }
  | { readonly kind: "unsafe-link"; readonly reason: string };

const ABSENT_MARKER: MarkerProbe = { kind: "absent" };

/**
 * Existence of a marker below `root`, as `existsSync` reported it before, but
 * a link on the way is followed only after its target chain was inspected.
 */
export function probeMarkerExists(root: string, segments: readonly string[]): MarkerProbe {
  const kind = probeBelow(root, segments);
  if (kind === "missing") return ABSENT_MARKER;
  if (kind !== "link") return { kind: "present" };
  const target = path.join(root, ...segments);
  const reason = unsafeLinkReason(root, target);
  if (reason !== undefined) return { kind: "unsafe-link", reason };
  return existsSync(target) ? { kind: "present" } : ABSENT_MARKER;
}

const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;
/** Root package.json read by the monorepo check (bounded, like the manifests). */
const MAX_ROOT_PACKAGE_JSON_BYTES = 64 * 1024;

/**
 * Text of a plugin manifest below `root` (bounded reader, at most 64 KiB).
 * A manifest reached through a link (a symlinked plugin install, which keeps
 * being detected) is read only after the link's target chain was inspected,
 * through the bounded reader at its resolved location.
 */
function readPluginManifest(root: string, segments: readonly string[]): MarkerProbe {
  const manifestPath = path.join(root, ...segments);
  const direct = readBoundedTextFileSync(manifestPath, MAX_PLUGIN_MANIFEST_BYTES, { root });
  if (direct.status === "ok") return { kind: "present", text: direct.text };
  if (direct.status !== "rejected" || probeBelow(root, segments) !== "link") return ABSENT_MARKER;
  const reason = unsafeLinkReason(root, manifestPath);
  if (reason !== undefined) return { kind: "unsafe-link", reason };
  let resolved: string;
  try {
    resolved = stripWin32DevicePrefix(realpathSync(manifestPath));
  } catch {
    return ABSENT_MARKER;
  }
  if (isUncOrDevicePath(resolved)) return { kind: "unsafe-link", reason: "unc-or-device-link-target" };
  const viaLink = readBoundedTextFileSync(resolved, MAX_PLUGIN_MANIFEST_BYTES, { root: path.dirname(resolved) });
  return viaLink.status === "ok" ? { kind: "present", text: viaLink.text } : ABSENT_MARKER;
}

/**
 * Checks whether a directory is a monorepo source root carrying `package.json`
 * `"workspaces"` plus monorepo source markers (`AGENTS.md`, or `packages/` and
 * `adapters/` directories) outside `node_modules`, `_npx`, and forbidden plugin
 * directories. Markers grant an exemption, so links never count: entries are
 * lstat'd only and `package.json` is read with the bounded reader.
 */
export function isMonorepoWorkspaceRoot(
  dirPath: string,
  forbiddenEntries: readonly ResolvedDirEntry[] = [],
): boolean {
  const hasAgentsMd = probeBelow(dirPath, ["AGENTS.md"]) === "file";
  const hasMonorepoDirs =
    probeBelow(dirPath, ["packages"]) === "directory" && probeBelow(dirPath, ["adapters"]) === "directory";
  if (!hasAgentsMd && !hasMonorepoDirs) {
    return false;
  }
  const pkg = readBoundedTextFileSync(path.join(dirPath, "package.json"), MAX_ROOT_PACKAGE_JSON_BYTES, {
    root: dirPath,
  });
  if (pkg.status !== "ok") {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(pkg.text);
    if (!isPlainObject(parsed)) {
      return false;
    }
    const workspaces = parsed["workspaces"];
    if (!Array.isArray(workspaces) && !isPlainObject(workspaces)) {
      return false;
    }
  } catch {
    return false;
  }

  const realDir = resolveRealOrLexical(dirPath);
  if (
    hasInstallCacheSegment(dirPath) ||
    hasInstallCacheSegment(realDir) ||
    isInsideResolvedDirs(dirPath, realDir, forbiddenEntries)
  ) {
    return false;
  }
  return true;
}

const PLUGIN_MANIFEST_SEGMENTS: readonly (readonly string[])[] = [
  [".zcode-plugin", "plugin.json"],
  [".claude-plugin", "plugin.json"],
  [".codex-plugin", "plugin.json"],
  ["plugin.json"],
];

/**
 * Plugin install markers of a directory above the server script. A marker
 * behind a UNC/device link counts as present (fail closed: the directory is
 * forbidden) and is never followed.
 */
export function hasPluginInstallMarkers(
  dirPath: string,
  forbiddenEntries: readonly ResolvedDirEntry[] = [],
): boolean {
  if (isMonorepoWorkspaceRoot(dirPath, forbiddenEntries)) {
    return false;
  }
  const marked = (segments: readonly string[]): boolean => probeMarkerExists(dirPath, segments).kind !== "absent";
  return (
    PLUGIN_MANIFEST_SEGMENTS.slice(0, 3).some(marked) ||
    (marked(["plugin.json"]) && marked(["mcp_config.json"]))
  );
}

/** Whether a candidate (or an ancestor) is a Causoryn plugin/bundle install. */
export type CausorynInstallVerdict =
  | { readonly kind: "none" }
  | { readonly kind: "causoryn-install" }
  | { readonly kind: "unsafe-link"; readonly reason: string };

export function causorynInstallVerdict(
  dirPath: string,
  forbiddenEntries: readonly ResolvedDirEntry[] = [],
): CausorynInstallVerdict {
  if (isMonorepoWorkspaceRoot(dirPath, forbiddenEntries)) {
    return { kind: "none" };
  }
  const bundleManifest = probeMarkerExists(dirPath, ["bundle-manifest.json"]);
  if (bundleManifest.kind === "unsafe-link") return bundleManifest;
  if (bundleManifest.kind === "present") return { kind: "causoryn-install" };
  for (const segments of PLUGIN_MANIFEST_SEGMENTS) {
    const manifest = readPluginManifest(dirPath, segments);
    if (manifest.kind === "unsafe-link") return manifest;
    if (manifest.kind !== "present" || manifest.text === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(manifest.text);
      if (isPlainObject(parsed) && parsed["name"] === "causoryn") {
        return { kind: "causoryn-install" };
      }
    } catch {
      // Unreadable candidate is skipped.
    }
  }
  return { kind: "none" };
}
