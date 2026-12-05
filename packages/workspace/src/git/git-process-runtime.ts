/**
 * Hardened git child-process runtime: absolute executable resolution, trusted
 * working directory, protected `safe.directory` forwarding, partial-clone
 * version guard, and test seam for `@causoryn/workspace/git`.
 */
import { execFile as execFileCallback } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { GraphRepositoryError, type RunGitOptions } from "@causoryn/domain/ports";
import {
  collectUntrustedRoots,
  resolveExecutable,
  sanitizePathValue,
  trustedWorkingDirectory,
} from "../exec/executable-resolution.js";
import type { RepositoryLayout } from "./git-repository-layout.js";
import {
  buildGitEnv,
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER_BYTES,
  GIT_ALLOW_NO_PROTOCOL,
  GIT_MIN_VERSION_FOR_PARTIAL_CLONE,
  isAtLeast,
  parseGitVersion,
  repositoryGlobalOptions,
  type GitVersion,
} from "./git-validation.js";

const execFile = promisify(execFileCallback);

/** Options every git child process receives. */
export interface GitProcessOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly shell: false;
  readonly windowsHide: true;
  readonly timeout: number;
  readonly maxBuffer: number;
}

/** Starts one git process (absolute `file`, argv array, no shell). */
export type GitProcessRunner = (
  file: string,
  args: readonly string[],
  options: GitProcessOptions,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

/** Default runner: node:child_process.execFile (shell:false). */
export const defaultGitProcessRunner: GitProcessRunner = async (file, args, options) => {
  const result = await execFile(file, [...args], { ...options, encoding: "utf8" });
  return { stdout: result.stdout, stderr: result.stderr };
};

let gitProcessRunner: GitProcessRunner = defaultGitProcessRunner;

/** Test seam: replaces the git process runner (undefined restores the default). */
export function setGitProcessRunnerForTesting(runner?: GitProcessRunner): void {
  gitProcessRunner = runner ?? defaultGitProcessRunner;
}

export function getGitProcessRunner(): GitProcessRunner {
  return gitProcessRunner;
}

export interface GitRuntime {
  readonly gitPath: string;
  readonly cwd: string;
  readonly untrustedRoots: readonly string[];
  /** process PATH without empty, relative and untrusted-root entries. */
  readonly sanitizedPath: string;
}

const MAX_RUNTIME_CACHE_ENTRIES = 32;
const gitRuntimeCache = new Map<string, GitRuntime>();
const gitVersionCache = new Map<string, GitVersion>();
const safeDirectoryCache = new Map<string, readonly string[]>();

/** Test seam: clears the cached git path, version and safe.directory values. */
export function resetGitRuntimeCachesForTesting(): void {
  gitRuntimeCache.clear();
  gitVersionCache.clear();
  safeDirectoryCache.clear();
}

function cacheSet<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_RUNTIME_CACHE_ENTRIES) cache.clear();
  cache.set(key, value);
}

/**
 * Resolves git to an absolute path from PATH (never the cwd, never a PATH
 * entry inside the analyzed repository) and picks a cwd outside it.
 */
export function resolveGitRuntime(repoRoot: string): GitRuntime {
  const untrustedRoots = collectUntrustedRoots([repoRoot]);
  const pathValue = process.env["PATH"] ?? "";
  const cacheKey = [pathValue, tmpdir(), ...untrustedRoots].join("\0");
  const cached = gitRuntimeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const gitPath = resolveExecutable("git", { env: process.env, untrustedRoots });
  if (gitPath === null) {
    throw new GraphRepositoryError(
      "compare/git-unavailable",
      "git could not be run: no git executable was found on PATH outside the analyzed repository",
    );
  }
  const gitDir = path.dirname(gitPath);
  const runtime: GitRuntime = {
    gitPath,
    cwd: trustedWorkingDirectory([tmpdir(), gitDir], untrustedRoots) ?? gitDir,
    untrustedRoots,
    sanitizedPath: sanitizePathValue(pathValue, untrustedRoots),
  };
  cacheSet(gitRuntimeCache, cacheKey, runtime);
  return runtime;
}

/**
 * Hardened git env for one repository read (sanitized PATH + GIT_CEILING_DIRECTORIES).
 */
export function gitEnvFor(runtime: GitRuntime, layout: RepositoryLayout): Record<string, string> {
  const env = buildGitEnv(process.env);
  if (runtime.sanitizedPath.length > 0) env["PATH"] = runtime.sanitizedPath;
  else delete env["PATH"];
  const parent = path.dirname(layout.root);
  if (parent !== layout.root) {
    if (parent.includes(path.delimiter)) {
      throw new GraphRepositoryError(
        "compare/git-unavailable",
        `Refusing to read the git repository at ${layout.root}: the parent directory contains the path list ` +
          `separator ${JSON.stringify(path.delimiter)}, so repository discovery above the root cannot be blocked`,
      );
    }
    env["GIT_CEILING_DIRECTORIES"] = parent;
  }
  return env;
}

export function processOptions(
  runtime: GitRuntime,
  env: Readonly<Record<string, string>>,
  options?: RunGitOptions,
): GitProcessOptions {
  return {
    cwd: runtime.cwd,
    env,
    shell: false,
    windowsHide: true,
    timeout: options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: options?.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
  };
}

const MAX_FORWARDED_SAFE_DIRECTORIES = 512;
const SAFE_DIRECTORY_KEEP_GIT_ENV: ReadonlySet<string> = new Set([
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
]);
const SAFE_DIRECTORY_CACHE_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "XDG_CONFIG_HOME",
  "PROGRAMDATA",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
] as const;

function isGitBooleanTrue(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  if (normalized === "" || normalized === "false" || normalized === "no" || normalized === "off") return false;
  if (normalized === "true" || normalized === "yes" || normalized === "on") return true;
  const asNumber = Number(normalized);
  return Number.isInteger(asNumber) && asNumber !== 0;
}

function buildUserConfigReadEnv(untrustedRoots: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("GIT_") && !SAFE_DIRECTORY_KEEP_GIT_ENV.has(upper)) continue;
    env[key] = value;
  }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      const sanitized = sanitizePathValue(env[key] ?? "", untrustedRoots);
      if (sanitized.length > 0) env[key] = sanitized;
      else delete env[key];
    }
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_OPTIONAL_LOCKS"] = "0";
  env["GIT_ALLOW_PROTOCOL"] = GIT_ALLOW_NO_PROTOCOL;
  return env;
}

export async function readProtectedSafeDirectories(runtime: GitRuntime): Promise<readonly string[]> {
  const cacheKey = [
    runtime.gitPath,
    ...SAFE_DIRECTORY_CACHE_ENV_KEYS.map((key) => process.env[key] ?? ""),
  ].join("\0");
  const cached = safeDirectoryCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const env = buildUserConfigReadEnv(runtime.untrustedRoots);
  const values: string[] = [];
  const scopes = isGitBooleanTrue(process.env["GIT_CONFIG_NOSYSTEM"])
    ? ["--global"]
    : ["--system", "--global"];
  for (const scope of scopes) {
    try {
      const { stdout } = await gitProcessRunner(
        runtime.gitPath,
        ["config", scope, "--includes", "-z", "--get-all", "safe.directory"],
        processOptions(runtime, env, { maxBufferBytes: 1024 * 1024 }),
      );
      const parts = stdout.split("\0");
      if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
      for (const part of parts) values.push(part);
    } catch {
      // Exit status 1 = key not set; any other failure forwards nothing.
    }
  }
  const forwarded =
    values.length > MAX_FORWARDED_SAFE_DIRECTORIES
      ? values.slice(values.length - MAX_FORWARDED_SAFE_DIRECTORIES)
      : values;
  cacheSet(safeDirectoryCache, cacheKey, forwarded);
  return forwarded;
}

export function safeDirectoryFlags(values: readonly string[]): string[] {
  const flags: string[] = [];
  for (const value of values) {
    flags.push("-c", `safe.directory=${value}`);
  }
  return flags;
}

async function probeGitVersion(
  runtime: GitRuntime,
  env: Readonly<Record<string, string>>,
): Promise<GitVersion | null> {
  const cached = gitVersionCache.get(runtime.gitPath);
  if (cached !== undefined) return cached;
  try {
    const { stdout } = await gitProcessRunner(
      runtime.gitPath,
      ["--version"],
      processOptions(runtime, env, { maxBufferBytes: 64 * 1024 }),
    );
    const parsed = parseGitVersion(stdout);
    if (parsed !== null) cacheSet(gitVersionCache, runtime.gitPath, parsed);
    return parsed;
  } catch {
    return null;
  }
}

const PARTIAL_CLONE_KEY_PATTERN =
  "^(extensions\\.partialclone|remote\\..+\\.promisor|remote\\..+\\.partialclonefilter)$";

export async function assertPartialCloneSupported(
  runtime: GitRuntime,
  root: string,
  env: Readonly<Record<string, string>>,
  safeFlags: readonly string[],
): Promise<void> {
  const version = await probeGitVersion(runtime, env);
  if (version !== null && isAtLeast(version, GIT_MIN_VERSION_FOR_PARTIAL_CLONE)) return;
  let partialClone: boolean;
  try {
    await gitProcessRunner(
      runtime.gitPath,
      [
        ...repositoryGlobalOptions(root),
        ...safeFlags,
        "config",
        "--includes",
        "-z",
        "--get-regexp",
        PARTIAL_CLONE_KEY_PATTERN,
      ],
      processOptions(runtime, env, { maxBufferBytes: 1024 * 1024 }),
    );
    partialClone = true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) {
      partialClone = false;
    } else {
      throw mapGitSpawnError(error, "config");
    }
  }
  if (!partialClone) return;
  const found =
    version === null
      ? "an unrecognized git version"
      : `git ${String(version.major)}.${String(version.minor)}.${String(version.patch)}`;
  throw new GraphRepositoryError(
    "compare/git-unavailable",
    `This repository is a partial clone (promisor remote configured) and ${found} cannot read it safely: ` +
      "git 2.45 or newer is required for partial-clone repositories, because older versions may fetch " +
      "missing objects from the remote during a read. Upgrade git or analyze a full clone.",
  );
}

/**
 * Wording of a git process that was stopped before it finished (its time limit ran out,
 * or a signal ended it). The code stays `compare/git-command-failed` so existing callers
 * keep working; callers that must tell a stop from a bad ref or a missing repository
 * look for this phrase in the message, the same way the byte-budget overflow is
 * recognised by its `maxBuffer` text. The phrase is pinned by tests that drive a stopped
 * process through the real launcher.
 */
const GIT_PROCESS_STOPPED_PHRASE = "was stopped before it finished";

export function mapGitSpawnError(error: unknown, subcommand: string): GraphRepositoryError {
  if (error instanceof GraphRepositoryError) return error;
  const candidate = error as {
    code?: unknown;
    stderr?: unknown;
    message?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  if (candidate.code === "ENOENT") {
    gitRuntimeCache.clear();
    return new GraphRepositoryError(
      "compare/git-unavailable",
      "git could not be run: the resolved git executable was not found",
    );
  }
  const stderr = typeof candidate.stderr === "string" ? candidate.stderr.trim() : "";
  if (/dubious ownership/i.test(stderr)) {
    safeDirectoryCache.clear();
    return new GraphRepositoryError(
      "compare/git-unavailable",
      "git refused to read the repository because it is owned by a different user (dubious ownership). " +
        "If you trust it, add it to safe.directory in your global or system git config " +
        "(git config --global --add safe.directory <path>) and retry.",
    );
  }
  // execFile sets `killed` (and `signal`) when its `timeout` expires and it ends the child.
  // A byte-budget overflow (`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) is a different failure.
  const endedBySignal =
    candidate.killed === true || (typeof candidate.signal === "string" && candidate.signal.length > 0);
  if (endedBySignal && candidate.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new GraphRepositoryError(
      "compare/git-command-failed",
      `git ${subcommand} failed: the git process ${GIT_PROCESS_STOPPED_PHRASE} ` +
        `(it ran past its time limit or was ended by a signal)${stderr.length > 0 ? `: ${stderr}` : ""}`,
    );
  }
  const detail =
    stderr.length > 0 ? stderr : String(candidate.message ?? String(error));
  return new GraphRepositoryError(
    "compare/git-command-failed",
    `git ${subcommand} failed: ${detail}`,
  );
}
