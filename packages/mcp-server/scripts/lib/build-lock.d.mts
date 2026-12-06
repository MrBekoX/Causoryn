/**
 * Type declaration for build-lock.mjs: the test file that covers it (build-lock.test.ts) imports the
 * module; the implementation is JavaScript and only the build script and the tests use it.
 */

export const BUILD_LOCK_OWNER_FILE: string;
export const BUILD_LOCK_STALE_MS: number;
export const BUILD_LOCK_OWNERLESS_GRACE_MS: number;
export const BUILD_LOCK_WAIT_MS: number;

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
