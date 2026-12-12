import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";

/**
 * Build/project files of an analyzed git commit that the language analyzers
 * would otherwise read from the working tree (history tools, gate 8): C#
 * `*.csproj` / `Directory.Build.props` / `Directory.Build.targets`, TypeScript
 * workspace `package.json` manifests, Python runner configs (`pytest.toml`,
 * `.pytest.toml`, `pytest.ini`, `.pytest.ini`, `pyproject.toml`, `tox.ini`,
 * `setup.cfg`), and Go workspace `go.work` files. The caller (the history
 * commit reader) selects them from the commit's git objects; the indexer only
 * routes them.
 */
export interface BuildInputFile {
  /** Workspace-relative POSIX path. */
  readonly relativePath: string;
  readonly content: string;
}

/** Notes (analyzer warnings that say a build input was degraded) one analysis returns. */
export const MAX_BUILD_INPUT_NOTES = 20;
/** Characters of one returned note. */
export const MAX_BUILD_INPUT_NOTE_CHARS = 400;

const PYTHON_BUILD_INPUT_NAMES: ReadonlySet<string> = new Set([
  "pytest.toml",
  ".pytest.toml",
  "pytest.ini",
  ".pytest.ini",
  "pyproject.toml",
  "tox.ini",
  "setup.cfg",
]);

function basenameOf(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf("/") + 1);
}

function directoryOf(relativePath: string): string {
  return relativePath.slice(0, Math.max(0, relativePath.lastIndexOf("/")));
}

function ancestorDirectoriesOf(paths: readonly string[]): Set<string> {
  const directories = new Set<string>([""]);
  for (const sourcePath of paths) {
    let directory = directoryOf(sourcePath);
    while (directory.length > 0 && !directories.has(directory)) {
      directories.add(directory);
      directory = directoryOf(directory);
    }
  }
  return directories;
}

/** `*.csproj`, `Directory.Build.props`, or `Directory.Build.targets`: the files the C# analyzer reads. */
export function isCSharpBuildInputPath(relativePath: string): boolean {
  const name = basenameOf(relativePath);
  return (
    name === "Directory.Build.props" ||
    name === "Directory.Build.targets" ||
    (name.length > ".csproj".length && name.toLowerCase().endsWith(".csproj"))
  );
}

/** A `package.json` outside `node_modules`: the manifests the TypeScript analyzer reads. */
export function isPackageManifestPath(relativePath: string): boolean {
  return (
    basenameOf(relativePath) === "package.json" &&
    !relativePath.split("/").some((segment) => segment.toLowerCase() === "node_modules")
  );
}

/** Python pytest / project runner configuration files read by the Python analyzer. */
export function isPythonBuildInputPath(relativePath: string): boolean {
  return PYTHON_BUILD_INPUT_NAMES.has(basenameOf(relativePath));
}

/** Go workspace `go.work` files read by the Go analyzer. */
export function isGoBuildInputPath(relativePath: string): boolean {
  return basenameOf(relativePath) === "go.work";
}

/** Whether a path is a build input some analyzer consults (the history reader's selection rule). */
export function isBuildInputPath(relativePath: string): boolean {
  return (
    isCSharpBuildInputPath(relativePath) ||
    isPackageManifestPath(relativePath) ||
    isPythonBuildInputPath(relativePath) ||
    isGoBuildInputPath(relativePath)
  );
}

/**
 * The C# build files (of `paths`) the analyzer can consult for the analyzed C#
 * sources `csharpSourcePaths`, sorted: the owning project of a source is the
 * nearest `*.csproj` in the source's directory or above, and its
 * `Directory.Build.props` / `Directory.Build.targets` is the nearest one from
 * the project directory up to the root, so only files in an ancestor directory
 * of a source matter.
 */
export function selectCSharpBuildInputPaths(paths: readonly string[], csharpSourcePaths: readonly string[]): string[] {
  const directories = ancestorDirectoriesOf(csharpSourcePaths);
  return [...new Set(paths)]
    .filter((candidate) => isCSharpBuildInputPath(candidate) && directories.has(directoryOf(candidate)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The Python runner config files (of `paths`) in the workspace root or an
 * ancestor directory of an analyzed Python source, sorted. Returns `[]` when no
 * Python sources are analyzed so non-Python commits never read Python configs.
 */
export function selectPythonBuildInputPaths(paths: readonly string[], pythonSourcePaths: readonly string[]): string[] {
  if (pythonSourcePaths.length === 0) return [];
  const directories = ancestorDirectoriesOf(pythonSourcePaths);
  return [...new Set(paths)]
    .filter((candidate) => isPythonBuildInputPath(candidate) && directories.has(directoryOf(candidate)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The Go `go.work` files (of `paths`) in the workspace root or an ancestor
 * directory of an analyzed Go source or `go.mod`, sorted. Returns `[]` when no
 * Go sources are analyzed so non-Go commits never read `go.work`.
 */
export function selectGoBuildInputPaths(
  paths: readonly string[],
  goSourcePaths: readonly string[],
  goModPaths: readonly string[] = [],
): string[] {
  if (goSourcePaths.length === 0) return [];
  const directories = ancestorDirectoriesOf([...goSourcePaths, ...goModPaths]);
  return [...new Set(paths)]
    .filter((candidate) => isGoBuildInputPath(candidate) && directories.has(directoryOf(candidate)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sortedBy(files: readonly BuildInputFile[], keep: (relativePath: string) => boolean): BuildInputFile[] {
  return files
    .filter((file) => keep(file.relativePath))
    .map((file) => ({ relativePath: file.relativePath, content: file.content }))
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}

/** The files the C# adapter reads (`*.csproj`, `Directory.Build.props`, `Directory.Build.targets`), sorted by path. */
export function csharpBuildInputs(files: readonly BuildInputFile[]): BuildInputFile[] {
  return sortedBy(files, isCSharpBuildInputPath);
}

/** The workspace `package.json` manifests the TypeScript adapter reads, sorted by path. */
export function packageManifestInputs(files: readonly BuildInputFile[]): BuildInputFile[] {
  return sortedBy(files, isPackageManifestPath);
}

/** The Python runner config files the Python adapter reads, sorted by path. */
export function pythonBuildInputs(files: readonly BuildInputFile[]): BuildInputFile[] {
  return sortedBy(files, isPythonBuildInputPath);
}

/** The Go workspace `go.work` files the Go adapter reads, sorted by path. */
export function goBuildInputs(files: readonly BuildInputFile[]): BuildInputFile[] {
  return sortedBy(files, isGoBuildInputPath);
}

/** The build input notes among analyzer warnings: sorted, de-duplicated, bounded in count and length. */
export function buildInputNotesOf(warnings: readonly string[]): string[] {
  const notes = new Set<string>();
  for (const warning of warnings) {
    if (!warning.startsWith(BUILD_INPUT_NOTE_PREFIX)) continue;
    notes.add(
      warning.length > MAX_BUILD_INPUT_NOTE_CHARS ? `${warning.slice(0, MAX_BUILD_INPUT_NOTE_CHARS - 3)}...` : warning,
    );
  }
  return [...notes].sort().slice(0, MAX_BUILD_INPUT_NOTES);
}
