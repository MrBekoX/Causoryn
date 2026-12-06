import type { InventoryEntry } from "./inventory.js";
import { baseNameOfPath, compareStrings, directoryOfPath } from "./layer-paths.js";

/**
 * Package manifest detection for the derived Package/Module layer (gap G2).
 *
 * Detection is path-only: a file is a manifest because of its name, never because of what it
 * contains. The package name is read from content the inventory already holds (bounded by the
 * inventory's per-file byte policy); nothing is read from disk here, nothing is executed, and
 * `setup.py` is deliberately never parsed because its name lives in code.
 */

export type PackageEcosystem = "cargo" | "dotnet" | "go" | "npm" | "python";

export interface PackageManifest {
  /** Workspace-relative POSIX path of the manifest file. */
  readonly relativePath: string;
  /** Workspace-relative POSIX directory of the manifest, "." for the workspace root. */
  readonly directory: string;
  readonly ecosystem: PackageEcosystem;
  /** sha256 of the manifest content (from the inventory), for the package node's evidence. */
  readonly contentHash: string;
  /** Package name when the manifest holds a usable one. */
  readonly name?: string;
}

export type ManifestSource = Pick<InventoryEntry, "relativePath" | "contentHash" | "content">;

/** Manifest file names with an exact (case-sensitive) match, mapped to their ecosystem. */
const MANIFEST_FILE_NAMES: ReadonlyMap<string, PackageEcosystem> = new Map([
  ["package.json", "npm"],
  ["go.mod", "go"],
  ["Cargo.toml", "cargo"],
  ["pyproject.toml", "python"],
  ["setup.py", "python"],
  ["setup.cfg", "python"],
]);

const CSPROJ_EXTENSION = ".csproj";
/** npm's own limit for a package name; the same cap is applied to every ecosystem. */
const MAX_NAME_LENGTH = 214;
/** Content beyond this many characters is not scanned for a name. */
const MAX_NAME_SCAN_CHARS = 256 * 1024;

/**
 * Characters a name must not carry because they split, reorder or hide text once a consumer
 * renders it: C0/C1 controls (DEL and NEL included), the line and paragraph separators
 * U+2028/U+2029, and every Unicode format character (Cf: zero-width and joiner characters, the
 * bidirectional marks, embeddings, overrides and isolates, the Arabic letter mark, the BOM).
 * A superset of what the server's log escaping treats as unsafe.
 */
const UNSAFE_NAME_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function isInsideNodeModules(relativePath: string): boolean {
  return relativePath.split("/").includes("node_modules");
}

function ecosystemOf(baseName: string): PackageEcosystem | undefined {
  const exact = MANIFEST_FILE_NAMES.get(baseName);
  if (exact !== undefined) return exact;
  const lower = baseName.toLowerCase();
  return lower.length > CSPROJ_EXTENSION.length && lower.endsWith(CSPROJ_EXTENSION)
    ? "dotnet"
    : undefined;
}

function usableName(candidate: unknown): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const name = candidate.trim();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) return undefined;
  return UNSAFE_NAME_CHARACTER.test(name) ? undefined : name;
}

function npmName(content: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return usableName((parsed as Record<string, unknown>)["name"]);
  } catch {
    return undefined;
  }
}

function goModuleName(content: string): string | undefined {
  const match = /^[ \t]*module[ \t]+("?)([^\s"]+)\1[ \t]*(?:\/\/.*)?$/mu.exec(content);
  return usableName(match?.[2]);
}

/** Value of `key` in the first of `sections` (in priority order) that defines it. */
function sectionValue(
  content: string,
  sections: readonly string[],
  key: string,
  separator: RegExp,
): string | undefined {
  const found = new Map<string, string>();
  let current = "";
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[([^\][]+)\]\s*(?:[#;].*)?$/u.exec(line);
    if (header !== null) {
      current = (header[1] ?? "").trim();
      continue;
    }
    if (line.startsWith("[")) {
      current = ""; // array of tables or something unrecognised: not a section we read
      continue;
    }
    if (!sections.includes(current) || found.has(current)) continue;
    const pair = separator.exec(line);
    if (pair !== null && pair[1] === key) found.set(current, (pair[2] ?? "").trim());
  }
  for (const section of sections) {
    const value = found.get(section);
    if (value !== undefined) return value;
  }
  return undefined;
}

function tomlString(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const quoted = /^"([^"\\]*)"|^'([^']*)'/u.exec(raw);
  return quoted === null ? undefined : (quoted[1] ?? quoted[2]);
}

const TOML_PAIR = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/u;
const INI_PAIR = /^([A-Za-z0-9_.-]+)\s*[=:]\s*(.*)$/u;

function nameFromContent(ecosystem: PackageEcosystem, baseName: string, content: string): string | undefined {
  if (content.length > MAX_NAME_SCAN_CHARS) return undefined;
  switch (ecosystem) {
    case "npm":
      return npmName(content);
    case "go":
      return goModuleName(content);
    case "cargo":
      return usableName(tomlString(sectionValue(content, ["package"], "name", TOML_PAIR)));
    case "python":
      if (baseName === "pyproject.toml") {
        return usableName(
          tomlString(sectionValue(content, ["project", "tool.poetry"], "name", TOML_PAIR)),
        );
      }
      if (baseName === "setup.cfg") {
        return usableName(sectionValue(content, ["metadata"], "name", INI_PAIR));
      }
      return undefined; // setup.py: the name is code, never evaluated
    case "dotnet":
      return undefined; // named after the project file by the caller
  }
}

/**
 * True for a path that names a package manifest (outside node_modules). The incremental paths
 * use it: adding, changing or removing a manifest changes the derived Package layer, so it is an
 * index-relevant change even though no language adapter reads it.
 */
export function isPackageManifestPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  return !isInsideNodeModules(normalized) && ecosystemOf(baseNameOfPath(normalized)) !== undefined;
}

/**
 * Finds the package manifests among the inventory entries. The result is sorted by manifest
 * path (byte order), so it does not depend on the order the inventory was walked in.
 */
export function detectPackageManifests(entries: readonly ManifestSource[]): PackageManifest[] {
  const manifests: PackageManifest[] = [];
  for (const entry of entries) {
    if (isInsideNodeModules(entry.relativePath)) continue;
    const baseName = baseNameOfPath(entry.relativePath);
    const ecosystem = ecosystemOf(baseName);
    if (ecosystem === undefined) continue;
    const name =
      ecosystem === "dotnet"
        ? usableName(baseName.slice(0, baseName.length - CSPROJ_EXTENSION.length))
        : nameFromContent(ecosystem, baseName, entry.content);
    manifests.push({
      relativePath: entry.relativePath,
      directory: directoryOfPath(entry.relativePath),
      ecosystem,
      contentHash: entry.contentHash,
      ...(name === undefined ? {} : { name }),
    });
  }
  return manifests.sort((a, b) => compareStrings(a.relativePath, b.relativePath));
}
