import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * How long a tree-kill hook may run before the direct kill is applied anyway
 * (a hung `taskkill` must not leave the worker running).
 */
export const DEFAULT_KILL_FALLBACK_MS = 5_000;

/**
 * Tree-kill hook: terminates the child's whole process tree (e.g. Windows
 * `taskkill /T /F`). It may return a promise that settles once the tree
 * kill has finished.
 */
export type ProcessTreeKill = (child: ChildProcess) => void | PromiseLike<void>;

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Terminates a running child process. Without a tree-kill hook the child is
 * killed directly. With a hook, the hook runs FIRST and the direct kill only
 * follows once the hook has settled (or after `fallbackMs`, or right away
 * when the hook throws or returns nothing): killing the parent first would
 * leave its own children without a live parent, and `taskkill /T` can then
 * no longer find them. Never throws.
 */
export function terminateChildProcess(
  child: ChildProcess,
  treeKill?: ProcessTreeKill,
  fallbackMs: number = DEFAULT_KILL_FALLBACK_MS,
): void {
  const directKill = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill();
    } catch {
      // The process is already gone or cannot be signalled.
    }
  };
  if (treeKill === undefined) {
    directKill();
    return;
  }
  let pending: void | PromiseLike<void>;
  try {
    pending = treeKill(child);
  } catch {
    directKill();
    return;
  }
  if (!isPromiseLike(pending)) {
    directKill();
    return;
  }
  let settled = false;
  const afterTreeKill = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(fallbackTimer);
    directKill();
  };
  // Both callbacks run asynchronously, after fallbackTimer is initialized.
  const fallbackTimer = setTimeout(afterTreeKill, fallbackMs);
  fallbackTimer.unref();
  Promise.resolve(pending).then(afterTreeKill, afterTreeKill);
}

/* ------------------------------------------------------------------ */
/* Running sidecar processes of this thread                            */
/* ------------------------------------------------------------------ */

/** A sidecar process of this thread was started, or has exited. */
export interface SidecarProcessEvent {
  readonly type: "spawned" | "exited";
  readonly pid: number;
}

export type SidecarProcessListener = (event: SidecarProcessEvent) => void;

interface RegisteredSidecarProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly treeKill: ProcessTreeKill | undefined;
  readonly killFallbackMs: number;
  readonly exited: Promise<void>;
  readonly markExited: () => void;
}

/**
 * Sidecar processes started on this thread that have not exited yet (module
 * state, so one registry per thread: a worker thread has its own).
 */
const runningSidecarProcesses = new Map<ChildProcess, RegisteredSidecarProcess>();
const sidecarProcessListeners = new Set<SidecarProcessListener>();

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function notifySidecarProcessListeners(event: SidecarProcessEvent): void {
  for (const listener of [...sidecarProcessListeners]) {
    try {
      listener(event);
    } catch {
      // A listener never breaks process management.
    }
  }
}

/**
 * Records a started sidecar process together with the tree-kill hook its
 * runner terminates it with, so terminateSidecarProcesses can stop it the
 * same way and the thread's listeners learn its pid. It is forgotten once it
 * exits. A runner that removes all listeners of `child` (for example after its
 * answer) calls watchSidecarProcessExit again. A child without a pid (its
 * spawn failed) is not recorded. Never throws.
 */
export function registerSidecarProcess(
  child: ChildProcess,
  treeKill?: ProcessTreeKill,
  killFallbackMs: number = DEFAULT_KILL_FALLBACK_MS,
): void {
  try {
    const pid = child.pid;
    if (pid === undefined || runningSidecarProcesses.has(child) || hasChildExited(child)) return;
    let markExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      markExited = (): void => {
        if (runningSidecarProcesses.get(child)?.pid !== pid) return;
        runningSidecarProcesses.delete(child);
        resolve();
        notifySidecarProcessListeners({ type: "exited", pid });
      };
    });
    runningSidecarProcesses.set(child, { child, pid, treeKill, killFallbackMs, exited, markExited });
    notifySidecarProcessListeners({ type: "spawned", pid });
    watchSidecarProcessExit(child);
  } catch {
    // An unusual child object (a test double) is simply not recorded.
  }
}

/**
 * (Re)attaches the registry's exit listener to a recorded sidecar process: a
 * runner calls it after `removeAllListeners()` on the child. Never throws.
 */
export function watchSidecarProcessExit(child: ChildProcess): void {
  const entry = runningSidecarProcesses.get(child);
  if (entry === undefined) return;
  try {
    if (hasChildExited(child)) {
      entry.markExited();
      return;
    }
    child.once("exit", entry.markExited);
  } catch {
    // An unusual child object (a test double) is simply not watched.
  }
}

/** Subscribes to this thread's sidecar process events; returns the unsubscribe function. */
export function onSidecarProcessEvent(listener: SidecarProcessListener): () => void {
  sidecarProcessListeners.add(listener);
  return () => {
    sidecarProcessListeners.delete(listener);
  };
}

/** Pids of the sidecar processes of this thread that have not exited yet. */
export function runningSidecarProcessIds(): number[] {
  return [...runningSidecarProcesses.values()].map((entry) => entry.pid);
}

/**
 * Terminates every running sidecar process of this thread with the tree-kill
 * hook its runner registered (terminateChildProcess: the hook first, then the
 * direct kill) and resolves once all of them have exited, or after `waitMs`.
 * Never rejects.
 */
export function terminateSidecarProcesses(waitMs: number): Promise<void> {
  const entries = [...runningSidecarProcesses.values()];
  if (entries.length === 0) return Promise.resolve();
  for (const entry of entries) {
    terminateChildProcess(entry.child, entry.treeKill, entry.killFallbackMs);
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    void Promise.all(entries.map((entry) => entry.exited)).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export interface ResolveCausorynAssetRootOptions {
  readonly maxWalkDepth?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Sidecar worker kaynaklarının kök dizinini (`native/` ağacını barındıran
 * dizin) hem monorepo düzeninde (derinlik 3) hem de paketlenmiş tek-dosya
 * bundle düzeninde (derinlik 1) çözümler.
 */
export function resolveCausorynAssetRoot(
  importMetaUrl: string,
  options?: ResolveCausorynAssetRootOptions,
): string {
  const env = options?.env ?? process.env;
  const envOverride = env["CAUSORYN_ASSET_ROOT"];
  if (envOverride !== undefined && envOverride.trim().length > 0) {
    return path.resolve(envOverride.trim());
  }

  const startDir = path.dirname(fileURLToPath(importMetaUrl));
  const maxWalkDepth = options?.maxWalkDepth ?? 4;
  let dir = startDir;
  for (let depth = 0; depth <= maxWalkDepth; depth += 1) {
    if (existsSync(path.join(dir, "native", "python-worker", "worker.py"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return path.dirname(path.dirname(path.dirname(startDir)));
}

/**
 * Worker alt sürecine geçilecek minimum ortamı kurar: yalnızca allowlist'teki
 * boş-olmayan parent değişkenleri kopyalanır (gizli anahtar/token sızmaz);
 * varsa overrides değerleri üstüne koşulsuz uygulanır.
 */
export function buildAllowlistedWorkerEnv(
  allowlist: readonly string[],
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const value = process.env[key];
    if (value !== undefined && value.length > 0) {
      env[key] = value;
    }
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      env[key] = value;
    }
  }
  return env;
}
