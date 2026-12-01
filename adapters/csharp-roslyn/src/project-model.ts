/**
 * MSBuild project model for the Roslyn worker: which SDK-style project owns
 * each C# source file, which `global using` directives the .NET SDK generates
 * for that project, and its ProjectReference edges.
 *
 * Sources of truth for the SDK behavior that is modeled here:
 * - Implicit global usings per SDK: Microsoft Learn, ".NET project SDKs —
 *   Implicit using directives",
 *   https://learn.microsoft.com/dotnet/core/project-sdk/overview#implicit-using-directives
 * - `System.Net.Http` is not added for .NET Framework target frameworks
 *   (.NET 8 SDK and later): Microsoft Learn,
 *   https://learn.microsoft.com/dotnet/core/compatibility/sdk/8.0/implicit-global-using-netfx
 * - `ImplicitUsings` values (`true`/`enable`) and the `Using` item with its
 *   `Alias`/`Static` metadata: Microsoft Learn, "MSBuild reference for .NET SDK
 *   projects", https://learn.microsoft.com/dotnet/core/project-sdk/msbuild-props#implicitusings
 *   and https://learn.microsoft.com/dotnet/core/project-sdk/msbuild-props#using
 *
 * Evaluation order mirrors MSBuild: `Directory.Build.props` is imported before
 * the SDK props (so its `Using Remove` cannot remove SDK defaults), the SDK's
 * implicit `Using` items come next, then the project file body. Properties are
 * last-definition-wins with case-insensitive names and values, exactly like the
 * SDK's `'$(ImplicitUsings)' == 'enable'` conditions.
 *
 * Safety: every read is strictly read-only, bounded, symlink-free and inside the
 * workspace root (safe-fs.ts). `Directory.Build.props` is searched from the
 * project directory up to the workspace root and never above it. MSBuild
 * conditions (other than a simple comparison of a modeled property), property
 * functions, `<Choose>` blocks and `<Import>`ed files are not evaluated; when
 * they touch a modeled setting an explicit warning says so.
 *
 * Determinism: source paths, projects and directives are processed in ordinal
 * order; warnings are emitted in that order.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, posix as pathPosix } from "node:path";
import {
  ASSEMBLY_NAME_PATTERN,
  collectItems,
  evaluateProperties,
  hasPlainImports,
  snippet,
  type ParsedFile,
} from "./msbuild-eval.js";
import { MsbuildXmlError, parseMsbuildXml } from "./msbuild-xml.js";
import {
  isInsideRealDir,
  isLinkFreeBelow,
  isSamePath,
  readBoundedFileNoFollow,
  resolveSafeRealRoot,
} from "./safe-fs.js";
import { resolveProjectGlobalUsings } from "./sdk-global-usings.js";
import {
  MAX_CSHARP_PROJECTS,
  MAX_PROJECT_FILE_BYTES,
  MAX_PROJECT_REFERENCES_PER_PROJECT,
  type CSharpProjectDiscoveryResult,
  type CSharpProjectSpec,
} from "./types.js";

const PROJECT_EXTENSION = ".csproj";
const DIRECTORY_BUILD_PROPS = "Directory.Build.props";
const MAX_DIRECTORY_PROBES = 20_000;

/* ------------------------------------------------------------------ */
/* File discovery (read-only, inside the workspace root)               */
/* ------------------------------------------------------------------ */

function absoluteOf(realRoot: string, relativePosix: string): string {
  return relativePosix.length === 0 ? realRoot : join(realRoot, ...relativePosix.split("/"));
}

/**
 * A real directory under the root reached without any symbolic link: the leaf
 * is no link, and its real path equals the lexical path below the real root,
 * so no intermediate component is a link either.
 */
function isSafeDirectory(realRoot: string, relativeDir: string): boolean {
  const absolute = absoluteOf(realRoot, relativeDir);
  // Every component is inspected without following links before realpath runs.
  if (!isLinkFreeBelow(realRoot, absolute, "directory")) return false;
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const real = realpathSync(absolute);
    return isInsideRealDir(realRoot, real) && isSamePath(real, absolute);
  } catch {
    return false;
  }
}

/** `missing` when nothing is there; `unsafe` for a link or a non-regular file. */
function regularFileState(absolute: string): "file" | "missing" | "unsafe" {
  try {
    const stat = lstatSync(absolute);
    return !stat.isSymbolicLink() && stat.isFile() ? "file" : "unsafe";
  } catch {
    return "missing";
  }
}

function isRegularFile(absolute: string): boolean {
  try {
    const stat = lstatSync(absolute);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function readProjectFile(
  realRoot: string,
  relativePath: string,
  label: string,
  warnings: string[],
): ParsedFile | null {
  const content = readBoundedFileNoFollow(absoluteOf(realRoot, relativePath), realRoot, MAX_PROJECT_FILE_BYTES);
  if (content === null) {
    warnings.push(
      `${label}: ${relativePath} could not be read safely (missing, a symbolic link, outside the workspace or larger than ${String(MAX_PROJECT_FILE_BYTES)} bytes); its settings were not modeled`,
    );
    return null;
  }
  try {
    return { relativePath, root: parseMsbuildXml(content) };
  } catch (error) {
    const reason = error instanceof MsbuildXmlError ? error.message : "unexpected parse failure";
    warnings.push(`${label}: ${relativePath} is not valid MSBuild XML (${reason}); its settings were not modeled`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

/**
 * Builds the worker `projects` model for the given workspace-relative C# source
 * paths. Returns no projects (single shared compilation, the historical
 * behavior) when the root is unusable or no source lies under a `.csproj`.
 */
export function resolveCSharpProjects(
  rootDir: string,
  sourcePaths: readonly string[],
): CSharpProjectDiscoveryResult {
  const warnings: string[] = [];
  const realRoot = resolveSafeRealRoot(rootDir);
  if (realRoot === null || sourcePaths.length === 0) {
    return { projects: [], warnings };
  }

  // 1) Owning project of every source: nearest ancestor directory that holds a .csproj.
  const projectInDirectory = new Map<string, string | null>();
  let probes = 0;
  let probeLimitReported = false;
  const projectFileIn = (relativeDir: string): string | null => {
    const cached = projectInDirectory.get(relativeDir);
    if (cached !== undefined) return cached;
    if (probes >= MAX_DIRECTORY_PROBES) {
      if (!probeLimitReported) {
        probeLimitReported = true;
        warnings.push(
          `C# project discovery stopped after ${String(MAX_DIRECTORY_PROBES)} directories; remaining sources were analyzed without a project model`,
        );
      }
      return null;
    }
    probes += 1;
    let found: string | null = null;
    if (isSafeDirectory(realRoot, relativeDir)) {
      let names: string[] = [];
      try {
        names = readdirSync(absoluteOf(realRoot, relativeDir));
      } catch {
        names = [];
      }
      const candidates = names
        .filter(
          (name) =>
            name.length > PROJECT_EXTENSION.length &&
            name.toLowerCase().endsWith(PROJECT_EXTENSION) &&
            isRegularFile(join(absoluteOf(realRoot, relativeDir), name)),
        )
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const first = candidates[0];
      if (first !== undefined) {
        found = relativeDir.length === 0 ? first : `${relativeDir}/${first}`;
        if (candidates.length > 1) {
          warnings.push(
            `C# project discovery: '${relativeDir.length === 0 ? "." : snippet(relativeDir)}' contains ${String(candidates.length)} project files; '${snippet(first)}' owns its sources and the others were ignored`,
          );
        }
      }
    }
    projectInDirectory.set(relativeDir, found);
    return found;
  };

  const owned = new Set<string>();
  for (const sourcePath of [...sourcePaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    let directory = pathPosix.dirname(sourcePath);
    for (;;) {
      const relativeDir = directory === "." ? "" : directory;
      const project = projectFileIn(relativeDir);
      if (project !== null) {
        owned.add(project);
        break;
      }
      if (relativeDir.length === 0) break;
      directory = pathPosix.dirname(directory);
    }
  }

  let projectPaths = [...owned].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (projectPaths.length > MAX_CSHARP_PROJECTS) {
    warnings.push(
      `C# project discovery found ${String(projectPaths.length)} projects; only the first ${String(MAX_CSHARP_PROJECTS)} are modeled`,
    );
    projectPaths = projectPaths.slice(0, MAX_CSHARP_PROJECTS);
  }
  const ownedPaths = new Set(projectPaths);
  // Case-insensitive fallback (Windows-authored references) only when unambiguous.
  const ownedByLowerPath = new Map<string, string | null>();
  for (const path of projectPaths) {
    const key = path.toLowerCase();
    ownedByLowerPath.set(key, ownedByLowerPath.has(key) ? null : path);
  }
  const resolveOwned = (candidate: string): string | undefined =>
    ownedPaths.has(candidate) ? candidate : (ownedByLowerPath.get(candidate.toLowerCase()) ?? undefined);

  // 2) Evaluate every owning project.
  const parsedProps = new Map<string, ParsedFile | null>();
  const projects: CSharpProjectSpec[] = [];
  for (const projectPath of projectPaths) {
    const label = `C# project '${projectPath}'`;
    const projectDir = pathPosix.dirname(projectPath);
    const parsedProject = readProjectFile(realRoot, projectPath, label, warnings);
    if (parsedProject === null) {
      projects.push({ path: projectPath, globalUsings: [], projectReferences: [] });
      continue;
    }

    // Nearest Directory.Build.props between the project directory and the root
    // (inclusive). MSBuild stops at the nearest one, so an unsafe nearest file
    // (a link, a directory, an unsafe parent) stops the search with a warning
    // instead of silently falling back to a farther ancestor's props.
    let propsFile: ParsedFile | null = null;
    let cursor = projectDir;
    for (;;) {
      const relativeDir = cursor === "." ? "" : cursor;
      const candidate = relativeDir.length === 0 ? DIRECTORY_BUILD_PROPS : `${relativeDir}/${DIRECTORY_BUILD_PROPS}`;
      const state = regularFileState(absoluteOf(realRoot, candidate));
      if (state !== "missing") {
        if (state === "unsafe" || !isSafeDirectory(realRoot, relativeDir)) {
          warnings.push(
            `${label}: ${candidate} is not a regular file reached without symbolic links; it was not read and its settings were not modeled`,
          );
          break;
        }
        if (!parsedProps.has(candidate)) {
          parsedProps.set(candidate, readProjectFile(realRoot, candidate, `C# props '${candidate}'`, warnings));
        }
        propsFile = parsedProps.get(candidate) ?? null;
        break;
      }
      if (relativeDir.length === 0) break;
      cursor = pathPosix.dirname(cursor);
    }

    const properties = new Map<string, string>();
    if (propsFile !== null) evaluateProperties(propsFile, label, properties, warnings);
    evaluateProperties(parsedProject, label, properties, warnings);

    const propsItems = propsFile !== null ? collectItems(propsFile, label, warnings) : null;
    const projectItems = collectItems(parsedProject, label, warnings);
    for (const file of [propsFile, parsedProject]) {
      if (file !== null && hasPlainImports(file.root)) {
        warnings.push(
          `${label}: <Import> elements in ${file.relativePath} are not followed; settings in imported files were not modeled`,
        );
      }
    }

    // ProjectReference → owning projects of the analysis set. Items of an
    // imported file (Directory.Build.props) resolve against the project
    // directory, like every MSBuild item Include.
    const projectReferences = new Set<string>();
    for (const include of [...(propsItems?.projectReferences ?? []), ...projectItems.projectReferences]) {
      const raw = include.replace(/\\/g, "/");
      if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) {
        warnings.push(`${label}: absolute ProjectReference '${snippet(include)}' is not modeled; skipped`);
        continue;
      }
      const joined = pathPosix.normalize(projectDir === "." ? raw : `${projectDir}/${raw}`);
      if (joined === ".." || joined.startsWith("../")) {
        warnings.push(`${label}: ProjectReference '${snippet(include)}' points outside the workspace; skipped`);
        continue;
      }
      const target = resolveOwned(joined);
      if (target !== undefined && target !== projectPath) projectReferences.add(target);
    }

    const assemblyNameValue = properties.get("assemblyname")?.trim();
    const assemblyName =
      assemblyNameValue !== undefined && ASSEMBLY_NAME_PATTERN.test(assemblyNameValue) ? assemblyNameValue : undefined;

    let sortedReferences = [...projectReferences].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (sortedReferences.length > MAX_PROJECT_REFERENCES_PER_PROJECT) {
      // Same reason as the global using limit: the worker rejects the whole request above it.
      warnings.push(
        `${label}: ${String(sortedReferences.length)} project references exceed the limit of ${String(MAX_PROJECT_REFERENCES_PER_PROJECT)} per project; the last ${String(sortedReferences.length - MAX_PROJECT_REFERENCES_PER_PROJECT)} in ordinal order were dropped`,
      );
      sortedReferences = sortedReferences.slice(0, MAX_PROJECT_REFERENCES_PER_PROJECT);
    }

    const globalUsings = resolveProjectGlobalUsings(
      parsedProject.root,
      properties,
      propsItems,
      projectItems,
      label,
      warnings,
    );
    projects.push({
      path: projectPath,
      ...(assemblyName !== undefined ? { assemblyName } : {}),
      globalUsings,
      projectReferences: sortedReferences,
    });
  }

  return { projects, warnings };
}
