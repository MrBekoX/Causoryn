import { readCsproj } from "./insights-csproj.js";
import {
  cmp,
  posixBase,
  posixDir,
  type Ecosystem,
  type ManifestFile,
} from "./insights-graph-shared.js";
import {
  asStringArray,
  asTable,
  parseToml,
  type TomlTable,
  type TomlValue,
} from "./insights-toml.js";

/**
 * Manifest readers for the WP9b insights. Input is text the caller already read (bounded);
 * nothing here touches the filesystem. Every parser degrades to warnings, never throws.
 */

export type DependencySection =
  | "dependencies"
  | "devDependencies"
  | "peerDependencies"
  | "optionalDependencies"
  | "buildDependencies"
  | "indirect";

export interface DeclaredDependency {
  readonly name: string;
  readonly section: DependencySection;
  readonly spec?: string;
}

/** Entry points a package manifest declares (npm `main`/`exports`/`bin`/`scripts`, Python scripts). */
export interface ManifestEntries {
  /** Library-facing entries: main, module, types, browser, exports. */
  readonly public: readonly string[];
  /** Executable entries: bin. */
  readonly bin: readonly string[];
  /** Whitespace tokens of npm scripts that may name files. */
  readonly scriptTokens: readonly string[];
  /** Python `module[:attr]` entry-point modules (project.scripts, gui-scripts). */
  readonly pythonModules: readonly string[];
}

export interface ParsedManifest {
  readonly relativePath: string;
  readonly dir: string;
  readonly ecosystem: Ecosystem;
  readonly kind: "package.json" | "csproj" | "pyproject.toml" | "requirements.txt" | "go.mod" | "Cargo.toml";
  readonly name?: string;
  readonly dependencies: readonly DeclaredDependency[];
  readonly entries: ManifestEntries;
  /** C# only: whether the project is a known executable. */
  readonly outputType: "exe" | "library" | "unknown";
  /** Go only: the module path (own-module imports are internal). */
  readonly modulePath?: string;
  /** Cargo only: `[lib] name`, when it differs from the package name. */
  readonly libName?: string;
  readonly warnings: readonly string[];
}

export interface ParsedManifestSet {
  readonly manifests: readonly ParsedManifest[];
  readonly warnings: readonly string[];
}

const NO_ENTRIES: ManifestEntries = { public: [], bin: [], scriptTokens: [], pythonModules: [] };

function base(
  file: ManifestFile,
  ecosystem: Ecosystem,
  kind: ParsedManifest["kind"],
): Omit<ParsedManifest, "dependencies" | "warnings" | "entries" | "outputType"> {
  return { relativePath: file.relativePath, dir: posixDir(file.relativePath), ecosystem, kind };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringsDeep(value: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsDeep(item, out, depth + 1);
  else if (isRecord(value)) for (const item of Object.values(value)) stringsDeep(item, out, depth + 1);
}

function parsePackageJson(file: ManifestFile): ParsedManifest {
  const warnings: string[] = [];
  let doc: unknown;
  try {
    doc = JSON.parse(file.content);
  } catch {
    warnings.push(`${file.relativePath}: package.json is not valid JSON; ignored`);
    doc = {};
  }
  const record = isRecord(doc) ? doc : {};
  const dependencies: DeclaredDependency[] = [];
  const sections: readonly DependencySection[] = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ];
  for (const section of sections) {
    const table = record[section];
    if (!isRecord(table)) continue;
    for (const [name, spec] of Object.entries(table)) {
      dependencies.push({
        name,
        section,
        ...(typeof spec === "string" ? { spec } : {}),
      });
    }
  }
  const publicEntries: string[] = [];
  for (const key of ["main", "module", "types", "typings", "browser", "exports"]) {
    stringsDeep(record[key], publicEntries);
  }
  const bin: string[] = [];
  stringsDeep(record["bin"], bin);
  const scriptTokens: string[] = [];
  if (isRecord(record["scripts"])) {
    for (const script of Object.values(record["scripts"])) {
      if (typeof script !== "string") continue;
      for (const token of script.split(/\s+/)) {
        const cleaned = token.replace(/^["']|["']$/g, "");
        if (cleaned.length > 0 && cleaned.length <= 512 && !cleaned.startsWith("-")) {
          scriptTokens.push(cleaned);
        }
      }
    }
  }
  return {
    ...base(file, "npm", "package.json"),
    ...(typeof record["name"] === "string" ? { name: record["name"] } : {}),
    dependencies,
    entries: {
      public: publicEntries.filter((entry) => entry.length <= 512),
      bin,
      scriptTokens,
      pythonModules: [],
    },
    outputType: "unknown",
    warnings,
  };
}

function parseCsproj(file: ManifestFile): ParsedManifest {
  const info = readCsproj(file.content, file.relativePath);
  return {
    ...base(file, "nuget", "csproj"),
    dependencies: info.dependencies,
    entries: NO_ENTRIES,
    outputType: info.outputType,
    warnings: info.warnings,
  };
}

const PEP508_NAME = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/;

function pep508(line: string): string | undefined {
  const name = PEP508_NAME.exec(line)?.[1];
  return name === undefined || name.length > 214 ? undefined : name;
}

function pythonSection(group: string): DependencySection {
  return /dev|test|lint|doc|ci|typing|format/i.test(group) ? "devDependencies" : "optionalDependencies";
}

const MAX_REQUIREMENT_LINE = 4096;

/** pip comments start at a `#` that opens the line or follows whitespace; one linear scan. */
function stripInlineComment(line: string): string {
  for (let hash = line.indexOf("#"); hash >= 0; hash = line.indexOf("#", hash + 1)) {
    if (hash === 0 || /\s/.test(line.charAt(hash - 1))) return line.slice(0, hash);
  }
  return line;
}

function parseRequirements(file: ManifestFile): ParsedManifest {
  const dependencies: DeclaredDependency[] = [];
  const section: DependencySection = /dev|test|lint|doc/i.test(posixBase(file.relativePath))
    ? "devDependencies"
    : "dependencies";
  for (const raw of file.content.split(/\r?\n/)) {
    const line = stripInlineComment(raw.length > MAX_REQUIREMENT_LINE ? raw.slice(0, MAX_REQUIREMENT_LINE) : raw).trim();
    if (line.length === 0 || line.startsWith("-")) continue;
    if (/^(https?|git\+|file:)/i.test(line)) continue;
    const name = pep508(line);
    if (name !== undefined) dependencies.push({ name, section });
  }
  return {
    ...base(file, "pypi", "requirements.txt"),
    dependencies,
    entries: NO_ENTRIES,
    outputType: "unknown",
    warnings: [],
  };
}

function parsePyproject(file: ManifestFile): ParsedManifest {
  const { table, warnings } = parseToml(file.content);
  const dependencies: DeclaredDependency[] = [];
  const project = asTable(table["project"]);
  for (const line of asStringArray(project?.["dependencies"])) {
    const name = pep508(line);
    if (name !== undefined) dependencies.push({ name, section: "dependencies" });
  }
  const optional = asTable(project?.["optional-dependencies"]);
  for (const [group, lines] of Object.entries(optional ?? {})) {
    for (const line of asStringArray(lines)) {
      const name = pep508(line);
      if (name !== undefined) dependencies.push({ name, section: pythonSection(group) });
    }
  }
  const groups = asTable(table["dependency-groups"]);
  for (const [group, lines] of Object.entries(groups ?? {})) {
    for (const line of asStringArray(lines)) {
      const name = pep508(line);
      if (name !== undefined) dependencies.push({ name, section: pythonSection(group) });
    }
  }
  const build = asTable(table["build-system"]);
  for (const line of asStringArray(build?.["requires"])) {
    const name = pep508(line);
    if (name !== undefined) dependencies.push({ name, section: "buildDependencies" });
  }
  const poetry = asTable(asTable(table["tool"])?.["poetry"]);
  const poetryTables: Array<[TomlValue | undefined, DependencySection]> = [
    [poetry?.["dependencies"], "dependencies"],
    [poetry?.["dev-dependencies"], "devDependencies"],
  ];
  for (const group of Object.values(asTable(poetry?.["group"]) ?? {})) {
    poetryTables.push([asTable(group)?.["dependencies"], "devDependencies"]);
  }
  for (const [entries, section] of poetryTables) {
    for (const name of Object.keys(asTable(entries) ?? {})) {
      if (name.toLowerCase() !== "python") dependencies.push({ name, section });
    }
  }
  const pythonModules: string[] = [];
  for (const scripts of [project?.["scripts"], project?.["gui-scripts"], poetry?.["scripts"]]) {
    for (const value of Object.values(asTable(scripts) ?? {})) {
      if (typeof value === "string") pythonModules.push(value.split(":")[0]?.trim() ?? "");
    }
  }
  const nameValue = project?.["name"] ?? poetry?.["name"];
  return {
    ...base(file, "pypi", "pyproject.toml"),
    ...(typeof nameValue === "string" ? { name: nameValue } : {}),
    dependencies,
    entries: { ...NO_ENTRIES, pythonModules: pythonModules.filter((module) => module.length > 0) },
    outputType: "unknown",
    warnings: warnings.map((warning) => `${file.relativePath}: ${warning}`),
  };
}

const INDIRECT_WORD = "indirect";

/** Same character set as the JS regex class `\s`. */
function isJsWhitespace(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** Same character set as the regex class `\w` (what `\b` looks at without the `u` flag). */
function isWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f
  );
}

/**
 * True when any `//` comment opener in `text` (the first one is at `first`, -1 for none) is
 * followed by optional whitespace and the word `indirect`. A plain character scan, no regex:
 * each opener skips the whitespace run right after it and then compares at most 8 characters.
 * The runs are disjoint, because the next opener starts with `/`, which is not whitespace, so it
 * lies beyond the run of the previous one; and `indexOf` resumes one character after the previous
 * opener, so it covers each character at most twice. Total work is O(text.length).
 */
function hasIndirectMarker(text: string, first: number): boolean {
  for (let at = first; at >= 0; at = text.indexOf("//", at + 1)) {
    let i = at + 2;
    while (i < text.length && isJsWhitespace(text.charCodeAt(i))) i += 1;
    if (!text.startsWith(INDIRECT_WORD, i)) continue;
    const end = i + INDIRECT_WORD.length;
    if (end >= text.length || !isWordCode(text.charCodeAt(end))) return true;
  }
  return false;
}

function parseGoMod(file: ManifestFile): ParsedManifest {
  const dependencies: DeclaredDependency[] = [];
  let modulePath: string | undefined;
  let inRequire = false;
  const pushRequire = (text: string): void => {
    const commentStart = text.indexOf("//");
    const indirect = hasIndirectMarker(text, commentStart);
    const match = /^\s*(\S+)\s+(v\S+)/.exec(commentStart < 0 ? text : text.slice(0, commentStart));
    if (match?.[1] !== undefined) {
      dependencies.push({
        name: match[1],
        section: indirect ? "indirect" : "dependencies",
        ...(match[2] === undefined ? {} : { spec: match[2] }),
      });
    }
  };
  for (const raw of file.content.split(/\r?\n/)) {
    const line = raw.trim();
    if (inRequire) {
      if (line.startsWith(")")) inRequire = false;
      else if (line.length > 0 && !line.startsWith("//")) pushRequire(line);
      continue;
    }
    const moduleMatch = /^module\s+("?)([^\s"]+)\1/.exec(line);
    if (moduleMatch?.[2] !== undefined) modulePath = moduleMatch[2];
    else if (/^require\s*\($/.test(line)) inRequire = true;
    else if (line.startsWith("require ")) pushRequire(line.slice("require ".length));
  }
  return {
    ...base(file, "go", "go.mod"),
    ...(modulePath === undefined ? {} : { name: modulePath, modulePath }),
    dependencies,
    entries: NO_ENTRIES,
    outputType: "unknown",
    warnings: [],
  };
}

const CARGO_SECTIONS: ReadonlyArray<readonly [string, DependencySection]> = [
  ["dependencies", "dependencies"],
  ["dev-dependencies", "devDependencies"],
  ["build-dependencies", "buildDependencies"],
];

function cargoTableDeps(table: TomlTable | undefined, out: DeclaredDependency[]): void {
  for (const [key, section] of CARGO_SECTIONS) {
    const deps = asTable(table?.[key]);
    for (const [name, value] of Object.entries(deps ?? {})) {
      const spec = typeof value === "string" ? value : undefined;
      out.push({ name, section, ...(spec === undefined ? {} : { spec }) });
    }
  }
}

function parseCargo(file: ManifestFile): ParsedManifest {
  const { table, warnings } = parseToml(file.content);
  const dependencies: DeclaredDependency[] = [];
  cargoTableDeps(table, dependencies);
  for (const target of Object.values(asTable(table["target"]) ?? {})) {
    cargoTableDeps(asTable(target), dependencies);
  }
  const packageName = asTable(table["package"])?.["name"];
  const libName = asTable(table["lib"])?.["name"];
  return {
    ...base(file, "cargo", "Cargo.toml"),
    ...(typeof packageName === "string" ? { name: packageName } : {}),
    ...(typeof libName === "string" ? { libName } : {}),
    dependencies,
    entries: NO_ENTRIES,
    outputType: "unknown",
    warnings: warnings.map((warning) => `${file.relativePath}: ${warning}`),
  };
}

/** Declared dependencies analysed per manifest; the rest are dropped with a warning (bounds findings and memory). */
export const MAX_DEPENDENCIES_PER_MANIFEST = 5000;
/** Longest dependency name kept (the PyPI limit); longer names are hostile or broken, never real packages. */
export const MAX_DEPENDENCY_NAME_LENGTH = 214;

function boundDependencies(manifest: ParsedManifest): ParsedManifest {
  const warnings = [...manifest.warnings];
  let dependencies = manifest.dependencies;
  const tooLong = dependencies.filter((dep) => dep.name.length > MAX_DEPENDENCY_NAME_LENGTH).length;
  if (tooLong > 0) {
    dependencies = dependencies.filter((dep) => dep.name.length <= MAX_DEPENDENCY_NAME_LENGTH);
    warnings.push(
      `${manifest.relativePath}: ${String(tooLong)} dependency name(s) too long (over ${String(MAX_DEPENDENCY_NAME_LENGTH)} characters) were ignored`,
    );
  }
  if (dependencies.length > MAX_DEPENDENCIES_PER_MANIFEST) {
    warnings.push(
      `${manifest.relativePath}: ${String(dependencies.length)} dependencies declared; only the first ${String(MAX_DEPENDENCIES_PER_MANIFEST)} were analyzed and ${String(dependencies.length - MAX_DEPENDENCIES_PER_MANIFEST)} dependencies were ignored`,
    );
    dependencies = dependencies.slice(0, MAX_DEPENDENCIES_PER_MANIFEST);
  }
  // Dependencies only change together with a new warning.
  return warnings.length === manifest.warnings.length ? manifest : { ...manifest, dependencies, warnings };
}

function parseOne(file: ManifestFile, name: string): ParsedManifest | undefined {
  if (name === "package.json") return parsePackageJson(file);
  if (/\.csproj$/i.test(name)) return parseCsproj(file);
  if (name === "pyproject.toml") return parsePyproject(file);
  if (/^requirements[^/]*\.txt$/i.test(name) || /-requirements\.txt$/i.test(name)) return parseRequirements(file);
  if (name === "go.mod") return parseGoMod(file);
  if (name === "Cargo.toml") return parseCargo(file);
  return undefined;
}

/** Parses the supported manifests; unsupported file names become warnings. Output is sorted by path. */
export function parseManifests(files: readonly ManifestFile[]): ParsedManifestSet {
  const manifests: ParsedManifest[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const path = file.relativePath.replace(/\\/g, "/");
    if (seen.has(path)) continue;
    seen.add(path);
    const parsed = parseOne({ relativePath: path, content: file.content }, posixBase(path));
    if (parsed === undefined) warnings.push(`unsupported manifest ignored: ${path}`);
    else manifests.push(boundDependencies(parsed));
  }
  manifests.sort((a, b) => cmp(a.relativePath, b.relativePath));
  for (const manifest of manifests) warnings.push(...manifest.warnings);
  return { manifests, warnings: warnings.sort(cmp) };
}
