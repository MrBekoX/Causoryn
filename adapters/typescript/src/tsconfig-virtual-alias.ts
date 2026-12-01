import ts from "typescript";

import {
  canonicalKey,
  MAX_VIRTUAL_ALIAS_PROBES_PER_RUN,
  MAX_VIRTUAL_ALIAS_PROBES_PER_SPECIFIER,
  MAX_VIRTUAL_ALIAS_SPECIFIER_CHARS,
  normalizePosixAbsolute,
  toPosix,
  type ScopedTsConfig,
  type VirtualAliasResolutionState,
} from "./tsconfig-paths.js";

const VIRTUAL_PROBE_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".d.ts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

const VIRTUAL_INDEX_CANDIDATES: readonly string[] = [
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.cts",
  "/index.d.ts",
  "/index.js",
  "/index.jsx",
  "/index.mjs",
  "/index.cjs",
];

/** Uzantısız veya .js/.mjs/.cjs/.jsx referansları için deterministik aday yolları üretir. */
export function expandCandidatePaths(basePath: string): string[] {
  const candidates: string[] = [basePath];
  const lower = basePath.toLowerCase();
  if (lower.endsWith(".js")) {
    const stem = basePath.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`, `${stem}.mjs`, `${stem}.cjs`);
  } else if (lower.endsWith(".jsx")) {
    const stem = basePath.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`, `${stem}.js`);
  } else if (lower.endsWith(".mjs")) {
    const stem = basePath.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`, `${stem}.js`);
  } else if (lower.endsWith(".cjs")) {
    const stem = basePath.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.ts`, `${stem}.js`);
  } else {
    for (const ext of VIRTUAL_PROBE_EXTENSIONS) {
      candidates.push(`${basePath}${ext}`);
    }
    for (const indexSuffix of VIRTUAL_INDEX_CANDIDATES) {
      candidates.push(`${basePath}${indexSuffix}`);
    }
  }
  return candidates;
}

export function tsExtensionForPath(relativePath: string): ts.Extension {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith(".d.mts")) return ts.Extension.Dmts;
  if (lower.endsWith(".d.cts")) return ts.Extension.Dcts;
  if (lower.endsWith(".d.ts")) return ts.Extension.Dts;
  if (lower.endsWith(".tsx")) return ts.Extension.Tsx;
  if (lower.endsWith(".mts")) return ts.Extension.Mts;
  if (lower.endsWith(".cts")) return ts.Extension.Cts;
  if (lower.endsWith(".ts")) return ts.Extension.Ts;
  if (lower.endsWith(".jsx")) return ts.Extension.Jsx;
  if (lower.endsWith(".mjs")) return ts.Extension.Mjs;
  if (lower.endsWith(".cjs")) return ts.Extension.Cjs;
  if (lower.endsWith(".js")) return ts.Extension.Js;
  return ts.Extension.Ts;
}

export function matchScopedPathPatterns(
  moduleName: string,
  paths: ReadonlyMap<string, readonly string[]>,
): readonly { readonly matchedStar: string; readonly targets: readonly string[] }[] {
  const exact = paths.get(moduleName);
  const matches: Array<{
    readonly prefixLen: number;
    readonly pattern: string;
    readonly matchedStar: string;
    readonly targets: readonly string[];
  }> = [];
  if (exact !== undefined) {
    matches.push({
      prefixLen: Number.MAX_SAFE_INTEGER,
      pattern: moduleName,
      matchedStar: "",
      targets: exact,
    });
  }
  for (const [pattern, targets] of paths.entries()) {
    const starIdx = pattern.indexOf("*");
    if (starIdx < 0) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (
      moduleName.length >= prefix.length + suffix.length &&
      moduleName.startsWith(prefix) &&
      moduleName.endsWith(suffix)
    ) {
      const matchedStar = moduleName.slice(
        prefix.length,
        suffix.length === 0 ? moduleName.length : moduleName.length - suffix.length,
      );
      matches.push({ prefixLen: prefix.length, pattern, matchedStar, targets });
    }
  }
  matches.sort((a, b) => {
    if (b.prefixLen !== a.prefixLen) return b.prefixLen - a.prefixLen;
    return a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0;
  });
  return matches;
}

function probeEntryInMemory(
  candidateBaseAbs: string,
  rootKeyWithSlash: string,
  entries: ReadonlyMap<string, { readonly relativePath: string; readonly absolutePath: string }>,
): ts.ResolvedModuleFull | undefined {
  const normalizedBase = normalizePosixAbsolute(candidateBaseAbs);
  if (!canonicalKey(normalizedBase).startsWith(rootKeyWithSlash)) {
    return undefined;
  }
  for (const candidate of expandCandidatePaths(normalizedBase)) {
    const hit = entries.get(canonicalKey(candidate));
    if (hit !== undefined) {
      return {
        resolvedFileName: hit.absolutePath,
        extension: tsExtensionForPath(hit.relativePath),
        isExternalLibraryImport: false,
      };
    }
  }
  return undefined;
}

/** Creates the alias fallback work state of one analysis run. */
export function createVirtualAliasResolutionState(
  maxProbes: number = MAX_VIRTUAL_ALIAS_PROBES_PER_RUN,
): VirtualAliasResolutionState {
  return { maxProbes, probes: 0, warnings: [], outcomes: new WeakMap() };
}

function addVirtualAliasWarning(state: VirtualAliasResolutionState, message: string): void {
  if (!state.warnings.includes(message)) state.warnings.push(message);
}

export function resolveViaVirtualAlias(
  moduleName: string,
  scopedConfig: ScopedTsConfig,
  entries: ReadonlyMap<string, { readonly relativePath: string; readonly absolutePath: string }>,
  rootKeyWithSlash: string,
  state: VirtualAliasResolutionState | undefined,
): ts.ResolvedModuleFull | undefined {
  if (moduleName.includes("\0")) return undefined;
  if (moduleName.length > MAX_VIRTUAL_ALIAS_SPECIFIER_CHARS) return undefined;

  let outcomes: Map<string, ts.ResolvedModuleFull | null> | undefined;
  if (state !== undefined) {
    outcomes = state.outcomes.get(scopedConfig);
    if (outcomes === undefined) {
      outcomes = new Map<string, ts.ResolvedModuleFull | null>();
      state.outcomes.set(scopedConfig, outcomes);
    }
    const known = outcomes.get(moduleName);
    if (known !== undefined) return known ?? undefined;
  }
  const resolved = probeVirtualAliasTargets(
    moduleName,
    scopedConfig,
    entries,
    rootKeyWithSlash,
    state,
  );
  outcomes?.set(moduleName, resolved ?? null);
  return resolved;
}

function probeVirtualAliasTargets(
  moduleName: string,
  scopedConfig: ScopedTsConfig,
  entries: ReadonlyMap<string, { readonly relativePath: string; readonly absolutePath: string }>,
  rootKeyWithSlash: string,
  state: VirtualAliasResolutionState | undefined,
): ts.ResolvedModuleFull | undefined {
  // Every alias target probe (up to 19 candidate lookups) is charged to the
  // per-specifier cap and to the run budget; a spent budget ends the fallback
  // with a controlled "unresolved" outcome and a warning.
  let probesLeft = MAX_VIRTUAL_ALIAS_PROBES_PER_SPECIFIER;
  let stopped = false;
  const probe = (candidateBaseAbs: string): ts.ResolvedModuleFull | undefined => {
    if (state !== undefined && state.probes >= state.maxProbes) {
      addVirtualAliasWarning(
        state,
        `tsconfig paths alias probe budget (${String(state.maxProbes)}) exhausted; remaining alias imports were not probed and stay unresolved`,
      );
      stopped = true;
      return undefined;
    }
    if (probesLeft <= 0) {
      if (state !== undefined) {
        addVirtualAliasWarning(
          state,
          `tsconfig paths alias probing stopped after ${String(MAX_VIRTUAL_ALIAS_PROBES_PER_SPECIFIER)} targets for one import; its remaining targets were not probed: ${scopedConfig.configRelativePath}`,
        );
      }
      stopped = true;
      return undefined;
    }
    probesLeft -= 1;
    if (state !== undefined) state.probes += 1;
    return probeEntryInMemory(candidateBaseAbs, rootKeyWithSlash, entries);
  };

  if (scopedConfig.paths !== undefined) {
    const baseDir = scopedConfig.baseUrl ?? scopedConfig.pathsBasePath;
    if (baseDir !== undefined) {
      for (const match of matchScopedPathPatterns(moduleName, scopedConfig.paths)) {
        for (const rawTarget of match.targets) {
          // SEC-11: Dilimleme ikamesi '$&' / "$'" özel kalıp genişlemesini önler ve tek '*' semantiğini korur.
          const starIdx = rawTarget.indexOf("*");
          const substituted =
            starIdx >= 0
              ? `${rawTarget.slice(0, starIdx)}${match.matchedStar}${rawTarget.slice(starIdx + 1)}`
              : rawTarget;
          const targetPosix = toPosix(substituted);
          if (targetPosix.startsWith("/") || /^[a-zA-Z]:/.test(targetPosix)) {
            continue;
          }
          const resolved = probe(
            baseDir.endsWith("/")
              ? `${baseDir}${targetPosix}`
              : `${baseDir}/${targetPosix}`,
          );
          if (resolved !== undefined) return resolved;
          if (stopped) return undefined;
        }
      }
    }
  }

  if (
    scopedConfig.baseUrl !== undefined &&
    !moduleName.startsWith("./") &&
    !moduleName.startsWith("../") &&
    !moduleName.startsWith("/") &&
    !/^[a-zA-Z]:/.test(moduleName)
  ) {
    return probe(
      scopedConfig.baseUrl.endsWith("/")
        ? `${scopedConfig.baseUrl}${toPosix(moduleName)}`
        : `${scopedConfig.baseUrl}/${toPosix(moduleName)}`,
    );
  }

  return undefined;
}
