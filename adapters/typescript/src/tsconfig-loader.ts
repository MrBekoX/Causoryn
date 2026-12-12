import ts from "typescript";

import { utf8Encode } from "@causoryn/domain";

import type { TsAdapterSourceFile } from "./types.js";
import { expandConfigDirOptions } from "./tsconfig-configdir.js";
import { collectCandidateDiskDirs, createDiskConfigReader } from "./tsconfig-disk.js";
import {
  extractSafeCompilerOptions,
  mergeSafeOptions,
  sanitizePathsWithinRoot,
} from "./tsconfig-options.js";
import {
  canonicalRelKey,
  checkPrototypeInjection,
  isAbsoluteOrUnsafeExtendsSpec,
  isActiveProjectConfigFile,
  isPlainRecord,
  isRelativeExtendsSpec,
  isTsConfigBasename,
  MAX_EXTENDS_DEPTH,
  MAX_EXTENDS_ENTRIES,
  MAX_SCOPED_CONFIGS,
  MAX_TOTAL_RESOLVE_VISITS,
  MAX_TSCONFIG_BYTES,
  MAX_TSCONFIG_WARNINGS,
  normalizePosixAbsolute,
  ownProperty,
  relativeDirPrefix,
  resolveRelativeWithinRoot,
  segmentDepth,
  stripNonRootTrailingSlash,
  validateRelativeConfigPath,
  type LoadedTsConfigs,
  type PartialSafeOptions,
  type RawConfigEntry,
  type ScopedTsConfig,
} from "./tsconfig-paths.js";

/**
 * Salt-okunur, güvenli `tsconfig.json` / `jsconfig.json` yükleyicisi (v0.2.3).
 *
 * Güvenlik sözleşmesi (ADR-008, CWE-59, CWE-22, prototype-pollution, DoS koruması):
 * - Birincil kaynak: `input.configFiles` (WorkspaceAccessPolicy'den geçmiş,
 *   bellek-içi, %100 deterministik).
 * - Disk fallback (yalnızca `configFiles === undefined` ve `rootDirOnDisk`
 *   verildiğinde): `lstatSync` ile yol zincirindeki tüm symlink'ler ve
 *   `.git`/`.env*` segmentleri reddedilir, yalnızca `.json` dosyaları kabul
 *   edilir, `realpathSync` ile `rootDirOnDisk` sarmalaması doğrulanır,
 *   `openSync(O_RDONLY | O_NOFOLLOW)` + `fstatSync` (`dev`/`ino` + boyut) +
 *   sınırlı `readSync` (≤ 256 KB + 1) ile TOCTOU-güvenli okunur; hiçbir dosya
 *   yazılmaz.
 * - Ayrıştırma yalnızca resmi `ts.parseConfigFileTextToJson` ile yapılır
 *   (JSONC yorumları ve trailing comma destekli; eval / plugin çalıştırma YOK).
 * - Yalnızca güvenli compilerOptions alanları çıkarılır (`baseUrl`, `paths`,
 *   `jsx`, `moduleResolution`, `module`, `target`, `experimentalDecorators`,
 *   `verbatimModuleSyntax`). `__proto__`, `constructor`, `prototype` anahtarları
 *   reddedilir; `paths` Map + null-prototype nesnede tutulur (en fazla 200 girdi).
 * - `extends` zinciri kesinlikle `rootDir` içinde tutulur: dosya başına en fazla
 *   16 `extends`, derinlik ≤ 5, döngü tespiti, parsed + resolved memoization,
 *   global 128 ziyaret bütçesi (elmas DAG DoS koruması) ve 100 uyarı tavanı.
 */

export {
  MAX_EXTENDS_DEPTH,
  MAX_EXTENDS_ENTRIES,
  MAX_PACKAGE_JSON_BYTES,
  MAX_PATHS_ENTRIES,
  MAX_SCOPED_CONFIGS,
  MAX_TOTAL_RESOLVE_VISITS,
  MAX_TSCONFIG_BYTES,
  MAX_TSCONFIG_WARNINGS,
  MAX_VIRTUAL_ALIAS_PROBES_PER_RUN,
  MAX_VIRTUAL_ALIAS_PROBES_PER_SPECIFIER,
  MAX_WORKSPACE_DIR_LISTINGS,
  MAX_WORKSPACE_MANIFESTS,
  MAX_WORKSPACE_PATTERNS,
  MAX_WORKSPACE_SCAN_DEPTH,
  type LoadedPackageModuleScopes,
  type LoadedTsConfigs,
  type LoadedWorkspacePackages,
  type PackageModuleScope,
  type ScopedTsConfig,
  type VirtualAliasResolutionState,
  type WorkspacePackageManifest,
} from "./tsconfig-paths.js";

export {
  buildProgramCompilerOptions,
  buildScopedResolutionOptions,
  findScopedTsConfigForFile,
  toCompilerPathsObject,
} from "./tsconfig-options.js";

export {
  createVirtualAliasResolutionState,
  expandCandidatePaths,
} from "./tsconfig-virtual-alias.js";

export { loadWorkspacePackages } from "./tsconfig-workspace-packages.js";
export { loadPackageModuleScopes } from "./tsconfig-module-scopes.js";
export { resolveScopedModuleName } from "./tsconfig-module-resolver.js";

interface ResolveOutcome {
  readonly options: PartialSafeOptions | undefined;
  readonly globallyCacheable: boolean;
}

/**
 * Workspace içindeki `tsconfig.json` / `jsconfig.json` dosyalarını güvenli ve
 * deterministik biçimde yükler, `extends` zincirlerini kök içinde çözümler ve
 * en derin dizin önde olacak şekilde sıralı `ScopedTsConfig[]` döndürür.
 */
export function loadWorkspaceTsConfigs(
  rootPosix: string,
  configFiles?: readonly TsAdapterSourceFile[],
  rootDirOnDisk?: string,
  sourceRelativePaths?: readonly string[],
): LoadedTsConfigs {
  const normalizedRoot = stripNonRootTrailingSlash(normalizePosixAbsolute(rootPosix));
  const warnings: string[] = [];
  const warningSeen = new Set<string>();
  const addWarning = (message: string): void => {
    if (warnings.length >= MAX_TSCONFIG_WARNINGS) return;
    if (warningSeen.has(message)) return;
    warningSeen.add(message);
    warnings.push(message);
  };

  const rawByCanonRel = new Map<string, RawConfigEntry>();
  let readDiskConfigSafe: ((relPath: string) => string | undefined) | undefined;

  if (configFiles !== undefined) {
    const sortedInputs = [...configFiles].sort((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
    );
    for (const file of sortedInputs) {
      const validRel = validateRelativeConfigPath(file.relativePath);
      if (validRel === undefined) {
        addWarning(`ignored invalid tsconfig path: ${file.relativePath}`);
        continue;
      }
      if (utf8Encode(file.content).byteLength > MAX_TSCONFIG_BYTES) {
        addWarning(`tsconfig exceeds the 256 KB limit: ${validRel}`);
        continue;
      }
      const key = canonicalRelKey(validRel);
      if (!rawByCanonRel.has(key)) {
        rawByCanonRel.set(key, { relativePath: validRel, content: file.content });
      }
    }
  } else if (rootDirOnDisk !== undefined) {
    readDiskConfigSafe = createDiskConfigReader(rootDirOnDisk, addWarning);
    if (readDiskConfigSafe !== undefined) {
      const candidateDirs = collectCandidateDiskDirs(sourceRelativePaths);
      for (const dir of candidateDirs) {
        for (const fileName of ["tsconfig.json", "jsconfig.json"]) {
          const relPath = dir === "" ? fileName : `${dir}/${fileName}`;
          const content = readDiskConfigSafe(relPath);
          if (content !== undefined) {
            rawByCanonRel.set(canonicalRelKey(relPath), {
              relativePath: relPath,
              content,
            });
          }
        }
      }
    }
  }

  const getRawConfig = (relPath: string): RawConfigEntry | undefined => {
    const key = canonicalRelKey(relPath);
    const existing = rawByCanonRel.get(key);
    if (existing !== undefined) return existing;
    if (readDiskConfigSafe === undefined) return undefined;
    const diskContent = readDiskConfigSafe(relPath);
    if (diskContent === undefined) return undefined;
    const loaded: RawConfigEntry = { relativePath: relPath, content: diskContent };
    rawByCanonRel.set(key, loaded);
    return loaded;
  };

  // SEC-02: JSONC parse + çözümlenmiş options memoization ve global ziyaret bütçesi.
  const parsedCache = new Map<string, Record<string, unknown> | null>();
  const resolvedGlobalCache = new Map<string, PartialSafeOptions | null>();
  const resolvedDepthCache = new Map<string, PartialSafeOptions | null>();
  let totalVisits = 0;

  const getParsedConfig = (
    entry: RawConfigEntry,
    canonRel: string,
  ): Record<string, unknown> | undefined => {
    if (parsedCache.has(canonRel)) {
      return parsedCache.get(canonRel) ?? undefined;
    }
    const parsed = ts.parseConfigFileTextToJson(entry.relativePath, entry.content);
    if (parsed.error !== undefined || !isPlainRecord(parsed.config)) {
      addWarning(`ignored invalid tsconfig JSONC: ${entry.relativePath}`);
      parsedCache.set(canonRel, null);
      return undefined;
    }
    checkPrototypeInjection(parsed.config, entry.relativePath, addWarning);
    parsedCache.set(canonRel, parsed.config);
    return parsed.config;
  };

  const resolveConfigOptions = (
    entry: RawConfigEntry,
    depth: number,
    visited: ReadonlySet<string>,
  ): ResolveOutcome => {
    if (depth > MAX_EXTENDS_DEPTH) {
      addWarning(
        `tsconfig extends depth limit (${String(MAX_EXTENDS_DEPTH)}) exceeded: ${entry.relativePath}`,
      );
      return { options: undefined, globallyCacheable: false };
    }
    const canonRel = canonicalRelKey(entry.relativePath);
    if (visited.has(canonRel)) {
      addWarning(
        `circular tsconfig extends chain detected: ${entry.relativePath}`,
      );
      return { options: undefined, globallyCacheable: false };
    }

    if (resolvedGlobalCache.has(canonRel)) {
      return {
        options: resolvedGlobalCache.get(canonRel) ?? undefined,
        globallyCacheable: true,
      };
    }
    const depthKey = `${canonRel}@${String(depth)}`;
    if (resolvedDepthCache.has(depthKey)) {
      return {
        options: resolvedDepthCache.get(depthKey) ?? undefined,
        globallyCacheable: false,
      };
    }

    if (totalVisits >= MAX_TOTAL_RESOLVE_VISITS) {
      addWarning(
        `tsconfig extends visit budget (${String(MAX_TOTAL_RESOLVE_VISITS)}) exceeded; the remaining chain was cut`,
      );
      return { options: undefined, globallyCacheable: false };
    }
    totalVisits += 1;

    const parsedConfig = getParsedConfig(entry, canonRel);
    if (parsedConfig === undefined) {
      resolvedGlobalCache.set(canonRel, null);
      return { options: undefined, globallyCacheable: true };
    }

    const dirPrefix = relativeDirPrefix(entry.relativePath);
    let accumulated: PartialSafeOptions = {};
    let globallyCacheable = true;

    const rawExtends = ownProperty(parsedConfig, "extends");
    const extendsList: string[] = [];
    if (typeof rawExtends === "string") {
      extendsList.push(rawExtends);
    } else if (Array.isArray(rawExtends)) {
      for (const item of rawExtends) {
        if (typeof item !== "string") continue;
        if (extendsList.length >= MAX_EXTENDS_ENTRIES) {
          addWarning(
            `tsconfig extends entry limit (${String(MAX_EXTENDS_ENTRIES)}) exceeded: ${entry.relativePath}`,
          );
          break;
        }
        extendsList.push(item);
      }
    }

    if (extendsList.length > 0) {
      const nextVisited = new Set(visited);
      nextVisited.add(canonRel);
      for (const rawSpec of extendsList) {
        const spec = rawSpec.trim();
        if (spec.length === 0) continue;
        if (isAbsoluteOrUnsafeExtendsSpec(spec)) {
          addWarning(
            `rejected absolute/unsafe tsconfig extends: ${entry.relativePath} -> ${spec}`,
          );
          continue;
        }
        if (!isRelativeExtendsSpec(spec)) {
          // Çıplak node_modules paket extends zarifçe atlanır.
          continue;
        }
        const resolved = resolveRelativeWithinRoot(dirPrefix, spec);
        if (!resolved.ok) {
          addWarning(
            `rejected tsconfig extends that escapes the root: ${entry.relativePath} -> ${spec}`,
          );
          continue;
        }
        // Yalnızca .json adayları yoklanır (SEC-06); boş göreli yol kök `tsconfig.json`'dur.
        const candidatePaths: string[] =
          resolved.relativePath === ""
            ? ["tsconfig.json"]
            : resolved.relativePath.toLowerCase().endsWith(".json")
              ? [resolved.relativePath]
              : [
                  `${resolved.relativePath}.json`,
                  `${resolved.relativePath}/tsconfig.json`,
                ];
        let parentEntry: RawConfigEntry | undefined;
        for (const candidate of candidatePaths) {
          if (candidate.length === 0) continue;
          parentEntry = getRawConfig(candidate);
          if (parentEntry !== undefined) break;
        }
        if (parentEntry === undefined) {
          addWarning(
            `tsconfig extends target not found: ${entry.relativePath} -> ${spec}`,
          );
          continue;
        }
        const parentOutcome = resolveConfigOptions(
          parentEntry,
          depth + 1,
          nextVisited,
        );
        if (!parentOutcome.globallyCacheable) {
          globallyCacheable = false;
        }
        if (parentOutcome.options !== undefined) {
          accumulated = mergeSafeOptions(accumulated, parentOutcome.options);
        }
      }
    }

    const ownOpts = extractSafeCompilerOptions(
      entry.relativePath,
      dirPrefix,
      normalizedRoot,
      ownProperty(parsedConfig, "compilerOptions"),
      addWarning,
    );
    const merged = mergeSafeOptions(accumulated, ownOpts);
    if (globallyCacheable) {
      resolvedGlobalCache.set(canonRel, merged);
    } else {
      resolvedDepthCache.set(depthKey, merged);
    }
    return { options: merged, globallyCacheable };
  };

  const sortedActiveEntries = [...rawByCanonRel.values()]
    .filter((entry) => isActiveProjectConfigFile(entry.relativePath))
    .sort((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
    );
  const activeEntries = sortedActiveEntries.slice(0, MAX_SCOPED_CONFIGS);
  if (sortedActiveEntries.length > MAX_SCOPED_CONFIGS) {
    addWarning(
      `active tsconfig/jsconfig limit (${String(MAX_SCOPED_CONFIGS)}) exceeded; remaining configs were dropped`,
    );
  }

  const scopedConfigs: ScopedTsConfig[] = [];
  for (const entry of activeEntries) {
    const outcome = resolveConfigOptions(entry, 0, new Set<string>());
    if (outcome.options === undefined) continue;
    const dirPrefix = relativeDirPrefix(entry.relativePath);
    const expanded = expandConfigDirOptions(
      entry.relativePath,
      dirPrefix,
      normalizedRoot,
      outcome.options,
      addWarning,
    );
    const resolved = sanitizePathsWithinRoot(
      entry.relativePath,
      normalizedRoot,
      expanded,
      addWarning,
    );
    const scoped: ScopedTsConfig = {
      dirPrefix,
      configRelativePath: entry.relativePath,
      ...(resolved.baseUrl === undefined ? {} : { baseUrl: resolved.baseUrl }),
      ...(resolved.paths === undefined ? {} : { paths: resolved.paths }),
      ...(resolved.pathsBasePath === undefined
        ? {}
        : { pathsBasePath: resolved.pathsBasePath }),
      ...(resolved.jsx === undefined ? {} : { jsx: resolved.jsx }),
      ...(resolved.moduleResolution === undefined
        ? {}
        : { moduleResolution: resolved.moduleResolution }),
      ...(resolved.module === undefined ? {} : { module: resolved.module }),
      ...(resolved.target === undefined ? {} : { target: resolved.target }),
      ...(resolved.experimentalDecorators === undefined
        ? {}
        : { experimentalDecorators: resolved.experimentalDecorators }),
      ...(resolved.verbatimModuleSyntax === undefined
        ? {}
        : { verbatimModuleSyntax: resolved.verbatimModuleSyntax }),
    };
    scopedConfigs.push(scoped);
  }

  // En derin dizin öneki önce; aynı dizinde tsconfig.json > jsconfig.json;
  // eşitlikte sözlük sırası (100% deterministik).
  scopedConfigs.sort((a, b) => {
    const depthDiff = segmentDepth(b.dirPrefix) - segmentDepth(a.dirPrefix);
    if (depthDiff !== 0) return depthDiff;
    const lenDiff = b.dirPrefix.length - a.dirPrefix.length;
    if (lenDiff !== 0) return lenDiff;
    const aIsTs = isTsConfigBasename(a.configRelativePath) ? 0 : 1;
    const bIsTs = isTsConfigBasename(b.configRelativePath) ? 0 : 1;
    if (aIsTs !== bIsTs) return aIsTs - bIsTs;
    return a.configRelativePath < b.configRelativePath
      ? -1
      : a.configRelativePath > b.configRelativePath
        ? 1
        : 0;
  });

  return { configs: scopedConfigs, warnings };
}
