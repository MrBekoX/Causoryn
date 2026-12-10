/**
 * Type declaration for build-lock.mjs: the test file that covers it (build-lock.test.ts) imports the
 * module; the implementation is JavaScript and only the build script and the tests use it.
 */

export const BUILD_LOCK_OWNER_FILE: string;
export const BUILD_LOCK_STALE_MS: number;
export const BUILD_LOCK_OWNERLESS_GRACE_MS: number;
export const BUILD_LOCK_WAIT_MS: number;

/** The lock directory of the build whose output is `distDir` (below the git-ignored node_modules/.cache of the repository). */
export function defaultBuildLockDir(repoRoot: string, distDir: string): string;

/** True while a process with this pid exists. */
export function isProcessAlive(pid: number): boolean;

export interface BuildLockOptions {
  readonly lockDir: string;
  readonly staleMs?: number;
  readonly ownerlessGraceMs?: number;
  readonly waitMs?: number;
  readonly pollMs?: number;
}

export interface BuildLock {
  readonly lockDir: string;
  readonly token: string;
  readonly release: () => void;
}

/** Takes the lock, waiting for a living holder and breaking a stale one. */
export function acquireBuildLock(options: BuildLockOptions): Promise<BuildLock>;

/** What `breakStaleLock` was told about the lock: why it is stale and the owner record that was judged. */
export interface StaleJudgement {
  readonly reason: string;
  readonly owner: { readonly pid: number; readonly token: string } | undefined;
}

/**
 * Breaks a lock that was judged stale. Returns true when this call removed it. A judgement that is
 * out of date (the lock was replaced by a living build) leaves the lock where it is.
 */
export function breakStaleLock(
  lockDir: string,
  judged: StaleJudgement,
  limits?: { readonly staleMs?: number; readonly ownerlessGraceMs?: number },
): boolean;
