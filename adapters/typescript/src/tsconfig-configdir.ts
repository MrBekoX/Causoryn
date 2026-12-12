import {
  joinPosixAbs,
  normalizePosixAbsolute,
  resolveRelativeWithinRoot,
  stripNonRootTrailingSlash,
  toPosix,
  type PartialSafeOptions,
} from "./tsconfig-paths.js";

const CONFIG_DIR_TOKEN = "${configDir}";

export function isConfigDirTemplate(value: string): boolean {
  return (
    value === CONFIG_DIR_TOKEN ||
    value.startsWith(`${CONFIG_DIR_TOKEN}/`) ||
    value.startsWith(`${CONFIG_DIR_TOKEN}\\`)
  );
}

function stripConfigDirPrefix(value: string): string {
  const rest = toPosix(value.slice(CONFIG_DIR_TOKEN.length)).replace(/^\/+/, "");
  return rest.length === 0 ? "." : rest;
}

function posixRelativeBetween(fromDir: string, toPath: string): string {
  const fromParts = fromDir === "" ? [] : fromDir.split("/").filter((s) => s.length > 0);
  const toParts = toPath === "" ? [] : toPath.split("/").filter((s) => s.length > 0);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common += 1;
  }
  const ups = Array<string>(fromParts.length - common).fill("..");
  const downs = toParts.slice(common);
  const joined = [...ups, ...downs].join("/");
  return joined.length === 0 ? "." : ups.length > 0 ? joined : `./${joined}`;
}

function relativeUnderRoot(rootPosix: string, absPath: string): string | undefined {
  const cleanRoot = stripNonRootTrailingSlash(normalizePosixAbsolute(rootPosix));
  const cleanAbs = stripNonRootTrailingSlash(normalizePosixAbsolute(absPath));
  if (cleanAbs === cleanRoot) return "";
  const prefix = cleanRoot.endsWith("/") ? cleanRoot : `${cleanRoot}/`;
  return cleanAbs.startsWith(prefix) ? cleanAbs.slice(prefix.length) : undefined;
}

function rewriteTargetRelativeToBase(
  originDirRel: string,
  targetSpec: string,
  effectiveBaseRel: string,
): string | undefined {
  if (targetSpec.length === 0 || targetSpec.includes("\0")) return undefined;
  const starIdx = targetSpec.indexOf("*");
  if (starIdx !== targetSpec.lastIndexOf("*")) return undefined;
  if (starIdx >= 0) {
    const suffix = toPosix(targetSpec.slice(starIdx + 1));
    if (suffix.split("/").includes("..")) return undefined;
    const prefixSpec = targetSpec.slice(0, starIdx);
    const resolvedPrefix = resolveRelativeWithinRoot(originDirRel, prefixSpec);
    if (!resolvedPrefix.ok) return undefined;
    const filledCheck = resolveRelativeWithinRoot(
      originDirRel,
      targetSpec.replace(/\*/g, "__wildcard__"),
    );
    if (!filledCheck.ok) return undefined;
    const relPrefix = posixRelativeBetween(effectiveBaseRel, resolvedPrefix.relativePath);
    const endsWithSlash = toPosix(prefixSpec).endsWith("/");
    const joinedPrefix =
      relPrefix === "."
        ? "./"
        : endsWithSlash && !relPrefix.endsWith("/")
          ? `${relPrefix}/`
          : relPrefix;
    return `${joinedPrefix}*${suffix}`;
  }
  const resolved = resolveRelativeWithinRoot(originDirRel, targetSpec);
  if (!resolved.ok) return undefined;
  return posixRelativeBetween(effectiveBaseRel, resolved.relativePath);
}

/**
 * Expands TypeScript 5.5 `${configDir}` placeholders in `baseUrl` and `paths`
 * relative to the consuming (active) `tsconfig.json`'s directory `activeDirPrefix`,
 * while preserving root confinement.
 */
export function expandConfigDirOptions(
  configRelativePath: string,
  activeDirPrefix: string,
  rootPosix: string,
  options: PartialSafeOptions,
  addWarning: (msg: string) => void,
): PartialSafeOptions {
  const hasTemplateBase = options.baseUrlTemplate !== undefined;
  let hasTemplatePaths = false;
  if (options.paths !== undefined) {
    for (const targets of options.paths.values()) {
      if (targets.some(isConfigDirTemplate)) {
        hasTemplatePaths = true;
        break;
      }
    }
  }
  if (!hasTemplateBase && !hasTemplatePaths) return options;

  const next: PartialSafeOptions = { ...options };
  delete next.baseUrlTemplate;

  if (options.baseUrlTemplate !== undefined) {
    const rest = stripConfigDirPrefix(options.baseUrlTemplate);
    const resolvedBase = resolveRelativeWithinRoot(activeDirPrefix, rest);
    if (resolvedBase.ok) {
      next.baseUrl = joinPosixAbs(rootPosix, resolvedBase.relativePath);
    } else {
      addWarning(
        `rejected tsconfig baseUrl that escapes the root: ${configRelativePath} -> ${options.baseUrlTemplate}`,
      );
    }
  }

  if (options.paths !== undefined && hasTemplatePaths) {
    const activeBaseAbs = joinPosixAbs(rootPosix, activeDirPrefix);
    const effectiveBaseAbs = next.baseUrl ?? activeBaseAbs;
    const effectiveBaseRel = relativeUnderRoot(rootPosix, effectiveBaseAbs);
    if (effectiveBaseRel === undefined) {
      delete next.paths;
      delete next.pathsBasePath;
      return next;
    }
    const prevBaseRel =
      options.pathsBasePath !== undefined
        ? (relativeUnderRoot(rootPosix, options.pathsBasePath) ?? activeDirPrefix)
        : activeDirPrefix;

    const expanded = new Map<string, readonly string[]>();
    for (const [pattern, targets] of options.paths.entries()) {
      const nextTargets: string[] = [];
      for (const target of targets) {
        const fromDir = isConfigDirTemplate(target) ? activeDirPrefix : prevBaseRel;
        const rawSpec = isConfigDirTemplate(target) ? stripConfigDirPrefix(target) : target;
        const rewritten = rewriteTargetRelativeToBase(fromDir, rawSpec, effectiveBaseRel);
        if (rewritten === undefined) {
          addWarning(
            `rejected tsconfig paths target that escapes the root: ${configRelativePath} ('${pattern}' -> '${target}')`,
          );
          continue;
        }
        nextTargets.push(rewritten);
      }
      if (nextTargets.length > 0) {
        expanded.set(pattern, nextTargets);
      }
    }
    if (expanded.size > 0) {
      next.paths = expanded;
      if (next.baseUrl === undefined) {
        next.pathsBasePath = activeBaseAbs;
      }
    } else {
      delete next.paths;
      delete next.pathsBasePath;
    }
  }

  return next;
}
