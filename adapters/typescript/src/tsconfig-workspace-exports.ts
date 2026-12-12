import ts from "typescript";

import {
  canonicalKey,
  canonicalRelKey,
  FORBIDDEN_KEYS,
  isPlainRecord,
  joinPosixAbs,
  MAX_EXPORTS_CANDIDATES,
  MAX_EXPORTS_RECURSION_DEPTH,
  normalizePosixAbsolute,
  resolveRelativeWithinRoot,
  toPosix,
  type PackageModuleScope,
  type WorkspacePackageManifest,
} from "./tsconfig-paths.js";
import { expandCandidatePaths, tsExtensionForPath } from "./tsconfig-virtual-alias.js";

export type ImporterModuleFormat = "module" | "commonjs";

const WORKSPACE_OUTPUT_PREFIXES: readonly string[] = [
  "dist/",
  "build/",
  "lib/",
  "out/",
  "esm/",
  "cjs/",
];

const ESM_EXPORT_CONDITION_PRIORITY: readonly string[] = [
  "source",
  "typescript",
  "import",
  "default",
  "types",
  "require",
  "node",
  "browser",
];

const CJS_EXPORT_CONDITION_PRIORITY: readonly string[] = [
  "source",
  "typescript",
  "require",
  "default",
  "types",
  "import",
  "node",
  "browser",
];

function conditionPriorityFor(format?: ImporterModuleFormat): readonly string[] {
  return format === "commonjs" ? CJS_EXPORT_CONDITION_PRIORITY : ESM_EXPORT_CONDITION_PRIORITY;
}

function parseBarePackageSpecifier(
  moduleName: string,
): { readonly packageName: string; readonly subpath: string } | undefined {
  if (
    moduleName.length === 0 ||
    moduleName.includes("\0") ||
    moduleName.includes("\\") ||
    moduleName.startsWith(".") ||
    moduleName.startsWith("/") ||
    /^[a-zA-Z]:/.test(moduleName)
  ) {
    return undefined;
  }
  const segments = moduleName.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return undefined;
  }
  if (moduleName.startsWith("@")) {
    if (segments.length < 2) return undefined;
    const packageName = `${segments[0]}/${segments[1]}`;
    if (FORBIDDEN_KEYS.has(packageName)) return undefined;
    const subpath = segments.length === 2 ? "." : `./${segments.slice(2).join("/")}`;
    return { packageName, subpath };
  }
  const packageName = segments[0]!;
  if (FORBIDDEN_KEYS.has(packageName)) return undefined;
  const subpath = segments.length === 1 ? "." : `./${segments.slice(1).join("/")}`;
  return { packageName, subpath };
}

function collectExportTargetStrings(
  node: unknown,
  depth: number,
  out: string[],
  priority: readonly string[],
): void {
  if (depth > MAX_EXPORTS_RECURSION_DEPTH || out.length >= MAX_EXPORTS_CANDIDATES) {
    return;
  }
  if (typeof node === "string") {
    const trimmed = node.trim();
    if (trimmed.length > 0 && !trimmed.includes("\0") && !out.includes(trimmed)) {
      out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectExportTargetStrings(item, depth + 1, out, priority);
      if (out.length >= MAX_EXPORTS_CANDIDATES) break;
    }
    return;
  }
  if (!isPlainRecord(node)) return;

  const seen = new Set<string>();
  for (const condition of priority) {
    if (Object.prototype.hasOwnProperty.call(node, condition)) {
      seen.add(condition);
      collectExportTargetStrings(node[condition], depth + 1, out, priority);
    }
  }
  const remaining = Object.getOwnPropertyNames(node)
    .filter((k) => !FORBIDDEN_KEYS.has(k) && !seen.has(k) && !k.startsWith(".") && !k.startsWith("#"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of remaining) {
    collectExportTargetStrings(node[key], depth + 1, out, priority);
    if (out.length >= MAX_EXPORTS_CANDIDATES) break;
  }
}

function substituteSingleStar(target: string, matched: string): string | undefined {
  const starIdx = target.indexOf("*");
  if (starIdx < 0) return target;
  if (starIdx !== target.lastIndexOf("*")) return undefined;
  if (matched.includes("\0") || matched.split("/").includes("..")) return undefined;
  return `${target.slice(0, starIdx)}${matched}${target.slice(starIdx + 1)}`;
}

function resolveSubpathMapTargets(
  mapField: unknown,
  subpath: string,
  keyPrefix: "." | "#",
  priority: readonly string[],
): readonly string[] {
  const targets: string[] = [];
  if (keyPrefix === "." && (typeof mapField === "string" || Array.isArray(mapField))) {
    if (subpath === ".") {
      collectExportTargetStrings(mapField, 0, targets, priority);
    }
    return targets;
  }
  if (!isPlainRecord(mapField)) return targets;

  const keys = Object.getOwnPropertyNames(mapField).filter(
    (k) => !FORBIDDEN_KEYS.has(k) && Object.prototype.hasOwnProperty.call(mapField, k),
  );
  const isSubpathMap = keys.some((k) => k.startsWith(keyPrefix));

  if (!isSubpathMap) {
    if (keyPrefix === "." && subpath === ".") {
      collectExportTargetStrings(mapField, 0, targets, priority);
    }
    return targets;
  }

  // 1) Exact subpath match
  if (Object.prototype.hasOwnProperty.call(mapField, subpath)) {
    const exactVal = mapField[subpath];
    if (exactVal === null) return [];
    collectExportTargetStrings(exactVal, 0, targets, priority);
    return targets;
  }

  // 2) Single-star pattern match ("./*" / "#internal/*"), longest prefix first
  const patternMatches: Array<{
    readonly prefixLen: number;
    readonly suffixLen: number;
    readonly key: string;
    readonly matched: string;
    readonly value: unknown;
  }> = [];
  for (const key of keys) {
    if (!key.startsWith(keyPrefix)) continue;
    const starIdx = key.indexOf("*");
    if (starIdx >= 0) {
      if (starIdx !== key.lastIndexOf("*")) continue;
      const prefix = key.slice(0, starIdx);
      const suffix = key.slice(starIdx + 1);
      if (
        subpath.length >= prefix.length + suffix.length &&
        subpath.startsWith(prefix) &&
        subpath.endsWith(suffix)
      ) {
        const matched = subpath.slice(
          prefix.length,
          suffix.length === 0 ? subpath.length : subpath.length - suffix.length,
        );
        patternMatches.push({
          prefixLen: prefix.length,
          suffixLen: suffix.length,
          key,
          matched,
          value: mapField[key],
        });
      }
    } else if (key.endsWith("/") && subpath.startsWith(key)) {
      const matched = subpath.slice(key.length);
      patternMatches.push({
        prefixLen: key.length,
        suffixLen: 0,
        key,
        matched,
        value: mapField[key],
      });
    }
  }
  patternMatches.sort((a, b) => {
    if (b.prefixLen !== a.prefixLen) return b.prefixLen - a.prefixLen;
    if (b.suffixLen !== a.suffixLen) return b.suffixLen - a.suffixLen;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  for (const match of patternMatches) {
    if (match.value === null) return [];
    const rawTargets: string[] = [];
    collectExportTargetStrings(match.value, 0, rawTargets, priority);
    for (const rawTarget of rawTargets) {
      let substituted: string | undefined;
      if (match.key.includes("*")) {
        substituted = substituteSingleStar(rawTarget, match.matched);
      } else if (match.key.endsWith("/") && rawTarget.endsWith("/")) {
        substituted = `${rawTarget}${match.matched}`;
      } else {
        substituted = rawTarget;
      }
      if (substituted !== undefined && !targets.includes(substituted)) {
        targets.push(substituted);
      }
    }
    if (targets.length > 0) break;
  }

  return targets;
}

function expandWorkspaceSourceProbePaths(basePath: string): string[] {
  const candidates: string[] = [];
  const pushUnique = (value: string): void => {
    if (!candidates.includes(value)) candidates.push(value);
  };
  const lower = basePath.toLowerCase();
  if (lower.endsWith(".d.ts")) {
    const stem = basePath.slice(0, -5);
    pushUnique(`${stem}.ts`);
    pushUnique(`${stem}.tsx`);
    pushUnique(basePath);
  } else if (lower.endsWith(".d.mts")) {
    const stem = basePath.slice(0, -6);
    pushUnique(`${stem}.mts`);
    pushUnique(`${stem}.ts`);
    pushUnique(basePath);
  } else if (lower.endsWith(".d.cts")) {
    const stem = basePath.slice(0, -6);
    pushUnique(`${stem}.cts`);
    pushUnique(`${stem}.ts`);
    pushUnique(basePath);
  }
  for (const expanded of expandCandidatePaths(basePath)) {
    pushUnique(expanded);
  }
  return candidates;
}

function expandWorkspaceTargetVariants(
  rawTarget: string,
  isRootSubpath: boolean,
): string[] {
  const cleaned = toPosix(rawTarget).replace(/^\.\/+/, "");
  if (cleaned.length === 0 || cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) {
    return [];
  }
  const variants: string[] = [cleaned];
  const lower = cleaned.toLowerCase();
  let matchedOutputPrefix = false;
  for (const prefix of WORKSPACE_OUTPUT_PREFIXES) {
    if (lower.startsWith(prefix)) {
      matchedOutputPrefix = true;
      const rest = cleaned.slice(prefix.length);
      if (rest.length > 0) {
        variants.push(`src/${rest}`);
        variants.push(rest);
      }
      break;
    }
  }
  if (isRootSubpath && matchedOutputPrefix) {
    variants.push("src/index", "index");
  }
  return variants;
}

function isWithinPackagePrefix(relativePath: string, dirPrefix: string): boolean {
  if (dirPrefix === "") return true;
  const relKey = canonicalRelKey(relativePath);
  const dirKey = canonicalRelKey(dirPrefix);
  return relKey === dirKey || relKey.startsWith(`${dirKey}/`);
}

function probeTargetsWithinPackage(params: {
  readonly rawTargets: readonly string[];
  readonly dirPrefix: string;
  readonly isRootSubpath: boolean;
  readonly rootPosix: string;
  readonly rootKeyWithSlash: string;
  readonly entries: ReadonlyMap<
    string,
    { readonly relativePath: string; readonly absolutePath: string }
  >;
}): ts.ResolvedModuleFull | undefined {
  const { rawTargets, dirPrefix, isRootSubpath, rootPosix, rootKeyWithSlash, entries } = params;
  for (const rawTarget of rawTargets) {
    for (const variant of expandWorkspaceTargetVariants(rawTarget, isRootSubpath)) {
      const resolvedRel = resolveRelativeWithinRoot(dirPrefix, variant);
      if (!resolvedRel.ok) continue;
      if (!isWithinPackagePrefix(resolvedRel.relativePath, dirPrefix)) continue;
      if (resolvedRel.relativePath.split("/").some((s) => s.toLowerCase() === "node_modules")) {
        continue;
      }
      const candidateBaseAbs = joinPosixAbs(rootPosix, resolvedRel.relativePath);
      const normalizedBase = normalizePosixAbsolute(candidateBaseAbs);
      if (!canonicalKey(normalizedBase).startsWith(rootKeyWithSlash)) continue;

      for (const candidate of expandWorkspaceSourceProbePaths(normalizedBase)) {
        const hit = entries.get(canonicalKey(candidate));
        if (hit !== undefined) {
          if (hit.relativePath.split("/").some((s) => s.toLowerCase() === "node_modules")) {
            continue;
          }
          return {
            resolvedFileName: hit.absolutePath,
            extension: tsExtensionForPath(hit.relativePath),
            isExternalLibraryImport: false,
          };
        }
      }
    }
  }
  return undefined;
}

export function resolveWorkspacePackageModule(params: {
  readonly moduleName: string;
  readonly rootPosix: string;
  readonly rootKeyWithSlash: string;
  readonly workspacePackages: ReadonlyMap<string, WorkspacePackageManifest>;
  readonly entries: ReadonlyMap<
    string,
    { readonly relativePath: string; readonly absolutePath: string }
  >;
  readonly importerFormat?: ImporterModuleFormat;
}): ts.ResolvedModuleFull | undefined {
  const { moduleName, rootPosix, rootKeyWithSlash, workspacePackages, entries, importerFormat } = params;
  const parsed = parseBarePackageSpecifier(moduleName);
  if (parsed === undefined) return undefined;

  const pkg = workspacePackages.get(parsed.packageName);
  if (pkg === undefined) return undefined;

  const isRootSubpath = parsed.subpath === ".";
  const rawTargets: string[] = [];
  if (pkg.exports !== undefined) {
    rawTargets.push(
      ...resolveSubpathMapTargets(
        pkg.exports,
        parsed.subpath,
        ".",
        conditionPriorityFor(importerFormat),
      ),
    );
  } else if (isRootSubpath) {
    const orderedFields =
      importerFormat === "commonjs"
        ? [pkg.main, pkg.types, pkg.typings, pkg.module]
        : [pkg.module, pkg.main, pkg.types, pkg.typings];
    for (const field of orderedFields) {
      if (field !== undefined && !rawTargets.includes(field)) {
        rawTargets.push(field);
      }
    }
    rawTargets.push("./src/index", "./index");
  } else {
    const subRest = parsed.subpath.slice(2);
    rawTargets.push(parsed.subpath, `./src/${subRest}`);
  }

  return probeTargetsWithinPackage({
    rawTargets,
    dirPrefix: pkg.dirPrefix,
    isRootSubpath,
    rootPosix,
    rootKeyWithSlash,
    entries,
  });
}

/** Finds the nearest enclosing `package.json` scope for `containingRel`. */
export function findNearestPackageScope(
  moduleScopes: readonly PackageModuleScope[] | undefined,
  containingRel: string | undefined,
): PackageModuleScope | undefined {
  if (moduleScopes === undefined || moduleScopes.length === 0 || containingRel === undefined) {
    return undefined;
  }
  const relKey = canonicalRelKey(toPosix(containingRel));
  let best: PackageModuleScope | undefined;
  let bestLen = -1;
  for (const scope of moduleScopes) {
    if (scope.dirPrefix === "") {
      if (bestLen < 0) {
        best = scope;
        bestLen = 0;
      }
      continue;
    }
    const prefixKey = canonicalRelKey(scope.dirPrefix);
    if (relKey.startsWith(`${prefixKey}/`) && prefixKey.length > bestLen) {
      best = scope;
      bestLen = prefixKey.length;
    }
  }
  return best;
}

/**
 * Resolves Node.js / TypeScript `package.json` `"imports"` (`#subpath`)
 * against the nearest enclosing workspace `package.json`.
 */
export function resolvePackageSubpathImport(params: {
  readonly moduleName: string;
  readonly containingRel: string;
  readonly rootPosix: string;
  readonly rootKeyWithSlash: string;
  readonly moduleScopes: readonly PackageModuleScope[];
  readonly workspacePackages?: ReadonlyMap<string, WorkspacePackageManifest>;
  readonly entries: ReadonlyMap<
    string,
    { readonly relativePath: string; readonly absolutePath: string }
  >;
  readonly importerFormat?: ImporterModuleFormat;
}): ts.ResolvedModuleFull | undefined {
  const {
    moduleName,
    containingRel,
    rootPosix,
    rootKeyWithSlash,
    moduleScopes,
    workspacePackages,
    entries,
    importerFormat,
  } = params;
  if (!moduleName.startsWith("#") || moduleName.length < 2 || moduleName.includes("\0")) {
    return undefined;
  }
  const scope = findNearestPackageScope(moduleScopes, containingRel);
  if (scope?.imports === undefined) return undefined;

  const rawTargets = resolveSubpathMapTargets(
    scope.imports,
    moduleName,
    "#",
    conditionPriorityFor(importerFormat),
  );
  if (rawTargets.length === 0) return undefined;

  const internalTargets = rawTargets.filter((target) => target.startsWith("./"));
  if (internalTargets.length > 0) {
    const internalHit = probeTargetsWithinPackage({
      rawTargets: internalTargets,
      dirPrefix: scope.dirPrefix,
      isRootSubpath: false,
      rootPosix,
      rootKeyWithSlash,
      entries,
    });
    if (internalHit !== undefined) return internalHit;
  }

  if (workspacePackages !== undefined && workspacePackages.size > 0) {
    for (const target of rawTargets) {
      if (target.startsWith(".") || target.startsWith("/") || target.startsWith("#")) continue;
      const pkgHit = resolveWorkspacePackageModule({
        moduleName: target,
        rootPosix,
        rootKeyWithSlash,
        workspacePackages,
        entries,
        ...(importerFormat === undefined ? {} : { importerFormat }),
      });
      if (pkgHit !== undefined) return pkgHit;
    }
  }

  return undefined;
}
