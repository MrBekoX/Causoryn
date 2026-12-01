/**
 * Pure TypeScript I/O port contracts (ADR-014 Ring 0).
 *
 * All definitions here are platform-agnostic TypeScript interfaces and DTOs
 * with zero `node:*` imports and zero `Buffer` references. Ring 2
 * (`@causoryn/workspace`, `@causoryn/sidecar-ipc`) provides the concrete
 * implementations wired by the composition root.
 */

/* ------------------------------------------------------------------ */
/* GitReader                                                           */
/* ------------------------------------------------------------------ */

export type GitTreeEntryType = "blob" | "tree" | "commit";

/** `git ls-tree` entry; `sha` is omitted for `working-tree` reads. */
export interface GitTreeEntry {
  readonly mode: string;
  readonly type: GitTreeEntryType;
  readonly sha?: string;
  readonly path: string;
}

export interface RunGitOptions {
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

export interface ReadGitTreeOptions extends RunGitOptions {
  readonly maxEntries?: number;
}

/** Read-only git tree/blob reader port used by graph timeline and history analysis. */
export interface GitReader {
  readGitTree(
    repoRoot: string,
    ref: string,
    options?: ReadGitTreeOptions,
  ): Promise<readonly GitTreeEntry[]>;
  readGitBlob(
    repoRoot: string,
    ref: string,
    blobPath: string,
    options?: RunGitOptions,
  ): Promise<string>;
  resolveGitCommitRef?(
    repoRoot: string,
    ref: string,
    options?: RunGitOptions,
  ): Promise<string>;
  runGit?(
    repoRoot: string,
    args: readonly string[],
    options?: RunGitOptions,
  ): Promise<string>;
}

/* ------------------------------------------------------------------ */
/* SourceRevisionReader                                                */
/* ------------------------------------------------------------------ */

/** Working-tree git source revision metadata (`preflight` §10.3). */
export interface SourceRevision {
  readonly kind: "working-tree";
  readonly head: string;
  readonly dirty?: boolean;
}

export interface SourceRevisionResolution {
  readonly sourceRevision: SourceRevision | undefined;
  readonly limitations: readonly string[];
}

/** Read-only repository HEAD resolution port used by `packages/preflight`. */
export interface SourceRevisionReader {
  resolveSourceRevision(repoRoot: string): Promise<SourceRevisionResolution>;
}

/* ------------------------------------------------------------------ */
/* WikiArtifactWriter                                                  */
/* ------------------------------------------------------------------ */

export interface WikiOutputAllow {
  readonly allowed: true;
  readonly canonicalDir: string;
  readonly canonicalPath: string;
}

export interface WikiOutputDeny {
  readonly allowed: false;
  readonly code: string;
  readonly reason: string;
}

export type WikiOutputDecision = WikiOutputAllow | WikiOutputDeny;

/**
 * Authorized atomic directory/file writer port for `packages/wiki/src/export.ts`.
 * Abstracts `OutputAccessPolicy` authorization, subdirectory creation, and
 * atomic temp-file publish so Ring 1 wiki serialization stays free of `node:*`.
 */
export interface WikiArtifactWriter {
  authorizeDirectory(dirPath: string): WikiOutputDecision;
  authorizeFile(dirPath: string, fileName: string): WikiOutputDecision;
  publishFile(decision: WikiOutputAllow, content: string): void;
  ensureSubdirectory(parentDir: string, subDirName: string): string;
}

/* ------------------------------------------------------------------ */
/* ExecutableResolver                                                  */
/* ------------------------------------------------------------------ */

/** Platform names matching Node's `NodeJS.Platform` without importing `@types/node`. */
export type RuntimePlatform =
  | "aix"
  | "android"
  | "darwin"
  | "freebsd"
  | "haiku"
  | "linux"
  | "openbsd"
  | "sunos"
  | "win32"
  | "cygwin"
  | "netbsd";

export type ExecutableSearchEnv = Readonly<Record<string, string | undefined>>;

export interface ResolveExecutableOptions {
  /** Environment whose PATH is searched; defaults to runtime env in adapter. */
  readonly env?: ExecutableSearchEnv;
  /** PATH entries inside these roots are never searched. */
  readonly untrustedRoots?: readonly string[];
  /** Extra directories searched before PATH (same filtering rules). */
  readonly prependDirs?: readonly string[];
  /** Platform semantics to apply; defaults to current runtime platform. */
  readonly platform?: RuntimePlatform;
}

/** Hardened executable path and child-env resolver port. */
export interface ExecutableResolver {
  resolveExecutable(
    command: string,
    options?: ResolveExecutableOptions,
  ): string | null;
  resolveWindowsSystemExecutable(
    fileName: string,
    env?: ExecutableSearchEnv,
  ): string;
  withoutCwdExecutableSearch(
    env: Readonly<Record<string, string>>,
    platform?: RuntimePlatform,
  ): Record<string, string>;
}
