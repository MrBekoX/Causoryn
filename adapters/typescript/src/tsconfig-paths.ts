import ts from "typescript";

export const MAX_TSCONFIG_BYTES = 256 * 1024;
export const MAX_EXTENDS_DEPTH = 5;
export const MAX_EXTENDS_ENTRIES = 16;
export const MAX_TOTAL_RESOLVE_VISITS = 128;
export const MAX_TSCONFIG_WARNINGS = 100;
export const MAX_SCOPED_CONFIGS = 64;
export const MAX_PATHS_ENTRIES = 200;
export const MAX_WORKSPACE_SCAN_DEPTH = 4;
export const MAX_WORKSPACE_MANIFESTS = 256;
export const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
export const MAX_PATH_TARGETS_PER_PATTERN = 16;
export const MAX_DISK_SCAN_DIRS = 64;
export const MAX_WORKSPACE_DIR_VISITS = 512;
/** Upper bound on distinct root `package.json` workspaces include (and exclude) patterns. */
export const MAX_WORKSPACE_PATTERNS = 256;
/** Upper bound on distinct directory listings of one workspace manifest discovery run. */
export const MAX_WORKSPACE_DIR_LISTINGS = 2048;
/**
 * Upper bound on in-memory alias targets probed for one module specifier (each
 * target checks at most 19 candidate paths). TypeScript itself only tries the
 * targets of the single best-matching `paths` pattern (at most 16).
 */
export const MAX_VIRTUAL_ALIAS_PROBES_PER_SPECIFIER = 64;
/** Upper bound on in-memory alias targets probed in one analysis run. */
export const MAX_VIRTUAL_ALIAS_PROBES_PER_RUN = 50_000;
/** Longer specifiers cannot name a file on any supported platform and are never probed. */
export const MAX_VIRTUAL_ALIAS_SPECIFIER_CHARS = 4096;
export const MAX_EXPORTS_RECURSION_DEPTH = 6;
export const MAX_EXPORTS_CANDIDATES = 16;

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const UNC_OR_DEVICE_PREFIX = /^(?:\\\\|\/\/|\/\\|\\\/)/;

/** Tek dizin kapsamındaki ayrıştırılmış ve doğrulanmış TS/JS yapılandırması. */
export interface ScopedTsConfig {
  /** Workspace-relative POSIX dizin öneki ("" kök dizin, "frontend" alt proje). */
  readonly dirPrefix: string;
  /** Yapılandırma dosyasının workspace-relative POSIX yolu. */
  readonly configRelativePath: string;
  /** `rootPosix` altında kalması doğrulanmış normalize mutlak POSIX baseUrl. */
  readonly baseUrl?: string;
  /** Prototype-pollution korumalı path alias haritası (en fazla 200 girdi). */
  readonly paths?: ReadonlyMap<string, readonly string[]>;
  /** `baseUrl` yokken `paths` çözümleme taban dizini (mutlak POSIX, `rootPosix` içinde). */
  readonly pathsBasePath?: string;
  readonly jsx?: ts.JsxEmit;
  readonly moduleResolution?: ts.ModuleResolutionKind;
  readonly module?: ts.ModuleKind;
  readonly target?: ts.ScriptTarget;
  readonly experimentalDecorators?: boolean;
  readonly verbatimModuleSyntax?: boolean;
}

/** `loadWorkspaceTsConfigs` çıktısı: deterministik sıralı config listesi + uyarılar. */
export interface LoadedTsConfigs {
  readonly configs: readonly ScopedTsConfig[];
  readonly warnings: readonly string[];
}

export interface RawConfigEntry {
  readonly relativePath: string;
  readonly content: string;
}

export interface PartialSafeOptions {
  baseUrl?: string;
  /** Raw `${configDir}...` baseUrl template deferred until active-config finalization. */
  baseUrlTemplate?: string;
  paths?: Map<string, readonly string[]>;
  pathsBasePath?: string;
  jsx?: ts.JsxEmit;
  moduleResolution?: ts.ModuleResolutionKind;
  module?: ts.ModuleKind;
  target?: ts.ScriptTarget;
  experimentalDecorators?: boolean;
  verbatimModuleSyntax?: boolean;
}

/** A bigint stat (`{ bigint: true }`): a 64-bit NTFS file ID does not survive a number. */
export interface NodeFsStatMinimal {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  isDirectory(): boolean;
  readonly size: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface NodeFsMinimal {
  readonly constants?: {
    readonly O_RDONLY?: number;
    readonly O_NOFOLLOW?: number;
  };
  lstatSync(path: string, options: { readonly bigint: true }): NodeFsStatMinimal;
  realpathSync(path: string): string;
  readdirSync?(path: string): string[];
  openSync(path: string, flags: number): number;
  fstatSync(fd: number, options: { readonly bigint: true }): NodeFsStatMinimal;
  readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number;
  closeSync(fd: number): void;
}

export interface TextDecoderMinimal {
  decode(input?: Uint8Array): string;
}

/**
 * Work state of the in-memory alias fallback for ONE analysis run (it assumes a
 * fixed source set): memoized outcomes per (scoped config, specifier), the
 * alias targets probed so far against the run budget, and the warnings the
 * budgets produced (deduplicated, in first-occurrence order).
 */
export interface VirtualAliasResolutionState {
  readonly maxProbes: number;
  probes: number;
  readonly warnings: string[];
  readonly outcomes: WeakMap<ScopedTsConfig, Map<string, ts.ResolvedModuleFull | null>>;
}

/** Discovered in-repo workspace package manifest (strictly root-confined). */
export interface WorkspacePackageManifest {
  readonly name: string;
  /** Workspace-relative POSIX directory prefix ("" for root, "packages/domain" for subpkg). */
  readonly dirPrefix: string;
  readonly manifestRelativePath: string;
  readonly exports?: unknown;
  readonly main?: string;
  readonly module?: string;
  readonly types?: string;
  readonly typings?: string;
}

/** Deterministic result of workspace `package.json` manifest discovery. */
export interface LoadedWorkspacePackages {
  readonly packages: ReadonlyMap<string, WorkspacePackageManifest>;
  readonly warnings: readonly string[];
}

/**
 * Module-format scope of one workspace `package.json`: TypeScript decides
 * whether a `.ts`/`.tsx`/`.js`/`.jsx` file is ESM or CommonJS under
 * `module: node16/nodenext` from the `"type"` field of the nearest
 * `package.json` (`.mts`/`.cts` force the format by extension).
 */
export interface PackageModuleScope {
  /** Workspace-relative POSIX directory prefix ("" for the workspace root). */
  readonly dirPrefix: string;
  readonly manifestRelativePath: string;
  /** `"module"` or `"commonjs"`; absent when the field is missing or has another value. */
  readonly moduleType?: "module" | "commonjs";
  /** Sanitized `package.json` `"imports"` subpath map (`#...` keys), when present. */
  readonly imports?: Readonly<Record<string, unknown>>;
}

/** Deterministic result of `loadPackageModuleScopes`. */
export interface LoadedPackageModuleScopes {
  /** Sorted by `manifestRelativePath`. */
  readonly scopes: readonly PackageModuleScope[];
  readonly warnings: readonly string[];
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

export function stripWindowsExtendedPrefix(raw: string): string {
  if (raw.startsWith("\\\\?\\UNC\\") || raw.startsWith("//?/UNC/")) {
    return `//${raw.slice(8)}`;
  }
  if (raw.startsWith("\\\\?\\") || raw.startsWith("//?/")) {
    return raw.slice(4);
  }
  return raw;
}

export function normalizePosixAbsolute(p: string): string {
  const posix = toPosix(stripWindowsExtendedPrefix(p));
  const drivePrefix = /^[a-zA-Z]:/.test(posix) ? posix.slice(0, 2) : undefined;
  const body = drivePrefix === undefined ? posix : posix.slice(2);
  const isAbsolute = body.startsWith("/");
  const segments: string[] = [];
  for (const segment of body.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      const last = segments[segments.length - 1];
      if (last !== undefined && last !== "..") {
        segments.pop();
        continue;
      }
      if (!isAbsolute) segments.push("..");
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join("/");
  if (drivePrefix !== undefined) return `${drivePrefix}/${joined}`;
  return isAbsolute ? `/${joined}` : joined;
}

export function stripNonRootTrailingSlash(normalized: string): string {
  if (normalized === "/" || /^[a-zA-Z]:\/$/.test(normalized)) {
    return normalized;
  }
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === normalized.length ? normalized : normalized.slice(0, end);
}

export function canonicalKey(p: string): string {
  const normalized = stripNonRootTrailingSlash(normalizePosixAbsolute(p));
  return ts.sys.useCaseSensitiveFileNames ? normalized : normalized.toLowerCase();
}

export function canonicalRelKey(relativePath: string): string {
  return ts.sys.useCaseSensitiveFileNames
    ? relativePath
    : relativePath.toLowerCase();
}

export function validateRelativeConfigPath(raw: string): string | undefined {
  if (raw.includes("\0")) return undefined;
  const posix = toPosix(raw);
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) return undefined;
  const segments = posix.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return undefined;
    }
  }
  return posix;
}

export function hasForbiddenDiskSegment(relativePath: string): boolean {
  for (const segment of relativePath.split("/")) {
    const lower = segment.toLowerCase();
    if (lower === ".git" || lower.startsWith(".env")) {
      return true;
    }
  }
  return false;
}

export function relativeDirPrefix(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");
  return idx < 0 ? "" : relativePath.slice(0, idx);
}

export function relativeBasename(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");
  return idx < 0 ? relativePath : relativePath.slice(idx + 1);
}

export function isActiveProjectConfigFile(relativePath: string): boolean {
  const base = relativeBasename(relativePath).toLowerCase();
  return base === "tsconfig.json" || base === "jsconfig.json";
}

export function isWorkspacePackageJsonPath(relativePath: string): boolean {
  const base = relativeBasename(relativePath).toLowerCase();
  if (base !== "package.json") return false;
  for (const segment of relativePath.split("/")) {
    if (segment.toLowerCase() === "node_modules") return false;
  }
  return true;
}

export function joinPosixAbs(rootPosix: string, relativePath: string): string {
  const cleanRoot = stripNonRootTrailingSlash(normalizePosixAbsolute(rootPosix));
  if (relativePath === "") return cleanRoot;
  return cleanRoot.endsWith("/")
    ? `${cleanRoot}${relativePath}`
    : `${cleanRoot}/${relativePath}`;
}

export function resolveRelativeWithinRoot(
  fromDirPrefix: string,
  spec: string,
): { readonly ok: true; readonly relativePath: string } | { readonly ok: false } {
  if (spec.includes("\0")) return { ok: false };
  const posix = toPosix(spec);
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    return { ok: false };
  }
  const segments =
    fromDirPrefix === ""
      ? []
      : fromDirPrefix.split("/").filter((s) => s !== "" && s !== ".");
  for (const segment of posix.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) {
        return { ok: false };
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return { ok: true, relativePath: segments.join("/") };
}

export function isRelativeExtendsSpec(spec: string): boolean {
  const posix = toPosix(spec);
  return (
    posix === "." ||
    posix === ".." ||
    posix.startsWith("./") ||
    posix.startsWith("../")
  );
}

export function isAbsoluteOrUnsafeExtendsSpec(spec: string): boolean {
  if (spec.includes("\0")) return true;
  const posix = toPosix(spec);
  return posix.startsWith("/") || /^[a-zA-Z]:/.test(posix);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ownProperty(
  record: Record<string, unknown>,
  key: string,
): unknown {
  if (FORBIDDEN_KEYS.has(key)) return undefined;
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

export function checkPrototypeInjection(
  obj: object,
  contextLabel: string,
  addWarning: (msg: string) => void,
): void {
  const proto: unknown = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    addWarning(
      `unsafe __proto__ key detected in tsconfig and ignored: ${contextLabel}`,
    );
  }
}

export function isUncOrDevicePath(raw: string): boolean {
  if (raw.length < 2) {
    return false;
  }
  return UNC_OR_DEVICE_PREFIX.test(raw);
}

export function segmentDepth(dirPrefix: string): number {
  return dirPrefix === "" ? 0 : dirPrefix.split("/").length;
}

export function isTsConfigBasename(relativePath: string): boolean {
  return relativeBasename(relativePath).toLowerCase() === "tsconfig.json";
}

export function trimSlashes(str: string): string {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 47) start += 1;
  while (end > start && str.charCodeAt(end - 1) === 47) end -= 1;
  return str.slice(start, end);
}

export function invalidPackageJsonWarning(relativePath: string): string {
  return `ignored invalid package.json: ${relativePath}`;
}
