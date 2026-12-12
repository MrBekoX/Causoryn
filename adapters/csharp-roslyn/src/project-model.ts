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
import { posix as pathPosix } from "node:path";
import {
  ASSEMBLY_NAME_PATTERN,
  attribute,
  childrenNamed,
  collectItems,
  evaluateCompileCondition,
  evaluateProperties,
  markOverriddenProperties,
  hasPlainImports,
  projectSdks,
  type ImportResolver,
  snippet,
  type ParsedFile,
} from "./msbuild-eval.js";
import { MsbuildXmlError, parseMsbuildXml } from "./msbuild-xml.js";
import {
  createDiskProjectFileSource,
  findNearestPropsFile,
  findNearestTargetsFile,
  type ProjectFileSource,
} from "./project-file-source.js";
import { resolveCompileItems } from "./compile-items.js";
import { resolvePreprocessorSymbols } from "./preprocessor-symbols.js";
import { resolveProjectGlobalUsings } from "./sdk-global-usings.js";
import {
  MAX_CSHARP_PROJECTS,
  MAX_PROJECT_FILE_BYTES,
  MAX_PROJECT_REFERENCES_PER_PROJECT,
  type CSharpProjectDiscoveryResult,
  type CSharpProjectSpec,
} from "./types.js";

const MAX_DIRECTORY_PROBES = 20_000;

/** `Exists('<literal>')` / `!Exists('<literal>')`, the only file condition an `<Import>` is judged by. */
const EXISTS_CONDITION_PATTERN = /^(!?)\s*Exists\(\s*'([^']*)'\s*\)$/i;

/** Known C# test framework package IDs (lowercase) used to identify test projects cleanly. */
const TEST_PACKAGE_PREFIXES: readonly string[] = [
  "microsoft.net.test.sdk",
  "xunit",
  "nunit",
  "mstest",
  "tunit",
];

function isTestPackageReference(id: string): boolean {
  const lower = id.trim().toLowerCase();
  return TEST_PACKAGE_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}.`),
  );
}

function isTestProject(files: readonly (ParsedFile | null)[], parsedProject: ParsedFile): boolean {
  for (const sdk of projectSdks(parsedProject.root)) {
    const lower = sdk.toLowerCase();
    if (lower === "mstest.sdk" || lower === "tunit.sdk") return true;
  }
  let explicitIsTest: boolean | undefined;
  for (const file of files) {
    if (file === null) continue;
    for (const group of childrenNamed(file.root, "PropertyGroup")) {
      for (const prop of group.children) {
        if (prop.name.toLowerCase() === "istestproject") {
          const val = prop.text.trim().toLowerCase();
          if (val === "true") explicitIsTest = true;
          else if (val === "false") explicitIsTest = false;
        }
      }
    }
  }
  if (explicitIsTest !== undefined) return explicitIsTest;
  for (const file of files) {
    if (file === null) continue;
    for (const group of childrenNamed(file.root, "ItemGroup")) {
      for (const item of group.children) {
        if (item.name.toLowerCase() !== "packagereference") continue;
        const include = attribute(item, "Include") ?? attribute(item, "Update");
        if (include !== undefined && include.split(";").some(isTestPackageReference)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Follows a plain `<Import>` for its `Compile` items: a literal path (with `$(MSBuildThisFileDirectory)` and
 * `$(MSBuildProjectDirectory)` expanded) to a readable file inside the workspace. Anything else is not followed.
 */
function createImportResolver(
  source: ProjectFileSource,
  projectDir: string,
  parsedImports: Map<string, ParsedFile | null>,
  warnings: string[],
): ImportResolver {
  const resolvePath = (from: ParsedFile, raw: string): string | null => {
    const fromDir = pathPosix.dirname(from.relativePath);
    const expanded = raw
      .trim()
      .replace(/\$\(MSBuildThisFileDirectory\)/gi, `${fromDir}/`)
      .replace(/\$\(MSBuildProjectDirectory\)/gi, projectDir)
      .replace(/\\/g, "/");
    if (/[$@%*?;]/.test(expanded) || expanded.length === 0) return null;
    if (expanded.startsWith("/") || /^[a-zA-Z]:/.test(expanded)) return null;
    const usedProperty = /\$\(MSBuildThisFileDirectory\)|\$\(MSBuildProjectDirectory\)/i.test(raw);
    const normalized = pathPosix.normalize(pathPosix.join(usedProperty ? "" : fromDir, expanded));
    return normalized === ".." || normalized.startsWith("../") ? null : normalized;
  };
  return (from, project, condition) => {
    const path = resolvePath(from, project);
    if (path === null) return { unavailable: "not a literal path inside the workspace" };
    let conditional = false;
    if (condition !== null) {
      const exists = EXISTS_CONDITION_PATTERN.exec(condition);
      if (exists !== null) {
        const target = resolvePath(from, exists[2] ?? "");
        if (target === null) {
          conditional = true;
        } else {
          const state = source.fileState?.(target, MAX_PROJECT_FILE_BYTES);
          if (state === "oversized" || state === "unsafe") {
            // An existing file above MAX_PROJECT_FILE_BYTES or an unsafe/unreadable entry is NOT missing.
            conditional = true;
          } else if (state === "missing") {
            if (exists[1] !== "!") return { skipped: true };
          } else {
            const readable = source.readText(target, MAX_PROJECT_FILE_BYTES) !== null;
            if (state === "file" && !readable) {
              // File exists on disk but could not be read (e.g., permissions/concurrent change).
              conditional = true;
            } else if (readable === (exists[1] === "!")) {
              return { skipped: true };
            }
          }
        }
      } else {
        // Configuration-dependent imports (e.g. `'$(Configuration)' == 'Release'`) still apply in other
        // build configurations, so never silently skip them assuming Debug: mark them conditional/uncertain
        // (matching msbuild-eval.ts:472). Any other property condition is also unknown -> conditional.
        const result = /^'\$\(Configuration\)'/i.test(condition)
          ? evaluateCompileCondition(condition, new Map([["configuration", "Debug"]]))
          : null;
        if (result !== true) conditional = true;
      }
    }
    if (!parsedImports.has(path)) {
      parsedImports.set(path, readProjectFile(source, path, `C# import '${path}'`, warnings));
    }
    const file = parsedImports.get(path) ?? null;
    if (file === null) {
      const pathState = source.fileState?.(path, MAX_PROJECT_FILE_BYTES);
      const uncertain = conditional || pathState === "oversized" || pathState === "unsafe";
      return uncertain ? { unavailable: "unreadable", uncertain: true } : { unavailable: "unreadable" };
    }
    return conditional ? { file, conditional: true } : { file };
  };
}

function readProjectFile(
  source: ProjectFileSource,
  relativePath: string,
  label: string,
  warnings: string[],
): ParsedFile | null {
  const content = source.readText(relativePath, MAX_PROJECT_FILE_BYTES);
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
  const source = createDiskProjectFileSource(rootDir);
  if (source === null) return { projects: [], warnings: [] };
  return resolveCSharpProjectsFrom(source, sourcePaths);
}

/**
 * Same model over any {@link ProjectFileSource}: the working tree on disk
 * (resolveCSharpProjects) or the files of a git commit held in memory
 * (createMemoryProjectFileSource).
 */
export function resolveCSharpProjectsFrom(
  source: ProjectFileSource,
  sourcePaths: readonly string[],
): CSharpProjectDiscoveryResult {
  const warnings: string[] = [];
  if (sourcePaths.length === 0) {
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
    const candidates = source.listProjectFiles(relativeDir);
    const first = candidates === "unsafe" ? undefined : candidates[0];
    if (candidates !== "unsafe" && first !== undefined) {
      found = relativeDir.length === 0 ? first : `${relativeDir}/${first}`;
      if (candidates.length > 1) {
        warnings.push(
          `C# project discovery: '${relativeDir.length === 0 ? "." : snippet(relativeDir)}' contains ${String(candidates.length)} project files; '${snippet(first)}' owns its sources and the others were ignored`,
        );
      }
    }
    projectInDirectory.set(relativeDir, found);
    return found;
  };

  const owned = new Set<string>();
  const sourcesByProject = new Map<string, string[]>();
  for (const sourcePath of [...sourcePaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    let directory = pathPosix.dirname(sourcePath);
    for (;;) {
      const relativeDir = directory === "." ? "" : directory;
      const project = projectFileIn(relativeDir);
      if (project !== null) {
        owned.add(project);
        const list = sourcesByProject.get(project);
        if (list === undefined) sourcesByProject.set(project, [sourcePath]);
        else list.push(sourcePath);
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
  const parsedTargets = new Map<string, ParsedFile | null>();
  const parsedImports = new Map<string, ParsedFile | null>();
  const projects: CSharpProjectSpec[] = [];
  for (const projectPath of projectPaths) {
    const label = `C# project '${projectPath}'`;
    const projectDir = pathPosix.dirname(projectPath);
    const parsedProject = readProjectFile(source, projectPath, label, warnings);
    if (parsedProject === null) {
      projects.push({ path: projectPath, globalUsings: [], projectReferences: [] });
      continue;
    }

    // Nearest Directory.Build.props between the project directory and the root
    // (inclusive); an unsafe nearest file stops the search with a warning.
    let propsFile: ParsedFile | null = null;
    const nearestProps = findNearestPropsFile(source, projectDir);
    if (nearestProps?.state === "unsafe") {
      warnings.push(
        `${label}: ${nearestProps.path} is not a regular file reached without symbolic links; it was not read and its settings were not modeled`,
      );
    } else if (nearestProps !== null) {
      if (!parsedProps.has(nearestProps.path)) {
        parsedProps.set(
          nearestProps.path,
          readProjectFile(source, nearestProps.path, `C# props '${nearestProps.path}'`, warnings),
        );
      }
      propsFile = parsedProps.get(nearestProps.path) ?? null;
    }

    // The nearest Directory.Build.targets: imported after the project body (Microsoft.Common.targets).
    let targetsFile: ParsedFile | null = null;
    const nearestTargets = findNearestTargetsFile(source, projectDir);
    if (nearestTargets?.state === "unsafe") {
      warnings.push(
        `${label}: ${nearestTargets.path} is not a regular file reached without symbolic links; it was not read and its settings were not modeled`,
      );
    } else if (nearestTargets !== null) {
      if (!parsedTargets.has(nearestTargets.path)) {
        parsedTargets.set(
          nearestTargets.path,
          readProjectFile(source, nearestTargets.path, `C# targets '${nearestTargets.path}'`, warnings),
        );
      }
      targetsFile = parsedTargets.get(nearestTargets.path) ?? null;
    }

    // The Debug configuration, as `dotnet build` and `dotnet test` build by default: the
    // SDK sets `Configuration=Debug` and `DefineConstants=TRACE` before the project body.
    const properties = new Map<string, string>([
      ["configuration", "Debug"],
      ["defineconstants", "TRACE"],
    ]);
    const resolveImport = createImportResolver(source, projectDir, parsedImports, warnings);
    if (propsFile !== null) evaluateProperties(propsFile, label, properties, warnings);
    evaluateProperties(parsedProject, label, properties, warnings);
    if (targetsFile !== null) evaluateProperties(targetsFile, label, properties, warnings);
    for (const file of [propsFile, parsedProject, targetsFile]) {
      if (file !== null) markOverriddenProperties(file, properties, resolveImport);
    }

    const propsItems = propsFile !== null ? collectItems(propsFile, label, warnings, properties, resolveImport) : null;
    const projectItems = collectItems(parsedProject, label, warnings, properties, resolveImport);
    const targetsItems = targetsFile !== null ? collectItems(targetsFile, label, warnings, properties, resolveImport) : null;
    if (targetsItems !== null && targetsItems.usingOperations.length > 0) {
      warnings.push(`${label}: Using items in ${targetsFile?.relativePath ?? "Directory.Build.targets"} are not modeled; they were skipped`);
    }
    const compiled = resolveCompileItems(
      projectDir,
      sourcesByProject.get(projectPath) ?? [],
      properties,
      propsItems?.compileOperations ?? [],
      projectItems.compileOperations,
      targetsItems?.compileOperations ?? [],
      [...(propsItems?.uncertainRemoves ?? []), ...projectItems.uncertainRemoves, ...(targetsItems?.uncertainRemoves ?? [])],
      [...(propsItems?.compileIssues ?? []), ...projectItems.compileIssues, ...(targetsItems?.compileIssues ?? [])],
      label,
      warnings,
    );
    for (const file of [propsFile, parsedProject, targetsFile]) {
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
    for (const include of [...(propsItems?.projectReferences ?? []), ...projectItems.projectReferences, ...(targetsItems?.projectReferences ?? [])]) {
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
    const testProject = isTestProject([propsFile, parsedProject, targetsFile], parsedProject);
    projects.push({
      path: projectPath,
      ...(assemblyName !== undefined ? { assemblyName } : {}),
      globalUsings,
      projectReferences: sortedReferences,
      preprocessorSymbols: resolvePreprocessorSymbols(properties),
      ...(compiled.excluded.length > 0 ? { excludedSources: compiled.excluded } : {}),
      ...(compiled.uncertain ? { compileItemsUncertain: true } : {}),
      ...(compiled.uncertainFiles.length > 0 ? { compileUncertainSources: compiled.uncertainFiles } : {}),
      ...(testProject ? { isTestProject: true } : {}),
    });
  }

  return { projects, warnings };
}
