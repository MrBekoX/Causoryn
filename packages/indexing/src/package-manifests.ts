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

export type PackageEcosystem =
  | "cargo"
  | "composer"
  | "dotnet"
  | "go"
  | "gradle"
  | "maven"
  | "npm"
  | "python";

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
  ["pom.xml", "maven"],
  ["settings.gradle", "gradle"],
  ["settings.gradle.kts", "gradle"],
  ["build.gradle", "gradle"],
  ["build.gradle.kts", "gradle"],
  ["composer.json", "composer"],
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

/** node_modules is never indexed; vendor is skipped for composer only (other ecosystems may use it). */
function isIgnoredLocation(relativePath: string, ecosystem: PackageEcosystem): boolean {
  const segments = relativePath.split("/");
  return segments.includes("node_modules") || (ecosystem === "composer" && segments.includes("vendor"));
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

/**
 * Project `artifactId` of a pom.xml: the one that is a direct child of the root `project`
 * element. `parent`, `dependencies`, plugins and comments never match. One linear pass over the
 * tags, no XML library.
 */
function mavenName(content: string): string | undefined {
  const tag = /<(\/?)([A-Za-z_][\w.-]*)/uy;
  const stack: string[] = [];
  let position = content.indexOf("<");
  while (position !== -1) {
    let next: number;
    if (content.startsWith("<!--", position)) {
      next = content.indexOf("-->", position + 4);
    } else if (content.startsWith("<![CDATA[", position)) {
      next = content.indexOf("]]>", position + 9);
    } else if (content.startsWith("<?", position) || content.startsWith("<!", position)) {
      next = content.indexOf(">", position + 2);
    } else {
      tag.lastIndex = position;
      const match = tag.exec(content);
      const end = content.indexOf(">", position + 1);
      if (match === null || end === -1) return undefined;
      const name = match[2] ?? "";
      if (match[1] === "/") {
        stack.pop();
      } else if (content[end - 1] !== "/") {
        if (name === "artifactId" && stack.length === 1 && stack[0] === "project") {
          const close = content.indexOf("<", end + 1);
          return usableName(content.slice(end + 1, close === -1 ? content.length : close));
        }
        stack.push(name);
      }
      next = end;
    }
    if (next === -1) return undefined;
    position = content.indexOf("<", next + 1);
  }
  return undefined;
}

/** `rootProject.name = 'x'` (Groovy DSL) or `rootProject.name = "x"` (Kotlin DSL), literal only. */
function gradleName(content: string): string | undefined {
  const match = /^[ \t]*rootProject\.name[ \t]*=[ \t]*(?:'([^'\r\n]*)'|"([^"\r\n]*)")/mu.exec(content);
  return usableName(match?.[1] ?? match?.[2]);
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
    case "maven":
      return mavenName(content);
    case "gradle":
      return baseName === "settings.gradle" || baseName === "settings.gradle.kts"
        ? gradleName(content)
        : undefined;
    case "composer":
      return npmName(content); // composer.json carries a top-level "name" string like package.json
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
  const ecosystem = ecosystemOf(baseNameOfPath(normalized));
  return ecosystem !== undefined && !isIgnoredLocation(normalized, ecosystem);
}

/**
 * Finds the package manifests among the inventory entries. The result is sorted by manifest
 * path (byte order), so it does not depend on the order the inventory was walked in.
 */
export function detectPackageManifests(entries: readonly ManifestSource[]): PackageManifest[] {
  const manifests: PackageManifest[] = [];
  for (const entry of entries) {
    const baseName = baseNameOfPath(entry.relativePath);
    const ecosystem = ecosystemOf(baseName);
    if (ecosystem === undefined || isIgnoredLocation(entry.relativePath, ecosystem)) continue;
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
