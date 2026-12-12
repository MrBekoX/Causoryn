import ts from "typescript";

import { isConfigDirTemplate } from "./tsconfig-configdir.js";
import {
  canonicalRelKey,
  checkPrototypeInjection,
  FORBIDDEN_KEYS,
  isPlainRecord,
  joinPosixAbs,
  MAX_PATHS_ENTRIES,
  MAX_PATH_TARGETS_PER_PATTERN,
  normalizePosixAbsolute,
  ownProperty,
  resolveRelativeWithinRoot,
  stripNonRootTrailingSlash,
  toPosix,
  type PartialSafeOptions,
  type ScopedTsConfig,
} from "./tsconfig-paths.js";

function parseJsxOption(value: unknown): ts.JsxEmit | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "preserve":
      return ts.JsxEmit.Preserve;
    case "react":
      return ts.JsxEmit.React;
    case "react-native":
      return ts.JsxEmit.ReactNative;
    case "react-jsx":
      return ts.JsxEmit.ReactJSX;
    case "react-jsxdev":
      return ts.JsxEmit.ReactJSXDev;
    default:
      return undefined;
  }
}

function parseModuleResolutionOption(
  value: unknown,
): ts.ModuleResolutionKind | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "bundler":
      return ts.ModuleResolutionKind.Bundler;
    case "nodenext":
      return ts.ModuleResolutionKind.NodeNext;
    case "node16":
      return ts.ModuleResolutionKind.Node16;
    case "node":
    case "node10":
      return ts.ModuleResolutionKind.Node10;
    case "classic":
      return ts.ModuleResolutionKind.Classic;
    default:
      return undefined;
  }
}

function parseModuleOption(value: unknown): ts.ModuleKind | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "esnext":
      return ts.ModuleKind.ESNext;
    case "es2022":
      return ts.ModuleKind.ES2022;
    case "es2020":
      return ts.ModuleKind.ES2020;
    case "es2015":
    case "es6":
      return ts.ModuleKind.ES2015;
    case "nodenext":
      return ts.ModuleKind.NodeNext;
    case "node20":
      return ts.ModuleKind.Node20;
    case "node18":
      return ts.ModuleKind.Node18;
    case "node16":
      return ts.ModuleKind.Node16;
    case "commonjs":
      return ts.ModuleKind.CommonJS;
    case "preserve":
      return ts.ModuleKind.Preserve;
    default:
      return undefined;
  }
}

function parseTargetOption(value: unknown): ts.ScriptTarget | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "esnext":
      return ts.ScriptTarget.ESNext;
    case "es2024":
      return ts.ScriptTarget.ES2024;
    case "es2023":
      return ts.ScriptTarget.ES2023;
    case "es2022":
      return ts.ScriptTarget.ES2022;
    case "es2021":
      return ts.ScriptTarget.ES2021;
    case "es2020":
      return ts.ScriptTarget.ES2020;
    case "es2019":
      return ts.ScriptTarget.ES2019;
    case "es2018":
      return ts.ScriptTarget.ES2018;
    case "es2017":
      return ts.ScriptTarget.ES2017;
    case "es2016":
      return ts.ScriptTarget.ES2016;
    case "es2015":
    case "es6":
      return ts.ScriptTarget.ES2015;
    case "es5":
      return ts.ScriptTarget.ES5;
    default:
      return undefined;
  }
}

export function extractSafeCompilerOptions(
  configRelativePath: string,
  dirPrefix: string,
  rootPosix: string,
  rawCompilerOptions: unknown,
  addWarning: (msg: string) => void,
): PartialSafeOptions {
  if (!isPlainRecord(rawCompilerOptions)) return {};
  checkPrototypeInjection(rawCompilerOptions, `${configRelativePath} compilerOptions`, addWarning);

  const out: PartialSafeOptions = {};

  const rawBaseUrl = ownProperty(rawCompilerOptions, "baseUrl");
  if (typeof rawBaseUrl === "string" && rawBaseUrl.trim().length > 0) {
    const trimmedBase = rawBaseUrl.trim();
    if (isConfigDirTemplate(trimmedBase)) {
      out.baseUrlTemplate = trimmedBase;
    } else {
      const resolvedBase = resolveRelativeWithinRoot(dirPrefix, trimmedBase);
      if (resolvedBase.ok) {
        out.baseUrl = joinPosixAbs(rootPosix, resolvedBase.relativePath);
      } else {
        addWarning(
          `rejected tsconfig baseUrl that escapes the root: ${configRelativePath} -> ${rawBaseUrl}`,
        );
      }
    }
  }

  const rawPaths = ownProperty(rawCompilerOptions, "paths");
  if (isPlainRecord(rawPaths)) {
    checkPrototypeInjection(rawPaths, `${configRelativePath} paths`, addWarning);
    const pathsMap = new Map<string, readonly string[]>();
    let cappedWarned = false;
    for (const key of Object.getOwnPropertyNames(rawPaths)) {
      if (FORBIDDEN_KEYS.has(key)) {
        addWarning(
          `rejected unsafe '${key}' key in tsconfig paths: ${configRelativePath}`,
        );
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(rawPaths, key)) continue;
      if (key.length === 0 || key.includes("\0")) continue;
      if (key.indexOf("*") !== key.lastIndexOf("*")) continue;
      if (pathsMap.size >= MAX_PATHS_ENTRIES) {
        if (!cappedWarned) {
          cappedWarned = true;
          addWarning(
            `tsconfig paths entry limit (${String(MAX_PATHS_ENTRIES)}) exceeded; remaining entries were dropped: ${configRelativePath}`,
          );
        }
        break;
      }
      const rawTargets = rawPaths[key];
      if (!Array.isArray(rawTargets)) continue;
      const targets: string[] = [];
      for (const item of rawTargets) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (trimmed.length === 0 || trimmed.includes("\0")) continue;
        targets.push(trimmed);
        if (targets.length >= MAX_PATH_TARGETS_PER_PATTERN) break;
      }
      if (targets.length > 0) {
        pathsMap.set(key, targets);
      }
    }
    if (pathsMap.size > 0) {
      out.paths = pathsMap;
      out.pathsBasePath = joinPosixAbs(rootPosix, dirPrefix);
    }
  }

  const jsx = parseJsxOption(ownProperty(rawCompilerOptions, "jsx"));
  if (jsx !== undefined) out.jsx = jsx;

  const moduleResolution = parseModuleResolutionOption(
    ownProperty(rawCompilerOptions, "moduleResolution"),
  );
  if (moduleResolution !== undefined) out.moduleResolution = moduleResolution;

  const moduleKind = parseModuleOption(ownProperty(rawCompilerOptions, "module"));
  if (moduleKind !== undefined) out.module = moduleKind;

  const target = parseTargetOption(ownProperty(rawCompilerOptions, "target"));
  if (target !== undefined) out.target = target;

  const experimentalDecorators = ownProperty(
    rawCompilerOptions,
    "experimentalDecorators",
  );
  if (typeof experimentalDecorators === "boolean") {
    out.experimentalDecorators = experimentalDecorators;
  }

  const verbatimModuleSyntax = ownProperty(
    rawCompilerOptions,
    "verbatimModuleSyntax",
  );
  if (typeof verbatimModuleSyntax === "boolean") {
    out.verbatimModuleSyntax = verbatimModuleSyntax;
  }

  return out;
}

function isSafePathTargetWithinRoot(
  effectiveBaseRel: string,
  target: string,
): boolean {
  if (target.length === 0 || target.includes("\0")) return false;
  // En fazla tek '*' joker karakterine izin verilir.
  const firstStar = target.indexOf("*");
  if (firstStar !== target.lastIndexOf("*")) return false;
  // '*' sonrasındaki sonekte '..' segmenti boş/kısa joker ile kök kaçışına yol açar (SEC-03).
  if (firstStar >= 0) {
    const suffix = toPosix(target.slice(firstStar + 1));
    if (suffix.split("/").includes("..")) return false;
  }
  const emptyProbe = resolveRelativeWithinRoot(
    effectiveBaseRel,
    target.replace(/\*/g, ""),
  );
  if (!emptyProbe.ok) return false;
  const filledProbe = resolveRelativeWithinRoot(
    effectiveBaseRel,
    target.replace(/\*/g, "__wildcard__"),
  );
  return filledProbe.ok;
}

export function sanitizePathsWithinRoot(
  configRelativePath: string,
  rootPosix: string,
  options: PartialSafeOptions,
  addWarning: (msg: string) => void,
): PartialSafeOptions {
  if (options.paths === undefined) return options;
  const cleanRoot = stripNonRootTrailingSlash(normalizePosixAbsolute(rootPosix));
  const rootPrefixWithSlash = cleanRoot.endsWith("/") ? cleanRoot : `${cleanRoot}/`;
  const effectiveBaseAbs = stripNonRootTrailingSlash(
    normalizePosixAbsolute(options.baseUrl ?? options.pathsBasePath ?? cleanRoot),
  );
  const effectiveBaseRel =
    effectiveBaseAbs === cleanRoot
      ? ""
      : effectiveBaseAbs.startsWith(rootPrefixWithSlash)
        ? effectiveBaseAbs.slice(rootPrefixWithSlash.length)
        : undefined;
  if (effectiveBaseRel === undefined) {
    addWarning(
      `rejected tsconfig paths base that escapes the root: ${configRelativePath}`,
    );
    const { paths: _omit, pathsBasePath: _omitBase, ...rest } = options;
    return rest;
  }

  const safePaths = new Map<string, readonly string[]>();
  for (const [pattern, targets] of options.paths.entries()) {
    const safeTargets: string[] = [];
    for (const target of targets) {
      if (!isSafePathTargetWithinRoot(effectiveBaseRel, target)) {
        addWarning(
          `rejected tsconfig paths target that escapes the root: ${configRelativePath} ('${pattern}' -> '${target}')`,
        );
        continue;
      }
      safeTargets.push(target);
    }
    if (safeTargets.length > 0) {
      safePaths.set(pattern, safeTargets);
    }
  }
  if (safePaths.size === 0) {
    const { paths: _omit, pathsBasePath: _omitBase, ...rest } = options;
    return rest;
  }
  return { ...options, paths: safePaths };
}

export function mergeSafeOptions(
  base: PartialSafeOptions,
  override: PartialSafeOptions,
): PartialSafeOptions {
  const merged: PartialSafeOptions = {};
  if (override.baseUrl !== undefined) {
    merged.baseUrl = override.baseUrl;
  } else if (override.baseUrlTemplate !== undefined) {
    merged.baseUrlTemplate = override.baseUrlTemplate;
  } else if (base.baseUrl !== undefined) {
    merged.baseUrl = base.baseUrl;
  } else if (base.baseUrlTemplate !== undefined) {
    merged.baseUrlTemplate = base.baseUrlTemplate;
  }

  if (override.paths !== undefined) {
    merged.paths = new Map(override.paths);
    if (override.pathsBasePath !== undefined) {
      merged.pathsBasePath = override.pathsBasePath;
    }
  } else if (base.paths !== undefined) {
    merged.paths = new Map(base.paths);
    if (base.pathsBasePath !== undefined) {
      merged.pathsBasePath = base.pathsBasePath;
    }
  }

  const jsx = override.jsx ?? base.jsx;
  if (jsx !== undefined) merged.jsx = jsx;

  const moduleResolution = override.moduleResolution ?? base.moduleResolution;
  if (moduleResolution !== undefined) merged.moduleResolution = moduleResolution;

  const moduleKind = override.module ?? base.module;
  if (moduleKind !== undefined) merged.module = moduleKind;

  const target = override.target ?? base.target;
  if (target !== undefined) merged.target = target;

  const experimentalDecorators =
    override.experimentalDecorators ?? base.experimentalDecorators;
  if (experimentalDecorators !== undefined) {
    merged.experimentalDecorators = experimentalDecorators;
  }

  const verbatimModuleSyntax =
    override.verbatimModuleSyntax ?? base.verbatimModuleSyntax;
  if (verbatimModuleSyntax !== undefined) {
    merged.verbatimModuleSyntax = verbatimModuleSyntax;
  }

  return merged;
}

/**
 * Verilen workspace-relative dosya yolu için en yakın ata `ScopedTsConfig`
 * kaydını seçer (`configs` derinlik azalan sırada beklenir).
 */
export function findScopedTsConfigForFile(
  configs: readonly ScopedTsConfig[],
  fileRelativePath: string,
): ScopedTsConfig | undefined {
  const fileKey = canonicalRelKey(toPosix(fileRelativePath));
  for (const config of configs) {
    if (config.dirPrefix === "") {
      return config;
    }
    const prefixKey = canonicalRelKey(config.dirPrefix);
    if (fileKey.startsWith(`${prefixKey}/`)) {
      return config;
    }
  }
  return undefined;
}

/**
 * `ScopedTsConfig.paths` haritasını prototype-pollution korumalı
 * (null-prototype) `ts.MapLike<string[]>` nesnesine çevirir.
 */
export function toCompilerPathsObject(
  paths: ReadonlyMap<string, readonly string[]>,
): ts.MapLike<string[]> {
  const result = Object.create(null) as ts.MapLike<string[]>;
  for (const [pattern, targets] of paths.entries()) {
    if (FORBIDDEN_KEYS.has(pattern)) continue;
    result[pattern] = [...targets];
  }
  return result;
}

function compatibleModuleForResolution(
  resolution: ts.ModuleResolutionKind,
  preferred: ts.ModuleKind | undefined,
): ts.ModuleKind {
  if (resolution === ts.ModuleResolutionKind.NodeNext) {
    if (preferred === ts.ModuleKind.Node20 || preferred === ts.ModuleKind.Node18) {
      return preferred;
    }
    return ts.ModuleKind.NodeNext;
  }
  if (resolution === ts.ModuleResolutionKind.Node16) {
    if (preferred === ts.ModuleKind.Node20 || preferred === ts.ModuleKind.Node18) {
      return preferred;
    }
    return ts.ModuleKind.Node16;
  }
  if (resolution === ts.ModuleResolutionKind.Bundler) {
    if (
      preferred === ts.ModuleKind.ES2015 ||
      preferred === ts.ModuleKind.ES2020 ||
      preferred === ts.ModuleKind.ES2022 ||
      preferred === ts.ModuleKind.ESNext ||
      preferred === ts.ModuleKind.Preserve
    ) {
      return preferred;
    }
    return ts.ModuleKind.ESNext;
  }
  if (
    preferred !== undefined &&
    preferred !== ts.ModuleKind.NodeNext &&
    preferred !== ts.ModuleKind.Node20 &&
    preferred !== ts.ModuleKind.Node18 &&
    preferred !== ts.ModuleKind.Node16
  ) {
    return preferred;
  }
  return ts.ModuleKind.ESNext;
}

/** Program düzeyi `ts.CompilerOptions` nesnesini yüklenen config'lerden üretir. */
export function buildProgramCompilerOptions(
  configs: readonly ScopedTsConfig[],
): ts.CompilerOptions {
  const rootConfig = configs.find((config) => config.dirPrefix === "");
  const firstJsx = configs.find((config) => config.jsx !== undefined)?.jsx;

  const hasExplicitResolution = rootConfig?.moduleResolution !== undefined;
  const hasRootAliasOrBase =
    rootConfig?.paths !== undefined || rootConfig?.baseUrl !== undefined;

  const moduleResolution = hasExplicitResolution
    ? (rootConfig.moduleResolution as ts.ModuleResolutionKind)
    : hasRootAliasOrBase
      ? ts.ModuleResolutionKind.Bundler
      : ts.ModuleResolutionKind.NodeNext;
  const moduleKind = compatibleModuleForResolution(
    moduleResolution,
    rootConfig?.module,
  );

  const options: ts.CompilerOptions = {
    strict: true,
    allowJs: true,
    checkJs: false,
    jsx: rootConfig?.jsx ?? firstJsx ?? ts.JsxEmit.Preserve,
    target: rootConfig?.target ?? ts.ScriptTarget.ES2022,
    module: moduleKind,
    moduleResolution,
    skipLibCheck: true,
    noEmit: true,
  };

  if (rootConfig?.baseUrl !== undefined) {
    options.baseUrl = rootConfig.baseUrl;
  }
  if (rootConfig?.paths !== undefined) {
    options.paths = toCompilerPathsObject(rootConfig.paths);
    if (rootConfig.baseUrl === undefined && rootConfig.pathsBasePath !== undefined) {
      options["pathsBasePath"] = rootConfig.pathsBasePath;
    }
  }
  // MEDIUM-5: Monorepo alt projesindeki `experimentalDecorators: true` program düzeyine taşınır.
  const experimentalDecorators =
    rootConfig?.experimentalDecorators ??
    (configs.some((config) => config.experimentalDecorators === true)
      ? true
      : undefined);
  if (experimentalDecorators !== undefined) {
    options.experimentalDecorators = experimentalDecorators;
  }
  if (rootConfig?.verbatimModuleSyntax !== undefined) {
    options.verbatimModuleSyntax = rootConfig.verbatimModuleSyntax;
  }

  return options;
}

const scopedResolutionCache = new WeakMap<
  ts.CompilerOptions,
  WeakMap<ScopedTsConfig, ts.CompilerOptions>
>();

/** Verilen `containingFile` kapsamı için izole (önbellekli) `ts.CompilerOptions` üretir. */
export function buildScopedResolutionOptions(
  programOptions: ts.CompilerOptions,
  scopedConfig: ScopedTsConfig | undefined,
): ts.CompilerOptions {
  if (scopedConfig === undefined) return programOptions;

  let perProgram = scopedResolutionCache.get(programOptions);
  const cached = perProgram?.get(scopedConfig);
  if (cached !== undefined) return cached;

  const hasAliasOrBase =
    scopedConfig.paths !== undefined || scopedConfig.baseUrl !== undefined;
  const moduleResolution =
    scopedConfig.moduleResolution ??
    (hasAliasOrBase
      ? ts.ModuleResolutionKind.Bundler
      : (programOptions.moduleResolution ?? ts.ModuleResolutionKind.NodeNext));
  const moduleKind = compatibleModuleForResolution(
    moduleResolution,
    scopedConfig.module ?? programOptions.module,
  );

  const scoped: ts.CompilerOptions = {
    ...programOptions,
    module: moduleKind,
    moduleResolution,
  };
  delete scoped.baseUrl;
  delete scoped.paths;
  delete scoped["pathsBasePath"];

  if (scopedConfig.baseUrl !== undefined) {
    scoped.baseUrl = scopedConfig.baseUrl;
  }
  if (scopedConfig.paths !== undefined) {
    scoped.paths = toCompilerPathsObject(scopedConfig.paths);
    if (scopedConfig.baseUrl === undefined && scopedConfig.pathsBasePath !== undefined) {
      scoped["pathsBasePath"] = scopedConfig.pathsBasePath;
    }
  }

  if (perProgram === undefined) {
    perProgram = new WeakMap<ScopedTsConfig, ts.CompilerOptions>();
    scopedResolutionCache.set(programOptions, perProgram);
  }
  perProgram.set(scopedConfig, scoped);
  return scoped;
}
