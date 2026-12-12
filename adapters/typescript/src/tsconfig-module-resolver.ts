import ts from "typescript";

import {
  buildScopedResolutionOptions,
  findScopedTsConfigForFile,
} from "./tsconfig-options.js";
import {
  canonicalKey,
  normalizePosixAbsolute,
  stripNonRootTrailingSlash,
  type PackageModuleScope,
  type ScopedTsConfig,
  type VirtualAliasResolutionState,
  type WorkspacePackageManifest,
} from "./tsconfig-paths.js";
import {
  matchScopedPathPatterns,
  resolveViaVirtualAlias,
} from "./tsconfig-virtual-alias.js";
import {
  findNearestPackageScope,
  resolvePackageSubpathImport,
  resolveWorkspacePackageModule,
  type ImporterModuleFormat,
} from "./tsconfig-workspace-exports.js";

function inferImporterFormat(
  containingRel: string | undefined,
  moduleScopes: readonly PackageModuleScope[] | undefined,
  scopedOptions: ts.CompilerOptions,
): ImporterModuleFormat {
  if (containingRel !== undefined) {
    const lower = containingRel.toLowerCase();
    if (lower.endsWith(".cts") || lower.endsWith(".cjs")) return "commonjs";
    if (lower.endsWith(".mts") || lower.endsWith(".mjs")) return "module";
    const scope = findNearestPackageScope(moduleScopes, containingRel);
    if (scope?.moduleType !== undefined) return scope.moduleType;
  }
  return scopedOptions.module === ts.ModuleKind.CommonJS ? "commonjs" : "module";
}

/** Cached real-path root keys (workspace roots are few; realpath runs once per root). */
const REAL_ROOT_KEY_CACHE = new Map<string, string | undefined>();
const MAX_REAL_ROOT_KEY_CACHE = 64;

/**
 * Returns `<canonical real root>/` when the root's real path differs from the
 * given root key, or `undefined` when it is the same or cannot be determined.
 */
function realRootKeyWithSlashOf(normalizedRoot: string, rootKeyWithSlash: string): string | undefined {
  if (REAL_ROOT_KEY_CACHE.has(normalizedRoot)) return REAL_ROOT_KEY_CACHE.get(normalizedRoot);
  let result: string | undefined;
  try {
    const real = ts.sys?.realpath?.(normalizedRoot);
    if (typeof real === "string" && real.length > 0 && !real.includes("\0")) {
      const realKey = canonicalKey(stripNonRootTrailingSlash(normalizePosixAbsolute(real)));
      const withSlash = realKey.endsWith("/") ? realKey : `${realKey}/`;
      result = withSlash === rootKeyWithSlash ? undefined : withSlash;
    }
  } catch {
    result = undefined;
  }
  if (REAL_ROOT_KEY_CACHE.size >= MAX_REAL_ROOT_KEY_CACHE) REAL_ROOT_KEY_CACHE.clear();
  REAL_ROOT_KEY_CACHE.set(normalizedRoot, result);
  return result;
}

/**
 * Her `containingFile` için en yakın ata `ScopedTsConfig` ile modül çözer;
 * monorepo workspace paket çözümlemesi, Bundler fallback ve bellek-içi alias
 * eşleşmesiyle uzantısız/alias/workspace importlarını deterministik biçimde
 * `verified` olarak çözümler ve kök dışına kaçışı engeller.
 */
export function resolveScopedModuleName(params: {
  readonly moduleName: string;
  readonly containingFile: string;
  readonly rootPosix: string;
  readonly allowedLibDir?: string;
  readonly programOptions: ts.CompilerOptions;
  readonly configs: readonly ScopedTsConfig[];
  readonly workspacePackages?: ReadonlyMap<string, WorkspacePackageManifest>;
  readonly moduleScopes?: readonly PackageModuleScope[];
  readonly resolutionHost: ts.ModuleResolutionHost;
  readonly entries: ReadonlyMap<
    string,
    { readonly relativePath: string; readonly absolutePath: string }
  >;
  /**
   * Alias fallback work state shared by every resolution of one analysis run
   * (memo + probe budget). Without it each call is still capped per specifier.
   */
  readonly virtualAliasState?: VirtualAliasResolutionState;
}): ts.ResolvedModuleFull | undefined {
  const {
    moduleName,
    containingFile,
    rootPosix,
    allowedLibDir,
    programOptions,
    configs,
    workspacePackages,
    moduleScopes,
    resolutionHost,
    entries,
    virtualAliasState,
  } = params;
  // SEC-10: Null-byte enjeksiyonuna karşı erken red.
  if (moduleName.includes("\0")) return undefined;

  const normalizedRoot = stripNonRootTrailingSlash(normalizePosixAbsolute(rootPosix));
  const normalizedRootWithSlash = normalizedRoot.endsWith("/")
    ? normalizedRoot
    : `${normalizedRoot}/`;
  const rootKey = canonicalKey(normalizedRoot);
  const rootKeyWithSlash = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  const allowedLibKeyWithSlash =
    allowedLibDir === undefined
      ? undefined
      : (() => {
          const libKey = canonicalKey(allowedLibDir);
          return libKey.endsWith("/") ? libKey : `${libKey}/`;
        })();

  // TypeScript realpaths resolved files, so a root given by an alias of its real
  // path (for example a Windows 8.3 short name such as C:\Users\RUNNER~1\...)
  // must also accept files under the real root; otherwise every node_modules
  // import of such a workspace becomes a false TS2307.
  const realRootKeyWithSlash = realRootKeyWithSlashOf(normalizedRoot, rootKeyWithSlash);

  // SEC-03: Çözümlenen dosya mutlaka workspace kökü veya TS lib dizini içinde kalmalıdır.
  const isAllowedResolved = (
    resolved: ts.ResolvedModuleFull | undefined,
  ): ts.ResolvedModuleFull | undefined => {
    if (resolved === undefined) return undefined;
    const resolvedKey = canonicalKey(resolved.resolvedFileName);
    if (resolvedKey.startsWith(rootKeyWithSlash)) return resolved;
    if (realRootKeyWithSlash !== undefined && resolvedKey.startsWith(realRootKeyWithSlash)) {
      return resolved;
    }
    if (
      allowedLibKeyWithSlash !== undefined &&
      resolvedKey.startsWith(allowedLibKeyWithSlash)
    ) {
      return resolved;
    }
    return undefined;
  };

  const normalizedContaining = normalizePosixAbsolute(containingFile);
  const containingKey = canonicalKey(normalizedContaining);
  const containingEntry = entries.get(containingKey);
  const containingRel =
    containingEntry !== undefined
      ? containingEntry.relativePath
      : containingKey.startsWith(rootKeyWithSlash)
        ? normalizedContaining.slice(normalizedRootWithSlash.length)
        : undefined;

  const scopedConfig =
    containingRel !== undefined && configs.length > 0
      ? findScopedTsConfigForFile(configs, containingRel)
      : undefined;
  const scopedOptions = buildScopedResolutionOptions(
    programOptions,
    scopedConfig,
  );
  const importerFormat = inferImporterFormat(containingRel, moduleScopes, scopedOptions);

  // Node.js / TypeScript package.json `"imports"` (`#subpath`) in nearest package scope.
  if (
    moduleName.startsWith("#") &&
    containingRel !== undefined &&
    moduleScopes !== undefined &&
    moduleScopes.length > 0
  ) {
    const subpathResolved = isAllowedResolved(
      resolvePackageSubpathImport({
        moduleName,
        containingRel,
        rootPosix: normalizedRoot,
        rootKeyWithSlash,
        moduleScopes,
        ...(workspacePackages === undefined ? {} : { workspacePackages }),
        entries,
        importerFormat,
      }),
    );
    if (subpathResolved !== undefined) return subpathResolved;
  }

  // Respect explicit tsconfig.json `paths` aliases before workspace package map.
  const hasExplicitTsconfigPathMatch =
    scopedConfig?.paths !== undefined &&
    matchScopedPathPatterns(moduleName, scopedConfig.paths).length > 0;

  if (
    !hasExplicitTsconfigPathMatch &&
    workspacePackages !== undefined &&
    workspacePackages.size > 0
  ) {
    const workspaceResolved = isAllowedResolved(
      resolveWorkspacePackageModule({
        moduleName,
        rootPosix: normalizedRoot,
        rootKeyWithSlash,
        workspacePackages,
        entries,
        importerFormat,
      }),
    );
    if (workspaceResolved !== undefined) return workspaceResolved;
  }

  const primary = isAllowedResolved(
    ts.resolveModuleName(
      moduleName,
      containingFile,
      scopedOptions,
      resolutionHost,
    ).resolvedModule,
  );
  if (primary !== undefined) return primary;

  if (scopedOptions.moduleResolution !== ts.ModuleResolutionKind.Bundler) {
    const bundlerOptions: ts.CompilerOptions = {
      ...scopedOptions,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    };
    const bundlerResolved = isAllowedResolved(
      ts.resolveModuleName(
        moduleName,
        containingFile,
        bundlerOptions,
        resolutionHost,
      ).resolvedModule,
    );
    if (bundlerResolved !== undefined) return bundlerResolved;
  }

  if (scopedConfig !== undefined) {
    const virtualAlias = resolveViaVirtualAlias(
      moduleName,
      scopedConfig,
      entries,
      rootKeyWithSlash,
      virtualAliasState,
    );
    if (virtualAlias !== undefined) return virtualAlias;
  }

  if (
    hasExplicitTsconfigPathMatch &&
    workspacePackages !== undefined &&
    workspacePackages.size > 0
  ) {
    return isAllowedResolved(
      resolveWorkspacePackageModule({
        moduleName,
        rootPosix: normalizedRoot,
        rootKeyWithSlash,
        workspacePackages,
        entries,
        importerFormat,
      }),
    );
  }

  return undefined;
}
