/**
 * The pytest configuration files of a workspace, for the worker's test
 * runner model (native/python-worker/PROTOCOL.md, `runnerConfig`).
 *
 * The inventory that reaches the adapter holds Python sources only; which
 * tests a bare `pytest` run collects depends on `pytest.ini`, `tox.ini`,
 * `setup.cfg`, `pyproject.toml` and their relatives. They are read here, for
 * the directories that hold a source file (and the root), by exact name,
 * bounded in count and size. A file that cannot be read in full (a symbolic
 * link, too large, not UTF-8) is reported as unreadable: the worker then
 * treats the tests below it as not certain.
 */
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

/** The names pytest looks for, in its order of precedence. */
const OPEN_RDONLY_NOFOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

export const PYTEST_CONFIG_NAMES: readonly string[] = [
  "pytest.toml",
  ".pytest.toml",
  "pytest.ini",
  ".pytest.ini",
  "pyproject.toml",
  "tox.ini",
  "setup.cfg",
];

export const MAX_CONFIG_BYTES = 1_000_000;
export const MAX_CONFIG_DIRECTORIES = 2_000;

export interface RunnerConfigRequest {
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly unreadable: readonly string[];
}

export interface RunnerConfigResult {
  readonly request: RunnerConfigRequest;
  readonly warnings: readonly string[];
}

function directoriesOf(sourcePaths: readonly string[]): string[] {
  const directories = new Set<string>([""]);
  for (const path of sourcePaths) {
    const segments = path.split("/");
    for (let end = 1; end < segments.length; end += 1) {
      directories.add(segments.slice(0, end).join("/"));
    }
  }

  const depth = (directory: string): number => (directory === "" ? 0 : directory.split("/").length);
  return [...directories].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function readRunnerConfig(
  workspaceRoot: string | undefined,
  sourcePaths: readonly string[],
): Promise<RunnerConfigResult> {
  const files: { path: string; content: string }[] = [];
  const unreadable: string[] = [];
  const warnings: string[] = [];
  if (workspaceRoot === undefined) {
    return { request: { files, unreadable }, warnings };
  }

  let directories = directoriesOf(sourcePaths);
  if (directories.length > MAX_CONFIG_DIRECTORIES) {
    warnings.push(
      `pytest configuration files were searched in the first ${MAX_CONFIG_DIRECTORIES} of ${directories.length} directories`,
    );
    directories = directories.slice(0, MAX_CONFIG_DIRECTORIES);
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const directory of directories) {
    for (const name of PYTEST_CONFIG_NAMES) {
      const relative = directory === "" ? name : `${directory}/${name}`;
      const absolute = join(workspaceRoot, ...relative.split("/"));
      try {
        // One open handle: the checks and the read see the same file (a symbolic link fails to open: ELOOP).
        const handle = await open(absolute, OPEN_RDONLY_NOFOLLOW);
        try {
          const info = await handle.stat({ bigint: true });
          // Where O_NOFOLLOW does not exist (Windows) the open follows a link, so the path itself must be that same regular file.
          const entry = await lstat(absolute, { bigint: true });
          const sameFile = entry.isFile() && entry.dev === info.dev && entry.ino === info.ino;
          if (!info.isFile() || !sameFile || info.size > BigInt(MAX_CONFIG_BYTES)) {
            throw new Error("not a regular file of readable size");
          }
          files.push({ path: relative, content: decoder.decode(await handle.readFile()) });
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (isMissing(error)) continue;
        unreadable.push(relative);
        warnings.push(`pytest configuration file ${relative} could not be read; its tests are not certain`);
      }
    }
  }

  return { request: { files, unreadable }, warnings };
}
