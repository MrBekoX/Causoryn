import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  isCSharpSourcePath,
  isGoBuildInputPath,
  isGoModFile,
  isGoSourcePath,
  isPackageManifestPath,
  isPythonBuildInputPath,
  isPythonSourcePath,
  isTypeScriptSourcePath,
  selectCSharpBuildInputPaths,
  selectGoBuildInputPaths,
  selectPythonBuildInputPaths,
  type BuildInputFile,
  type InventoryEntry,
} from "@causoryn/indexing";
import { readGitBlob } from "@causoryn/workspace/git";

import { COMMIT_PACKAGE_MANIFEST_LIMITS, selectCommitPackageManifests } from "../composition/index.js";
import type { CommitAnalysisMeter } from "./types.js";

/** Build files one commit analysis reads from git (beyond those already in the inventory). */
export const MAX_BUILD_INPUT_FILES = 4096;
/** Bytes of one build file (the C# adapter reads project files up to 1 MiB). */
export const MAX_BUILD_INPUT_FILE_BYTES = 1024 * 1024;
/** Bytes of one Python runner configuration file (matches adapter-python MAX_CONFIG_BYTES). */
export const MAX_PYTHON_BUILD_INPUT_FILE_BYTES = 1_000_000;
/** Bytes of one Go workspace file (matches adapter-go MAX_GO_WORK_BYTES). */
export const MAX_GO_WORK_BUILD_INPUT_FILE_BYTES = 256 * 1024;
/** Bytes of all build files one commit analysis reads beyond the inventory. */
export const MAX_BUILD_INPUT_TOTAL_BYTES = 16 * 1024 * 1024;

const READ_BATCH = 6;
const MAX_LISTED_PATHS = 3;
const MAX_LISTED_PATH_CHARS = 120;
const ROOT_MANIFEST_PATH = "package.json";

export interface BuildInputLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

const DEFAULT_LIMITS: BuildInputLimits = {
  maxFiles: MAX_BUILD_INPUT_FILES,
  maxFileBytes: MAX_BUILD_INPUT_FILE_BYTES,
  maxTotalBytes: MAX_BUILD_INPUT_TOTAL_BYTES,
};

function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listed(paths: readonly string[]): string {
  const shown = paths
    .slice(0, MAX_LISTED_PATHS)
    .map((path) => (path.length > MAX_LISTED_PATH_CHARS ? `${path.slice(0, MAX_LISTED_PATH_CHARS)}...` : path));
  return `${shown.join(", ")}${paths.length > MAX_LISTED_PATHS ? `, +${String(paths.length - MAX_LISTED_PATHS)} more` : ""}`;
}

/**
 * Reads the build/project files of `commitSha` from its git objects: the
 * files the analyzers would otherwise read from the working tree. `candidates`
 * are the tree paths the inventory walk vetted (regular blobs, no symlink or
 * gitlink, a path the read API accepts) that look like build files; only the
 * ones an analyzer can consult are read:
 *
 * - `package.json`: the manifests the TypeScript analysis uses, chosen the
 *   way its disk loader chooses them (root, workspace patterns, ancestors of
 *   the analyzed sources, then by depth and path, at most 256);
 * - `*.csproj`, `Directory.Build.props`, and `Directory.Build.targets`: those in a
 *   directory at or above an analyzed C# source (the owning project and its props/targets);
 * - Python runner configs (`pytest.toml`, `.pytest.toml`, `pytest.ini`, `.pytest.ini`,
 *   `pyproject.toml`, `tox.ini`, `setup.cfg`): those in a directory at or above an
 *   analyzed Python source;
 * - Go workspace `go.work`: those in a directory at or above an analyzed Go source or `go.mod`.
 *
 * A file that no analyzer can use is never read. Content already in the
 * inventory is reused (not read or counted twice); the rest is read with the
 * hardened `readGitBlob`, in path order and in small batches, so the result
 * and the limits it applies are deterministic and its memory is bounded.
 *
 * Limits: `maxFiles` extra reads, `maxFileBytes` per file (a package.json
 * above the analysis's own manifest limit is not used), `maxTotalBytes` in
 * total (the first files in path order win). What is left out is reported in
 * `notes` (BUILD_INPUT_NOTE_PREFIX), never silently. Bytes read are counted
 * in `meter` like inventory bytes; a budget or deadline error propagates.
 */
export async function readCommitBuildInputs(input: {
  readonly canonicalRoot: string;
  readonly commitSha: string;
  readonly candidates: readonly string[];
  readonly inventory: readonly InventoryEntry[];
  readonly meter: CommitAnalysisMeter;
  readonly limits?: Partial<BuildInputLimits>;
}): Promise<{ readonly files: BuildInputFile[]; readonly notes: string[] }> {
  const { canonicalRoot, commitSha, meter } = input;
  const limits = { ...DEFAULT_LIMITS, ...input.limits };
  const manifestBytes = Math.min(limits.maxFileBytes, COMMIT_PACKAGE_MANIFEST_LIMITS.maxManifestBytes);
  const pythonBytes = Math.min(limits.maxFileBytes, MAX_PYTHON_BUILD_INPUT_FILE_BYTES);
  const goWorkBytes = Math.min(limits.maxFileBytes, MAX_GO_WORK_BUILD_INPUT_FILE_BYTES);
  const byteLimitOf = (path: string): number => {
    if (isPackageManifestPath(path)) return manifestBytes;
    if (isGoBuildInputPath(path)) return goWorkBytes;
    if (isPythonBuildInputPath(path)) return pythonBytes;
    return limits.maxFileBytes;
  };
  const inventoryContent = new Map(input.inventory.map((entry) => [entry.relativePath, entry.content]));
  const files = new Map<string, string>();
  const tooLarge: string[] = [];
  let totalBytes = 0;
  let omittedByCount = 0;
  let omittedByTotal = 0;

  /** One blob of the commit; undefined when it is larger than the file's byte limit. */
  const readOne = async (path: string): Promise<string | undefined> => {
    try {
      return await readGitBlob(canonicalRoot, commitSha, path, {
        maxBufferBytes: byteLimitOf(path),
        timeoutMs: meter.gitTimeoutMs(),
      });
    } catch (error) {
      if (error instanceof GraphRepositoryError && /maxBuffer/i.test(error.message)) return undefined;
      throw meter.deadlineError() ?? error;
    }
  };

  const candidates = [...new Set(input.candidates)].sort(ordinal);
  const sourcePaths = input.inventory.map((entry) => entry.relativePath);
  const manifestPaths = candidates.filter(isPackageManifestPath);

  // The root manifest's workspace patterns decide which manifests come first, so it is read
  // before the selection (when the inventory does not hold it); it is counted at its turn below.
  let rootManifestContent = inventoryContent.get(ROOT_MANIFEST_PATH);
  let rootManifestRead: string | undefined;
  if (rootManifestContent === undefined && manifestPaths.includes(ROOT_MANIFEST_PATH)) {
    meter.checkDeadline();
    rootManifestRead = await readOne(ROOT_MANIFEST_PATH);
    rootManifestContent = rootManifestRead;
  }
  const manifests = selectCommitPackageManifests({
    manifestPaths,
    sourceRelativePaths: sourcePaths.filter(isTypeScriptSourcePath),
    ...(rootManifestContent === undefined ? {} : { rootManifestContent }),
  });
  const csharpFiles = selectCSharpBuildInputPaths(candidates, sourcePaths.filter(isCSharpSourcePath));
  const pythonFiles = selectPythonBuildInputPaths(candidates, sourcePaths.filter(isPythonSourcePath));
  const goFiles = selectGoBuildInputPaths(
    candidates,
    sourcePaths.filter(isGoSourcePath),
    sourcePaths.filter(isGoModFile),
  );

  // Path order: inventory content as it is, the rest read from git in small batches.
  const toRead: string[] = [];
  const selectedPaths = [
    ...new Set([...manifests.selected, ...csharpFiles, ...pythonFiles, ...goFiles]),
  ].sort(ordinal);
  for (const path of selectedPaths) {
    const content = inventoryContent.get(path);
    if (content !== undefined) {
      if (Buffer.byteLength(content, "utf8") > byteLimitOf(path)) tooLarge.push(path);
      else files.set(path, content);
    } else if (toRead.length >= limits.maxFiles) {
      omittedByCount += 1;
    } else {
      toRead.push(path);
    }
  }
  for (let start = 0; start < toRead.length; start += READ_BATCH) {
    meter.checkDeadline();
    const batch = toRead.slice(start, start + READ_BATCH);
    // allSettled: a failure never leaves a sibling read running after we return.
    const settled = await Promise.allSettled(
      batch.map((path) => (path === ROOT_MANIFEST_PATH && rootManifestRead !== undefined ? rootManifestRead : readOne(path))),
    );
    const failure = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failure !== undefined) throw failure.reason;
    for (const [offset, outcome] of settled.entries()) {
      const path = batch[offset] ?? "";
      const content = outcome.status === "fulfilled" ? outcome.value : undefined;
      const size = content === undefined ? Number.POSITIVE_INFINITY : Buffer.byteLength(content, "utf8");
      if (content === undefined || size > byteLimitOf(path)) {
        tooLarge.push(path);
      } else if (totalBytes + size > limits.maxTotalBytes) {
        omittedByTotal = toRead.length - start - offset;
        break;
      } else {
        meter.acceptBytes(size);
        totalBytes += size;
        files.set(path, content);
      }
    }
    if (omittedByTotal > 0) break;
  }

  const notes: string[] = [];
  if (manifests.omitted.length > 0) {
    notes.push(
      `${BUILD_INPUT_NOTE_PREFIX}${String(manifests.omitted.length)} package.json file(s) were not used: the analysis uses at most ${String(COMMIT_PACKAGE_MANIFEST_LIMITS.maxManifests)} workspace manifests (the root, the workspace patterns and the ancestors of analyzed sources first, then by depth and path), so the workspace packages and module formats they define were analyzed without them: ${listed(manifests.omitted)}`,
    );
  }
  if (omittedByCount > 0) {
    notes.push(
      `${BUILD_INPUT_NOTE_PREFIX}${String(omittedByCount)} build file(s) beyond the first ${String(limits.maxFiles)} (in path order) were not read; the projects and packages they describe were analyzed without them`,
    );
  }
  if (tooLarge.length > 0) {
    notes.push(
      `${BUILD_INPUT_NOTE_PREFIX}${String(tooLarge.length)} build file(s) larger than the analyzers read (${String(limits.maxFileBytes)} bytes, ${String(manifestBytes)} for a package.json, ${String(goWorkBytes)} for a go.work) were not used: ${listed(tooLarge)}`,
    );
  }
  if (omittedByTotal > 0) {
    notes.push(
      `${BUILD_INPUT_NOTE_PREFIX}${String(omittedByTotal)} build file(s) were not read because the build files exceed ${String(limits.maxTotalBytes)} bytes in total (first files in path order are kept)`,
    );
  }
  return {
    files: [...files].sort(([a], [b]) => ordinal(a, b)).map(([relativePath, content]) => ({ relativePath, content })),
    notes: notes.sort(ordinal),
  };
}
