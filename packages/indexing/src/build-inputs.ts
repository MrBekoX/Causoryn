import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";

/**
 * Build/project files of an analyzed git commit that the language analyzers
 * would otherwise read from the working tree (history tools, gate 8): C#
 * `*.csproj` / `Directory.Build.props` and TypeScript workspace
 * `package.json` manifests. The caller (the history commit reader) selects
 * them from the commit's git objects; the indexer only routes them.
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

function basenameOf(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf("/") + 1);
}

/** `*.csproj` or `Directory.Build.props`: the files the C# analyzer reads. */
export function isCSharpBuildInputPath(relativePath: string): boolean {
  const name = basenameOf(relativePath);
  return name === "Directory.Build.props" || (name.length > ".csproj".length && name.toLowerCase().endsWith(".csproj"));
}

/** A `package.json` outside `node_modules`: the manifests the TypeScript analyzer reads. */
export function isPackageManifestPath(relativePath: string): boolean {
  return (
    basenameOf(relativePath) === "package.json" &&
    !relativePath.split("/").some((segment) => segment.toLowerCase() === "node_modules")
  );
}

/** Whether a path is a build input some analyzer consults (the history reader's selection rule). */
export function isBuildInputPath(relativePath: string): boolean {
  return isCSharpBuildInputPath(relativePath) || isPackageManifestPath(relativePath);
}

/**
 * The C# build files (of `paths`) the analyzer can consult for the analyzed C#
 * sources `csharpSourcePaths`, sorted: the owning project of a source is the
 * nearest `*.csproj` in the source's directory or above, and its
 * `Directory.Build.props` is the nearest one from the project directory up
 * to the root, so only files in an ancestor directory of a source matter.
 * The others (a project of a vendored or excluded tree, no analyzed source
 * below it) are never read by any analyzer, so they are not read at all.
 */
export function selectCSharpBuildInputPaths(paths: readonly string[], csharpSourcePaths: readonly string[]): string[] {
  const directories = new Set<string>([""]);
  for (const sourcePath of csharpSourcePaths) {
    let directory = sourcePath.slice(0, Math.max(0, sourcePath.lastIndexOf("/")));
    while (directory.length > 0 && !directories.has(directory)) {
      directories.add(directory);
      directory = directory.slice(0, Math.max(0, directory.lastIndexOf("/")));
    }
  }
  return [...new Set(paths)]
    .filter((candidate) => isCSharpBuildInputPath(candidate) && directories.has(candidate.slice(0, Math.max(0, candidate.lastIndexOf("/")))))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sortedBy(files: readonly BuildInputFile[], keep: (relativePath: string) => boolean): BuildInputFile[] {
  return files
    .filter((file) => keep(file.relativePath))
    .map((file) => ({ relativePath: file.relativePath, content: file.content }))
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}

/** The files the C# adapter reads (`*.csproj`, `Directory.Build.props`), sorted by path. */
export function csharpBuildInputs(files: readonly BuildInputFile[]): BuildInputFile[] {
  return sortedBy(files, isCSharpBuildInputPath);
}

/** The workspace `package.json` manifests the TypeScript adapter reads, sorted by path. */
export function packageManifestInputs(files: readonly BuildInputFile[]): BuildInputFile[] {
  return sortedBy(files, isPackageManifestPath);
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
