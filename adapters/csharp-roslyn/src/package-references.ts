/**
 * The direct references a C# project declares in its own files: literal
 * `PackageReference` id/version pairs and `ProjectReference` targets, read from
 * the project file and its nearest `Directory.Build.props` through a
 * {@link ProjectFileSource}.
 *
 * Purpose: a commit analysis may use the working tree's NuGet restore output
 * only when it provably belongs to the commit, which means comparing what the
 * restore resolved with what the commit declares (nuget-restore-match.ts).
 * That comparison is only sound for plain declarations, so anything this
 * static reader cannot evaluate - conditions, MSBuild expressions, wildcards
 * or ranges, central package management (no literal `Version`), `Update` /
 * `Remove` / `VersionOverride`, `<Choose>` blocks, plain `<Import>` - makes the
 * project `unverifiable` with a short reason, and the restore output is not
 * used. No path outside the workspace appears in a reason.
 */
import { posix as pathPosix } from "node:path";
import {
  attribute,
  childrenNamed,
  conditionOf,
  hasPlainImports,
  isUnevaluated,
  snippet,
  splitItemList,
} from "./msbuild-eval.js";
import { MsbuildXmlError, parseMsbuildXml, type XmlElement } from "./msbuild-xml.js";
import { findNearestPropsFile, type ProjectFileSource } from "./project-file-source.js";
import { MAX_PROJECT_FILE_BYTES } from "./types.js";

/** What a project declares about its direct references. */
export interface DeclaredProjectInputs {
  readonly projectPath: string;
  /** Lower-case package id -> normalized version. */
  readonly packages: ReadonlyMap<string, string>;
  /** Lower-case package id -> id as written (for messages). */
  readonly packageIds: ReadonlyMap<string, string>;
  /** Normalized, lower-case, workspace-relative paths of the referenced project files (sorted). */
  readonly projectReferences: readonly string[];
  /** The literal target frameworks (`TargetFramework` / `TargetFrameworks`), lower-case, sorted; empty when unverifiable. */
  readonly targetFrameworks: readonly string[];
  /** Why the declarations cannot be compared with a restore output; undefined when they can. */
  readonly unverifiable: string | undefined;
}

const MAX_PACKAGE_ID_CHARS = 100;
const NUGET_VERSION_PATTERN =
  /^(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z][0-9A-Za-z.-]{0,99}))?(?:\+[0-9A-Za-z.-]{1,100})?$/;

/**
 * NuGet's normalized form of a plain version: three numeric parts (a fourth
 * only when not zero), a lower-case prerelease label, no build metadata.
 * Undefined for anything that is not a plain version (ranges, floating `*`,
 * expressions).
 */
export function normalizeNuGetVersion(raw: string): string | undefined {
  const match = NUGET_VERSION_PATTERN.exec(raw.trim());
  if (match === null) return undefined;
  const numbers = [match[1], match[2], match[3], match[4]].map((part) => Number(part ?? "0"));
  const core = numbers.slice(0, 3).join(".");
  const revision = numbers[3] ?? 0;
  const label = match[5];
  return `${core}${revision === 0 ? "" : `.${String(revision)}`}${label === undefined ? "" : `-${label.toLowerCase()}`}`;
}

function readXml(source: ProjectFileSource, path: string): XmlElement | string {
  const text = source.readText(path, MAX_PROJECT_FILE_BYTES);
  if (text === null) return `${path} could not be read safely`;
  try {
    return parseMsbuildXml(text);
  } catch (error) {
    return `${path} is not valid MSBuild XML${error instanceof MsbuildXmlError ? "" : " (unexpected parse failure)"}`;
  }
}

interface Declarations {
  readonly packages: Map<string, string>;
  readonly packageIds: Map<string, string>;
  readonly projectReferences: Set<string>;
}

/** Collects the items of one project XML root; returns the reason it cannot be evaluated, if any. */
function collectDeclarations(
  root: XmlElement,
  path: string,
  projectDir: string,
  into: Declarations,
): string | undefined {
  if (hasPlainImports(root)) return `<Import> elements in ${path} are not followed`;
  if (childrenNamed(root, "Choose").length > 0) return `a <Choose> block in ${path} is not evaluated`;
  for (const group of childrenNamed(root, "ItemGroup")) {
    for (const item of group.children) {
      const kind = item.name.toLowerCase();
      if (kind !== "packagereference" && kind !== "projectreference") continue;
      const label = kind === "packagereference" ? "PackageReference" : "ProjectReference";
      if (conditionOf(group) !== null || conditionOf(item) !== null) {
        return `a conditional ${label} in ${path} is not evaluated`;
      }
      if (attribute(item, "Update") !== undefined || attribute(item, "Remove") !== undefined) {
        return `${label} Update/Remove items in ${path} are not evaluated`;
      }
      const include = attribute(item, "Include");
      if (include === undefined) return `a ${label} without Include in ${path} is not evaluated`;
      const specs = splitItemList(include);
      if (specs.some((spec) => isUnevaluated(spec) || spec.includes("*") || spec.includes("?"))) {
        return `${label} '${snippet(include)}' in ${path} is an MSBuild expression or wildcard`;
      }
      const reason =
        kind === "packagereference"
          ? addPackageReference(item, specs, path, into)
          : addProjectReferences(specs, path, projectDir, into.projectReferences);
      if (reason !== undefined) return reason;
    }
  }
  return undefined;
}

function addPackageReference(
  item: XmlElement,
  ids: readonly string[],
  path: string,
  into: Declarations,
): string | undefined {
  if (attribute(item, "VersionOverride") !== undefined || childrenNamed(item, "VersionOverride").length > 0) {
    return `a PackageReference with VersionOverride in ${path} is not evaluated`;
  }
  const versionChild = childrenNamed(item, "Version")[0];
  if (versionChild !== undefined && conditionOf(versionChild) !== null) {
    return `a conditional PackageReference Version in ${path} is not evaluated`;
  }
  const rawVersion = (attribute(item, "Version") ?? versionChild?.text ?? "").trim();
  const label = snippet(ids.join(";"));
  if (rawVersion.length === 0) {
    return `PackageReference '${label}' in ${path} has no literal Version (central package management or an unset version)`;
  }
  if (isUnevaluated(rawVersion)) {
    return `PackageReference Version '${snippet(rawVersion)}' of '${label}' in ${path} is an MSBuild expression`;
  }
  const version = normalizeNuGetVersion(rawVersion);
  if (version === undefined) {
    return `PackageReference Version '${snippet(rawVersion)}' of '${label}' in ${path} is not a plain version number`;
  }
  for (const id of ids) {
    if (id.length > MAX_PACKAGE_ID_CHARS) return `a PackageReference id in ${path} is longer than ${String(MAX_PACKAGE_ID_CHARS)} characters`;
    const key = id.toLowerCase();
    const existing = into.packages.get(key);
    if (existing !== undefined && existing !== version) {
      return `PackageReference '${snippet(id)}' is declared with different versions`;
    }
    into.packages.set(key, version);
    into.packageIds.set(key, id);
  }
  return undefined;
}

function addProjectReferences(
  specs: readonly string[],
  path: string,
  projectDir: string,
  references: Set<string>,
): string | undefined {
  for (const spec of specs) {
    const raw = spec.replace(/\\/g, "/");
    if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) {
      return `an absolute ProjectReference '${snippet(spec)}' in ${path} is not evaluated`;
    }
    const joined = pathPosix.normalize(projectDir === "." ? raw : `${projectDir}/${raw}`);
    if (joined === ".." || joined.startsWith("../")) {
      return `ProjectReference '${snippet(spec)}' in ${path} points outside the workspace`;
    }
    references.add(joined.toLowerCase());
  }
  return undefined;
}

/**
 * The target frameworks the project files declare literally, in MSBuild's
 * evaluation order (the props first, the project last; the last definition of
 * a property wins, and `TargetFrameworks` takes precedence over
 * `TargetFramework`), or the reason they cannot be known statically.
 */
function declaredTargetFrameworks(
  files: ReadonlyArray<{ readonly path: string; readonly root: XmlElement }>,
): string[] | string {
  const values = new Map<string, string>();
  for (const file of files) {
    for (const group of childrenNamed(file.root, "PropertyGroup")) {
      for (const property of group.children) {
        const name = property.name.toLowerCase();
        if (name !== "targetframework" && name !== "targetframeworks") continue;
        if (conditionOf(group) !== null || conditionOf(property) !== null) {
          return `a conditional ${property.name} in ${file.path} is not evaluated`;
        }
        const value = property.text.trim();
        if (isUnevaluated(value)) {
          return `${property.name} '${snippet(value)}' in ${file.path} is an MSBuild expression`;
        }
        values.set(name, value);
      }
    }
  }
  const chosen = [values.get("targetframeworks"), values.get("targetframework")].find(
    (value) => value !== undefined && value.length > 0,
  );
  const frameworks = [...new Set((chosen ?? "").split(";").map((part) => part.trim().toLowerCase()).filter((part) => part.length > 0))];
  if (frameworks.length === 0) return "the commit declares no literal target framework (TargetFramework or TargetFrameworks)";
  return frameworks.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The declared direct references of `projectPath` (a workspace-relative
 * `.csproj` path) in `source`, or the reason they cannot be compared.
 */
export function declaredInputsOf(source: ProjectFileSource, projectPath: string): DeclaredProjectInputs {
  const projectDir = pathPosix.dirname(projectPath);
  const declarations: Declarations = { packages: new Map(), packageIds: new Map(), projectReferences: new Set() };
  const unverifiable = (reason: string): DeclaredProjectInputs => ({
    projectPath,
    packages: new Map(),
    packageIds: new Map(),
    projectReferences: [],
    targetFrameworks: [],
    unverifiable: reason,
  });

  const files: Array<{ readonly path: string; readonly root: XmlElement }> = [];
  const nearestProps = findNearestPropsFile(source, projectDir);
  if (nearestProps?.state === "unsafe") return unverifiable(`${nearestProps.path} could not be read safely`);
  for (const path of nearestProps === null ? [projectPath] : [nearestProps.path, projectPath]) {
    const root = readXml(source, path);
    if (typeof root === "string") return unverifiable(root);
    files.push({ path, root });
  }
  for (const file of files) {
    const reason = collectDeclarations(file.root, file.path, projectDir, declarations);
    if (reason !== undefined) return unverifiable(reason);
  }
  const targetFrameworks = declaredTargetFrameworks(files);
  if (typeof targetFrameworks === "string") return unverifiable(targetFrameworks);
  return {
    projectPath,
    packages: declarations.packages,
    packageIds: declarations.packageIds,
    projectReferences: [...declarations.projectReferences].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    targetFrameworks,
    unverifiable: undefined,
  };
}
