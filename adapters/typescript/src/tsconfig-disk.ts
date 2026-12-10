import {
  canonicalKey,
  hasForbiddenDiskSegment,
  isUncOrDevicePath,
  MAX_DISK_SCAN_DIRS,
  MAX_TSCONFIG_BYTES,
  MAX_WORKSPACE_DIR_LISTINGS,
  normalizePosixAbsolute,
  relativeDirPrefix,
  segmentDepth,
  stripNonRootTrailingSlash,
  stripWindowsExtendedPrefix,
  toPosix,
  validateRelativeConfigPath,
  type NodeFsMinimal,
  type NodeFsStatMinimal,
  type TextDecoderMinimal,
} from "./tsconfig-paths.js";

const WORKSPACE_SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "obj",
  "bin",
]);

function getNodeFs(): NodeFsMinimal | undefined {
  const proc = (
    globalThis as {
      readonly process?: {
        readonly getBuiltinModule?: (id: string) => unknown;
      };
    }
  ).process;
  const mod = proc?.getBuiltinModule?.("node:fs");
  if (
    typeof mod === "object" &&
    mod !== null &&
    typeof (mod as Partial<NodeFsMinimal>).lstatSync === "function" &&
    typeof (mod as Partial<NodeFsMinimal>).realpathSync === "function" &&
    typeof (mod as Partial<NodeFsMinimal>).openSync === "function" &&
    typeof (mod as Partial<NodeFsMinimal>).fstatSync === "function" &&
    typeof (mod as Partial<NodeFsMinimal>).readSync === "function" &&
    typeof (mod as Partial<NodeFsMinimal>).closeSync === "function"
  ) {
    return mod as NodeFsMinimal;
  }
  return undefined;
}

function decodeUtf8(bytes: Uint8Array): string {
  const DecoderCtor = (
    globalThis as {
      readonly TextDecoder?: new (label?: string) => TextDecoderMinimal;
    }
  ).TextDecoder;
  if (typeof DecoderCtor === "function") {
    return new DecoderCtor("utf-8").decode(bytes);
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i] ?? 0);
  }
  return out;
}

function readBoundedTextFromFd(
  nodeFs: NodeFsMinimal,
  targetPath: string,
  leafStat: NodeFsStatMinimal,
  relPath: string,
  addWarning: (msg: string) => void,
): string | undefined {
  const openFlags =
    (nodeFs.constants?.O_RDONLY ?? 0) | (nodeFs.constants?.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = nodeFs.openSync(targetPath, openFlags);
  } catch {
    return undefined;
  }
  try {
    const fdStat = nodeFs.fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) return undefined;
    if (fdStat.size > MAX_TSCONFIG_BYTES) {
      addWarning(`config file exceeds the 256 KB limit: ${relPath}`);
      return undefined;
    }
    if (
      leafStat.ino !== 0n &&
      (fdStat.ino !== leafStat.ino || fdStat.dev !== leafStat.dev)
    ) {
      addWarning(`config file changed while being read (TOCTOU): ${relPath}`);
      return undefined;
    }
    const buf = new Uint8Array(MAX_TSCONFIG_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const bytesRead = nodeFs.readSync(
        fd,
        buf,
        totalRead,
        buf.length - totalRead,
        null,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > MAX_TSCONFIG_BYTES) {
      addWarning(`config file exceeds the 256 KB limit after reading: ${relPath}`);
      return undefined;
    }
    return decodeUtf8(buf.subarray(0, totalRead));
  } catch {
    return undefined;
  } finally {
    try {
      nodeFs.closeSync(fd);
    } catch {
      // Kapatma hatası yutulur.
    }
  }
}

export function createDiskConfigReader(
  rootDirOnDisk: string,
  addWarning: (msg: string) => void,
): ((relativePath: string) => string | undefined) | undefined {
  if (isUncOrDevicePath(rootDirOnDisk) || rootDirOnDisk.includes("\0")) {
    addWarning(`disk read refused for a UNC/device rootDir`);
    return undefined;
  }
  const nodeFs = getNodeFs();
  if (nodeFs === undefined) return undefined;

  let rootStat: NodeFsStatMinimal;
  try {
    rootStat = nodeFs.lstatSync(rootDirOnDisk, { bigint: true });
  } catch {
    return undefined;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    addWarning(`skipped disk config read: rootDir is a symlink or not a directory`);
    return undefined;
  }

  let rawRealRoot: string;
  try {
    rawRealRoot = nodeFs.realpathSync(rootDirOnDisk);
  } catch {
    return undefined;
  }
  if (isUncOrDevicePath(rawRealRoot)) {
    addWarning(`disk read refused for a UNC/device rootDir`);
    return undefined;
  }
  const realRootPosix = stripNonRootTrailingSlash(
    normalizePosixAbsolute(rawRealRoot),
  );
  const realRootKey = canonicalKey(realRootPosix);
  const rootPrefixWithSlash = realRootKey.endsWith("/") ? realRootKey : `${realRootKey}/`;
  const cleanRootNative = stripNonRootTrailingSlash(
    toPosix(stripWindowsExtendedPrefix(rootDirOnDisk)),
  );

  return (rawRelPath: string): string | undefined => {
    const relPath = validateRelativeConfigPath(rawRelPath);
    if (relPath === undefined) return undefined;
    // Only `.json` files, and the presence of the three Mocha configs the worker does not parse (`.mocharc.yaml`, `.mocharc.yml`, `.mocharc.jsonc`).
    if (!relPath.toLowerCase().endsWith(".json") && !/(?:^|\/)\.mocharc\.(?:ya?ml|jsonc)$/.test(relPath)) return undefined;
    if (hasForbiddenDiskSegment(relPath)) {
      addWarning(`rejected config path with a forbidden segment: ${relPath}`);
      return undefined;
    }

    const segments = relPath.split("/");
    let currentPath = cleanRootNative;
    let leafStat: NodeFsStatMinimal | undefined;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg === undefined) return undefined;
      currentPath = currentPath.endsWith("/")
        ? `${currentPath}${seg}`
        : `${currentPath}/${seg}`;
      let stat: NodeFsStatMinimal;
      try {
        stat = nodeFs.lstatSync(currentPath, { bigint: true });
      } catch {
        return undefined;
      }
      if (stat.isSymbolicLink()) {
        addWarning(`rejected symlinked config file (CWE-59): ${relPath}`);
        return undefined;
      }
      const isLast = i === segments.length - 1;
      if (!isLast) {
        if (!stat.isDirectory()) return undefined;
      } else {
        if (!stat.isFile()) return undefined;
        if (stat.size > MAX_TSCONFIG_BYTES) {
          addWarning(`config file exceeds the 256 KB limit: ${relPath}`);
          return undefined;
        }
        leafStat = stat;
      }
    }
    if (leafStat === undefined) return undefined;

    let realTargetRaw: string;
    try {
      realTargetRaw = nodeFs.realpathSync(currentPath);
    } catch {
      return undefined;
    }
    const realTargetKey = canonicalKey(realTargetRaw);
    if (!realTargetKey.startsWith(rootPrefixWithSlash)) {
      addWarning(`rejected config file that resolves outside the root (CWE-59): ${relPath}`);
      return undefined;
    }

    return readBoundedTextFromFd(
      nodeFs,
      realTargetRaw,
      leafStat,
      relPath,
      addWarning,
    );
  };
}

export function collectCandidateDiskDirs(
  sourceRelativePaths?: readonly string[],
): string[] {
  const dirs = new Set<string>([""]);
  if (sourceRelativePaths !== undefined) {
    const sortedSources = [...sourceRelativePaths].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const rel of sortedSources) {
      const valid = validateRelativeConfigPath(rel);
      if (valid === undefined) continue;
      let dir = relativeDirPrefix(valid);
      while (dir.length > 0) {
        dirs.add(dir);
        dir = relativeDirPrefix(dir);
      }
    }
  }
  // Sığ monorepo kökleri derin alt dizinlerin gerisinde kesilmesin diye
  // önce derinlik artan, eşitlikte sözlük sırasıyla sıralanır.
  return [...dirs]
    .sort((a, b) => {
      const depthDiff = segmentDepth(a) - segmentDepth(b);
      if (depthDiff !== 0) return depthDiff;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .slice(0, MAX_DISK_SCAN_DIRS);
}

function isSkippedWorkspaceScanDir(name: string): boolean {
  if (name.length === 0 || name.startsWith(".")) return true;
  return WORKSPACE_SKIP_DIRS.has(name.toLowerCase());
}

/**
 * Root-confined directory scanner of one discovery run. Each directory is
 * listed at most once (results are memoized) and at most
 * `MAX_WORKSPACE_DIR_LISTINGS` distinct directories are listed; past that
 * budget a listing returns no children and one warning is recorded.
 */
export function createConfinedDirScanner(
  rootDirOnDisk: string,
  addWarning: (message: string) => void,
): {
  readonly listSafeChildDirs: (dirRel: string) => readonly string[];
} | undefined {
  if (isUncOrDevicePath(rootDirOnDisk) || rootDirOnDisk.includes("\0")) {
    return undefined;
  }
  const nodeFs = getNodeFs();
  if (nodeFs === undefined || typeof nodeFs.readdirSync !== "function") {
    return undefined;
  }

  let rootStat: NodeFsStatMinimal;
  try {
    rootStat = nodeFs.lstatSync(rootDirOnDisk, { bigint: true });
  } catch {
    return undefined;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return undefined;
  }

  let rawRealRoot: string;
  try {
    rawRealRoot = nodeFs.realpathSync(rootDirOnDisk);
  } catch {
    return undefined;
  }
  if (isUncOrDevicePath(rawRealRoot)) {
    return undefined;
  }
  const realRootPosix = stripNonRootTrailingSlash(
    normalizePosixAbsolute(rawRealRoot),
  );
  const realRootKey = canonicalKey(realRootPosix);
  const realRootPrefixWithSlash = realRootKey.endsWith("/")
    ? realRootKey
    : `${realRootKey}/`;
  const cleanRootNative = stripNonRootTrailingSlash(
    toPosix(stripWindowsExtendedPrefix(rootDirOnDisk)),
  );
  const readdirSync = nodeFs.readdirSync.bind(nodeFs);
  const listings = new Map<string, readonly string[]>();

  const listSafeChildDirsUncached = (dirRel: string): string[] => {
    const absDir =
      dirRel === ""
        ? cleanRootNative
        : cleanRootNative.endsWith("/")
          ? `${cleanRootNative}${dirRel}`
          : `${cleanRootNative}/${dirRel}`;
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch {
      return [];
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const safeChildren: string[] = [];
    for (const name of names) {
      if (name.includes("\0") || name === "." || name === "..") continue;
      if (isSkippedWorkspaceScanDir(name)) continue;
      const childAbs = absDir.endsWith("/") ? `${absDir}${name}` : `${absDir}/${name}`;
      let stat: NodeFsStatMinimal;
      try {
        stat = nodeFs.lstatSync(childAbs, { bigint: true });
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      let realChild: string;
      try {
        realChild = nodeFs.realpathSync(childAbs);
      } catch {
        continue;
      }
      if (!canonicalKey(realChild).startsWith(realRootPrefixWithSlash)) {
        continue;
      }
      safeChildren.push(name);
    }
    return safeChildren;
  };

  return {
    listSafeChildDirs(dirRel: string): readonly string[] {
      const listed = listings.get(dirRel);
      if (listed !== undefined) return listed;
      if (listings.size >= MAX_WORKSPACE_DIR_LISTINGS) {
        addWarning(
          `workspace package scan stopped after ${String(MAX_WORKSPACE_DIR_LISTINGS)} directory listings; remaining directories were not scanned`,
        );
        return [];
      }
      const safeChildren = listSafeChildDirsUncached(dirRel);
      listings.set(dirRel, safeChildren);
      return safeChildren;
    },
  };
}
