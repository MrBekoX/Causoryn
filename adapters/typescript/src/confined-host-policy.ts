import { canonicalPath, normalizePosixPath } from "./analyzer-primitives.js";
import {
  classifyLinkTarget,
  createNodeConfinedFsProbe,
  isSafePathSegment,
  isUncDeviceOrNtPath,
  MAX_CONFINED_DISK_FILE_BYTES,
  MAX_CONFINED_DISK_TOTAL_BYTES,
  MAX_CONFINED_LINK_HOPS,
  type ConfinedFsProbe,
  type ConfinedFsStat,
} from "./confined-fs.js";

/** Options of `configureConfinedCompilerHost`; the defaults are used in production. */
export interface ConfinedCompilerHostOptions {
  /** File system probe (default: `node:fs`; tests inject an in-memory probe). */
  readonly fs?: ConfinedFsProbe;
  /** Per-file disk read limit in bytes (default MAX_CONFINED_DISK_FILE_BYTES). */
  readonly maxDiskFileBytes?: number;
  /** Total disk read budget in bytes for this host (default MAX_CONFINED_DISK_TOTAL_BYTES). */
  readonly maxDiskTotalBytes?: number;
  /** Receives one English warning per skipped declaration file / exhausted budget. */
  readonly addWarning?: (message: string) => void;
}

/** Outcome of walking one path component by component without following links. */
export type ConfinedWalk =
  | { readonly kind: "resolved"; readonly real: string; readonly stat: ConfinedFsStat }
  | { readonly kind: "escaped"; readonly target: string }
  | { readonly kind: "missing" }
  | { readonly kind: "refused" };

interface ConfinedRegion {
  /** Canonical key segments (lexical and real spelling) whose subtree belongs to the region. */
  readonly keySegments: readonly (readonly string[])[];
  /** Real path the walk starts from (trusted: workspace root or TypeScript lib dir). */
  readonly base: string;
}

const MAX_CONFINED_CACHE_ENTRIES = 200_000;

function splitPosixAbsolute(normalized: string): string[] | undefined {
  if (normalized === "/") return [""];
  if (/^[a-zA-Z]:\/?$/.test(normalized)) return [normalized.slice(0, 2)];
  if (!normalized.startsWith("/") && !/^[a-zA-Z]:\//.test(normalized)) return undefined;
  return normalized.split("/");
}

export function withTrailingSlash(key: string): string {
  return key.endsWith("/") ? key : `${key}/`;
}

export interface ConfinedDiskAccess {
  readonly probe: ConfinedFsProbe | undefined;
  readonly isAllowedDiskFile: (p: string) => boolean;
  readonly isAllowedDiskDir: (p: string) => boolean;
  readonly walk: (inputPath: string) => ConfinedWalk;
  readonly resolveDiskFile: (
    p: string,
  ) => { readonly real: string; readonly stat: ConfinedFsStat } | undefined;
  readonly resolveDiskDir: (p: string) => string | undefined;
  readonly readDiskFile: (p: string) => string | undefined;
}

export function createConfinedDiskAccess(
  rootPosix: string,
  resolvedLibDir: string | undefined,
  options: ConfinedCompilerHostOptions = {},
): ConfinedDiskAccess {
  const probe = options.fs ?? createNodeConfinedFsProbe();
  const maxFileBytes = options.maxDiskFileBytes ?? MAX_CONFINED_DISK_FILE_BYTES;
  const maxTotalBytes = options.maxDiskTotalBytes ?? MAX_CONFINED_DISK_TOTAL_BYTES;
  const emittedWarnings = new Set<string>();
  const warn = (message: string): void => {
    if (options.addWarning === undefined || emittedWarnings.has(message)) return;
    emittedWarnings.add(message);
    options.addWarning(message);
  };

  /** Real path of a trusted region base, never for UNC/device input. */
  const realBaseOf = (base: string): string | undefined => {
    if (probe === undefined || base.includes("\0") || isUncDeviceOrNtPath(base)) return undefined;
    const real = probe.realpath(base);
    if (real === undefined || real.includes("\0") || isUncDeviceOrNtPath(real)) return undefined;
    return normalizePosixPath(real);
  };

  const rootIsRemote = isUncDeviceOrNtPath(rootPosix);
  const rootKey = canonicalPath(rootPosix);
  const rootKeyWithSlash = withTrailingSlash(rootKey);
  const realRootPosix = rootIsRemote ? undefined : realBaseOf(rootPosix);
  const realRootKey = realRootPosix === undefined ? undefined : canonicalPath(realRootPosix);
  const realRootKeyWithSlash =
    realRootKey === undefined ? undefined : withTrailingSlash(realRootKey);

  const libIsRemote = resolvedLibDir !== undefined && isUncDeviceOrNtPath(resolvedLibDir);
  const libDirKey =
    resolvedLibDir === undefined || libIsRemote ? undefined : canonicalPath(resolvedLibDir);
  const libDirKeyWithSlash =
    libDirKey === undefined ? undefined : withTrailingSlash(libDirKey);
  const realLibDirPosix =
    resolvedLibDir === undefined || libIsRemote ? undefined : realBaseOf(resolvedLibDir);
  const realLibDirKey =
    realLibDirPosix === undefined ? undefined : canonicalPath(realLibDirPosix);
  const realLibDirKeyWithSlash =
    realLibDirKey === undefined ? undefined : withTrailingSlash(realLibDirKey);

  const isInAllowedLibDir = (candidateKey: string): boolean =>
    (libDirKeyWithSlash !== undefined && candidateKey.startsWith(libDirKeyWithSlash)) ||
    (realLibDirKeyWithSlash !== undefined && candidateKey.startsWith(realLibDirKeyWithSlash));

  const isInAllowedLibDirOrSelf = (candidateKey: string): boolean =>
    isInAllowedLibDir(candidateKey) ||
    (libDirKey !== undefined && candidateKey === libDirKey) ||
    (realLibDirKey !== undefined && candidateKey === realLibDirKey);

  const relativeUnderAllowedRoot = (candidateKey: string): string | undefined => {
    if (rootIsRemote) return undefined;
    if (candidateKey.startsWith(rootKeyWithSlash)) {
      return candidateKey.slice(rootKeyWithSlash.length);
    }
    if (
      realRootKeyWithSlash !== undefined &&
      candidateKey.startsWith(realRootKeyWithSlash)
    ) {
      return candidateKey.slice(realRootKeyWithSlash.length);
    }
    return undefined;
  };

  const isInRootNodeModules = (candidateKey: string): boolean => {
    const rel = relativeUnderAllowedRoot(candidateKey);
    if (rel === undefined) return false;
    return rel.startsWith("node_modules/") || rel.includes("/node_modules/");
  };

  const isAllowedDiskFileKey = (key: string): boolean => {
    if (isInAllowedLibDir(key)) return true;
    if (!isInRootNodeModules(key)) return false;
    const lower = key.toLowerCase();
    return (
      lower.endsWith(".d.ts") ||
      lower.endsWith(".d.mts") ||
      lower.endsWith(".d.cts") ||
      lower.endsWith("/package.json")
    );
  };

  const isAllowedDiskDirKey = (key: string): boolean => {
    if (isInAllowedLibDirOrSelf(key)) return true;
    const rel = relativeUnderAllowedRoot(key);
    if (rel === undefined) return false;
    return (
      rel === "node_modules" ||
      rel.startsWith("node_modules/") ||
      rel.endsWith("/node_modules") ||
      rel.includes("/node_modules/")
    );
  };

  const lexicallyUsable = (p: string): boolean =>
    !p.includes("\0") && !isUncDeviceOrNtPath(p);
  const isAllowedDiskFile = (p: string): boolean =>
    lexicallyUsable(p) && isAllowedDiskFileKey(canonicalPath(p));
  const isAllowedDiskDir = (p: string): boolean =>
    lexicallyUsable(p) && isAllowedDiskDirKey(canonicalPath(p));

  const regionOf = (keys: readonly string[], base: string): ConfinedRegion => ({
    keySegments: keys
      .map((key) => splitPosixAbsolute(key))
      .filter((segments): segments is string[] => segments !== undefined),
    base,
  });
  const regions: ConfinedRegion[] = [];
  if (libDirKey !== undefined && resolvedLibDir !== undefined) {
    regions.push(regionOf(
      realLibDirKey === undefined ? [libDirKey] : [libDirKey, realLibDirKey],
      realLibDirPosix ?? normalizePosixPath(resolvedLibDir),
    ));
  }
  if (!rootIsRemote) {
    regions.push(regionOf(
      realRootKey === undefined ? [rootKey] : [rootKey, realRootKey],
      realRootPosix ?? normalizePosixPath(rootPosix),
    ));
  }

  /** Region of a normalized absolute path and the segments below its base. */
  const locate = (
    normalized: string,
  ): { readonly base: string; readonly rest: string[] } | undefined => {
    const segments = splitPosixAbsolute(normalized);
    if (segments === undefined) return undefined;
    const canonicalSegments = splitPosixAbsolute(canonicalPath(normalized));
    if (canonicalSegments === undefined || canonicalSegments.length !== segments.length) {
      return undefined;
    }
    for (const region of regions) {
      for (const keySegments of region.keySegments) {
        if (keySegments.length > canonicalSegments.length) continue;
        if (keySegments.every((segment, index) => canonicalSegments[index] === segment)) {
          return { base: region.base, rest: segments.slice(keySegments.length) };
        }
      }
    }
    return undefined;
  };

  const lstatCache = new Map<string, ConfinedFsStat | null>();
  const readlinkCache = new Map<string, string | null>();
  const cachedLstat = (p: string): ConfinedFsStat | undefined => {
    if (probe === undefined) return undefined;
    const hit = lstatCache.get(p);
    if (hit !== undefined) return hit ?? undefined;
    if (lstatCache.size >= MAX_CONFINED_CACHE_ENTRIES) lstatCache.clear();
    const stat = probe.lstat(p);
    lstatCache.set(p, stat ?? null);
    return stat;
  };
  const cachedReadlink = (p: string): string | undefined => {
    if (probe === undefined) return undefined;
    const hit = readlinkCache.get(p);
    if (hit !== undefined) return hit ?? undefined;
    if (readlinkCache.size >= MAX_CONFINED_CACHE_ENTRIES) readlinkCache.clear();
    const target = probe.readlink(p);
    readlinkCache.set(p, target ?? null);
    return target;
  };

  const appendSegments = (base: string, rest: readonly string[]): string => {
    if (rest.length === 0) return base;
    return base.endsWith("/") ? `${base}${rest.join("/")}` : `${base}/${rest.join("/")}`;
  };

  /**
   * Resolves `inputPath` without ever following a link implicitly. Only
   * `lstat`/`readlink` of components whose parent chain was already verified
   * to be real, link-free directories inside a region are performed.
   */
  const walk = (inputPath: string): ConfinedWalk => {
    if (probe === undefined || !lexicallyUsable(inputPath)) return { kind: "refused" };
    const start = locate(normalizePosixPath(inputPath));
    if (start === undefined) return { kind: "refused" };
    let current = start.base;
    const remaining = [...start.rest];
    let currentStat: ConfinedFsStat | undefined;
    let hops = 0;
    if (remaining.length === 0) {
      currentStat = cachedLstat(current);
      if (currentStat === undefined) return { kind: "missing" };
      if (currentStat.kind === "symlink") return { kind: "refused" };
      return { kind: "resolved", real: current, stat: currentStat };
    }
    while (remaining.length > 0) {
      const segment = remaining.shift() as string;
      const windowsStyle = /^[a-zA-Z]:/.test(current);
      if (!isSafePathSegment(segment, windowsStyle)) return { kind: "refused" };
      const next = appendSegments(current, [segment]);
      const stat = cachedLstat(next);
      if (stat === undefined) return { kind: "missing" };
      if (stat.kind === "symlink") {
        hops += 1;
        if (hops > MAX_CONFINED_LINK_HOPS) return { kind: "refused" };
        const rawTarget = cachedReadlink(next);
        if (rawTarget === undefined) return { kind: "missing" };
        const target = classifyLinkTarget(rawTarget);
        if (target === undefined) {
          // UNC/device/NT or drive-relative target: reported, never touched.
          const lexical = rawTarget.replace(/\\/g, "/").replace(/\/+$/, "");
          return { kind: "escaped", target: appendSegments(lexical, remaining) };
        }
        let absoluteTarget: string;
        if (/^[a-zA-Z]:\//.test(target)) {
          absoluteTarget = normalizePosixPath(target);
        } else if (target.startsWith("/")) {
          absoluteTarget = normalizePosixPath(windowsStyle ? `${current.slice(0, 2)}${target}` : target);
        } else {
          absoluteTarget = normalizePosixPath(appendSegments(current, [target]));
        }
        const located = locate(absoluteTarget);
        if (located === undefined) {
          return { kind: "escaped", target: appendSegments(absoluteTarget, remaining) };
        }
        current = located.base;
        remaining.unshift(...located.rest);
        currentStat = undefined;
        continue;
      }
      if (remaining.length > 0 && stat.kind !== "directory") return { kind: "missing" };
      current = next;
      currentStat = stat;
    }
    if (currentStat === undefined) {
      // The path ended on a link to a region base; inspect the base itself.
      currentStat = cachedLstat(current);
      if (currentStat === undefined) return { kind: "missing" };
      if (currentStat.kind === "symlink") return { kind: "refused" };
    }
    return { kind: "resolved", real: current, stat: currentStat };
  };

  /** Display path of a disk file for warnings: workspace-relative or the base name. */
  const displayPath = (p: string): string => {
    const normalized = normalizePosixPath(p);
    const rel = relativeUnderAllowedRoot(canonicalPath(normalized));
    if (rel !== undefined) {
      const segments = normalized.split("/");
      return segments.slice(segments.length - rel.split("/").length).join("/");
    }
    return normalized.slice(normalized.lastIndexOf("/") + 1);
  };

  /** A regular disk file inside the policy (requested and real path). */
  const resolveDiskFile = (p: string): { readonly real: string; readonly stat: ConfinedFsStat } | undefined => {
    if (!isAllowedDiskFile(p)) return undefined;
    const key = canonicalPath(p);
    const result = walk(p);
    if (result.kind !== "resolved") return undefined;
    const realKey = canonicalPath(result.real);
    const confined = isInAllowedLibDir(key)
      ? isInAllowedLibDir(realKey)
      : isAllowedDiskFileKey(realKey);
    if (!confined) return undefined;
    if (result.stat.kind !== "file") {
      if (result.stat.kind === "other") {
        warn(`declaration file skipped: ${displayPath(p)} is not a regular file`);
      }
      return undefined;
    }
    if (result.stat.size > maxFileBytes) {
      warn(
        `declaration file skipped: ${displayPath(p)} exceeds the ${String(maxFileBytes)}-byte disk read limit`,
      );
      return undefined;
    }
    return { real: result.real, stat: result.stat };
  };

  /** Real path of a disk directory inside the policy (requested and real path). */
  const resolveDiskDir = (p: string): string | undefined => {
    if (!isAllowedDiskDir(p)) return undefined;
    const key = canonicalPath(p);
    const result = walk(p);
    if (result.kind !== "resolved" || result.stat.kind !== "directory") return undefined;
    const realKey = canonicalPath(result.real);
    const confined = isInAllowedLibDirOrSelf(key)
      ? isInAllowedLibDirOrSelf(realKey)
      : isAllowedDiskDirKey(realKey);
    return confined ? result.real : undefined;
  };

  let diskBytesRead = 0;
  const readDiskFile = (p: string): string | undefined => {
    if (probe === undefined) return undefined;
    const file = resolveDiskFile(p);
    if (file === undefined) return undefined;
    if (diskBytesRead + file.stat.size > maxTotalBytes) {
      warn(
        `declaration reads stopped: the ${String(maxTotalBytes)}-byte total disk read budget of this analysis was used; remaining node_modules declarations were not read`,
      );
      return undefined;
    }
    const read = probe.readText(file.real, file.stat, maxFileBytes);
    if (read.status === "too-large") {
      warn(
        `declaration file skipped: ${displayPath(p)} exceeds the ${String(maxFileBytes)}-byte disk read limit`,
      );
      return undefined;
    }
    if (read.status !== "ok") return undefined;
    diskBytesRead += read.bytes;
    return read.text;
  };

  return {
    probe,
    isAllowedDiskFile,
    isAllowedDiskDir,
    walk,
    resolveDiskFile,
    resolveDiskDir,
    readDiskFile,
  };
}
