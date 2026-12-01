/**
 * Pure read-only git validation, hardened environment construction, and
 * version parsing helpers for `@causoryn/workspace/git`.
 */
import path from "node:path";

import { GraphRepositoryError } from "@causoryn/domain/ports";

/**
 * Git-compatible null device path: POSIX `/dev/null`, Windows `NUL`.
 * Note: Node's `os.devNull` is `\\.\nul` on Windows, which Git for Windows
 * rejects in `GIT_CONFIG_GLOBAL`.
 */
export const GIT_DEV_NULL = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * Read-only git subcommand allowlist. No subcommand outside this set can reach
 * process execution.
 */
export const GIT_ALLOWED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "cat-file",
  "ls-tree",
  "rev-parse",
]);

const CAT_FILE_MODES: ReadonlySet<string> = new Set(["blob", "commit", "tag", "tree", "-t"]);
const LS_TREE_FLAGS: ReadonlySet<string> = new Set(["-r", "--full-tree", "-z"]);

/**
 * Per-invocation `-c` overrides placed BEFORE the subcommand so malicious
 * `.git/config` entries can never execute external commands.
 */
export const GIT_HARDENED_CONFIG_FLAGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${GIT_DEV_NULL}`,
  "-c",
  "core.pager=cat",
  "-c",
  "core.sshCommand=false",
  "-c",
  "core.askPass=",
  "-c",
  "credential.helper=",
  "-c",
  "diff.external=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.file.allow=never",
  "-c",
  "protocol.git.allow=never",
  "-c",
  "protocol.ssh.allow=never",
  "-c",
  "protocol.http.allow=never",
  "-c",
  "protocol.https.allow=never",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "protocol.ftp.allow=never",
  "-c",
  "protocol.ftps.allow=never",
  "-c",
  "safe.bareRepository=explicit",
];

/** Global options of every repository-bound git call (precede the subcommand). */
export function repositoryGlobalOptions(root: string): string[] {
  return ["-C", root, "--no-pager", ...GIT_HARDENED_CONFIG_FLAGS];
}

const MAX_REF_LENGTH = 200;
const REF_PATTERN = /^[A-Za-z0-9._/-]+(?:[~^][0-9]{0,6})*$/;
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** Special revision identifier representing the checked-out working tree. */
export const WORKING_TREE_REF = "working-tree";

export const DEFAULT_GIT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_TREE_ENTRIES = 200_000;
const MAX_BLOB_PATH_LENGTH = 1024;

/** Empty protocol allowlist disabling every git transport via `GIT_ALLOW_PROTOCOL`. */
export const GIT_ALLOW_NO_PROTOCOL = "";

export function assertRepoRoot(repoRoot: string): void {
  if (!path.isAbsolute(repoRoot)) {
    throw new GraphRepositoryError(
      "compare/invalid-repo-root",
      `repoRoot must be an absolute path: ${repoRoot}`,
    );
  }
}

/** Validates a Git ref name against linear-time grammar and check-ref-format rules. */
export function assertValidGitRef(ref: string): string {
  if (
    typeof ref !== "string" ||
    ref.length === 0 ||
    ref.length > MAX_REF_LENGTH ||
    !REF_PATTERN.test(ref)
  ) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Invalid ref format (pattern: [A-Za-z0-9._/-]+(?:[~^][0-9]{0,6})*, length 1–${String(MAX_REF_LENGTH)}): ${String(ref)}`,
    );
  }
  if (ref.startsWith("-")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '-' (including '--'; it could be read as a command-line option): ${ref}`,
    );
  }
  if (ref.startsWith(".")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '.': ${ref}`,
    );
  }
  if (ref.startsWith("/")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '/': ${ref}`,
    );
  }
  if (ref.includes("..")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '..': ${ref}`,
    );
  }
  if (ref.includes("@{")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '@{': ${ref}`,
    );
  }
  if (ref.includes("//")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '//': ${ref}`,
    );
  }
  const suffixStart = ref.search(/[~^]/);
  const baseRef = suffixStart >= 0 ? ref.slice(0, suffixStart) : ref;
  if (baseRef.endsWith("/")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not end with '/': ${ref}`,
    );
  }
  if (baseRef.endsWith(".lock")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not end with '.lock': ${ref}`,
    );
  }
  return ref;
}

/** Validates a POSIX blob path inside a git tree or working tree. */
export function assertValidBlobPath(blobPath: string): string {
  if (
    typeof blobPath !== "string" ||
    blobPath.length === 0 ||
    blobPath.length > MAX_BLOB_PATH_LENGTH
  ) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path must be non-empty and at most ${MAX_BLOB_PATH_LENGTH} characters: ${String(blobPath)}`,
    );
  }
  if (blobPath.includes("\\")) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path must not contain a backslash (git paths use '/'): ${blobPath}`,
    );
  }
  if (blobPath.startsWith("-")) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path must not start with '-' (it could be read as a command-line option): ${blobPath}`,
    );
  }
  if (blobPath.startsWith("/")) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path must not be absolute: ${blobPath}`,
    );
  }
  if (blobPath.includes(":")) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path must not contain ':' (drive letter / cat-file separator): ${blobPath}`,
    );
  }
  for (const segment of blobPath.split("/")) {
    if (segment.length === 0) {
      throw new GraphRepositoryError(
        "compare/invalid-blob-path",
        `Blob path must not contain an empty segment (double or trailing '/'): ${blobPath}`,
      );
    }
    if (segment === "." || segment === "..") {
      throw new GraphRepositoryError(
        "compare/invalid-blob-path",
        `Blob path must not contain a '.' or '..' segment: ${blobPath}`,
      );
    }
  }
  for (const character of blobPath) {
    if (character.charCodeAt(0) < 0x20) {
      throw new GraphRepositoryError(
        "compare/invalid-blob-path",
        "Blob path must not contain control characters",
      );
    }
  }
  return blobPath;
}

function notAllowed(message: string): GraphRepositoryError {
  return new GraphRepositoryError("compare/git-command-not-allowed", message);
}

function assertValidObjectName(objectName: string | undefined): void {
  if (objectName === undefined || objectName.length === 0 || objectName.startsWith("-")) {
    throw notAllowed(`git cat-file needs one object name that does not start with '-': ${String(objectName)}`);
  }
  const separator = objectName.indexOf(":");
  if (separator < 0) {
    assertValidGitRef(objectName);
    return;
  }
  assertValidGitRef(objectName.slice(0, separator));
  assertValidBlobPath(objectName.slice(separator + 1));
}

/** Refuses every argument shape the read APIs do not use. */
export function assertReadOnlyArguments(subcommand: string, args: readonly string[]): void {
  if (subcommand === "rev-parse") {
    if (
      args.length !== 4 ||
      args[1] !== "--verify" ||
      args[2] !== "--end-of-options" ||
      args[3] === undefined
    ) {
      throw notAllowed(
        "git rev-parse may only run in the read-only form ['rev-parse', '--verify', '--end-of-options', '<ref>^{commit}']",
      );
    }
    const rawTarget = args[3];
    const refToValidate = rawTarget.endsWith("^{commit}")
      ? rawTarget.slice(0, -"^{commit}".length)
      : rawTarget;
    assertValidGitRef(refToValidate);
    return;
  }
  if (subcommand === "cat-file") {
    if (args.length !== 3 || !CAT_FILE_MODES.has(args[1] ?? "")) {
      throw notAllowed(
        "git cat-file may only run as ['cat-file', 'blob'|'commit'|'tag'|'tree'|'-t', '<object>']; " +
          `rejected: ${JSON.stringify(args)}`,
      );
    }
    assertValidObjectName(args[2]);
    return;
  }
  if (subcommand === "ls-tree") {
    const flags = args.slice(1, -1);
    const ref = args.length >= 2 ? args[args.length - 1] : undefined;
    if (
      ref === undefined ||
      ref.startsWith("-") ||
      flags.some((flag) => !LS_TREE_FLAGS.has(flag)) ||
      new Set(flags).size !== flags.length
    ) {
      throw notAllowed(
        "git ls-tree may only run as ['ls-tree', ('-r'|'--full-tree'|'-z')..., '<ref>']; " +
          `rejected: ${JSON.stringify(args)}`,
      );
    }
    assertValidGitRef(ref);
  }
}

const GIT_ENV_ALLOWLIST = [
  "PATH",
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "TZ",
] as const;

const GIT_STRICTER_ONLY_PASSTHROUGH = ["GIT_TEST_ASSUME_DIFFERENT_OWNER"] as const;

function lookupEnv(
  sourceEnv: NodeJS.ProcessEnv,
  key: string,
  lowerIndex: ReadonlyMap<string, string | undefined> | null,
): string | undefined {
  return sourceEnv[key] ?? (lowerIndex !== null ? lowerIndex.get(key.toLowerCase()) : undefined);
}

/** Builds a minimal, hardened environment for read-only git child processes. */
export function buildGitEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  const lowerIndex =
    process.platform === "win32"
      ? new Map(Object.entries(sourceEnv).map(([k, v]) => [k.toLowerCase(), v]))
      : null;

  for (const key of [...GIT_ENV_ALLOWLIST, ...GIT_STRICTER_ONLY_PASSTHROUGH]) {
    const raw = lookupEnv(sourceEnv, key, lowerIndex);
    if (typeof raw === "string" && raw.length > 0) {
      env[key] = raw;
    }
  }
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_CONFIG_GLOBAL"] = GIT_DEV_NULL;
  env["GIT_ATTR_NOSYSTEM"] = "1";
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_NO_LAZY_FETCH"] = "1";
  env["GIT_OPTIONAL_LOCKS"] = "0";
  env["GIT_LFS_SKIP_SMUDGE"] = "1";
  env["GIT_ALLOW_PROTOCOL"] = GIT_ALLOW_NO_PROTOCOL;
  return env;
}

/** Minimum git version that honors `GIT_NO_LAZY_FETCH` for partial-clone safety. */
export const GIT_MIN_VERSION_FOR_PARTIAL_CLONE = { major: 2, minor: 45, patch: 0 } as const;

export interface GitVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** Parses `git version X.Y[.Z]...` output; null when unrecognized. */
export function parseGitVersion(output: string): GitVersion | null {
  const match = /^git version (\d+)\.(\d+)(?:\.(\d+))?/m.exec(output.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
  };
}

export function isAtLeast(version: GitVersion, minimum: GitVersion): boolean {
  if (version.major !== minimum.major) return version.major > minimum.major;
  if (version.minor !== minimum.minor) return version.minor > minimum.minor;
  return version.patch >= minimum.patch;
}
