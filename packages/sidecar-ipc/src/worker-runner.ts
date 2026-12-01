import { spawn as defaultSpawn, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  collectUntrustedRoots,
  isFullyQualifiedPath,
  resolveExecutable,
  resolveWindowsSystemExecutable,
  sanitizePathValue,
  withoutCwdExecutableSearch,
} from "@causoryn/workspace/exec";
import {
  buildAllowlistedWorkerEnv,
  registerSidecarProcess,
  terminateChildProcess,
  watchSidecarProcessExit,
  type ProcessTreeKill,
} from "./process-registry.js";

/** Tek yanıt satırı ve stderr birikimi için varsayılan karakter bütçesi (64 MiB). */
export const DEFAULT_RESPONSE_MAX_CHARS = 64 * 1024 * 1024;

/** Time stdout gets to drain after 'exit' when 'close' does not follow. */
export const EXIT_DRAIN_GRACE_MS = 1_000;

/** Worker spawn seçenekleri; shell her zaman kapalıdır, cwd yalnızca tanımlıyken eklenir. */
export interface SidecarSpawnOptions {
  readonly stdio: ["pipe", "pipe", "pipe"];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly shell: false;
  readonly windowsHide: true;
}

/** Sidecar worker süreç başlatıcı imzası (test enjeksiyonu uyumlu). */
export type SidecarSpawnFunction = (
  command: string,
  args: readonly string[],
  options: SidecarSpawnOptions,
) => ChildProcess;

/** Worker koşum sonucu — tüm sidecar adapter'ların ortak dönüş sözleşmesi. */
export interface WorkerRunOutcome {
  /** ok = geçerli ilk satır alındı; unavailable = başlatılamadı/çöktü; timeout = yanıt süresi aşıldı. */
  readonly status: "ok" | "unavailable" | "timeout";
  /** status=ok iken ilk satırın JSON parse edilmiş hâli; değilse null. */
  readonly response: unknown;
  /** Sürecin stderr çıktısı (bütçe dahilinde; fallback warning'lerine kaynak olur). */
  readonly stderr: string;
  /** İnsan-okur sebep — result.warnings içine aynen yazılır. */
  readonly detail: string;
}

export interface RunLineJsonWorkerInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  /** Tek analyze isteği (JSON'a serileştirilir; stdin'e tek satır yazılır). */
  readonly requestPayload: unknown;
  readonly requestTimeoutMs: number;
  /** Birikmiş yanıt satırı için char üst sınırı; tanımsızsa 64 MiB. */
  readonly responseMaxChars?: number;
  /** Birikmiş stderr için char üst sınırı; tanımsızsa 64 MiB. */
  readonly stderrMaxChars?: number;
  /** Test enjeksiyonu; default node:child_process.spawn. */
  readonly spawnProcess?: SidecarSpawnFunction;
  /**
   * Tree-kill hook used when a still-running child is terminated; it runs
   * before the direct kill (see terminateChildProcess).
   */
  readonly onKillChild?: ProcessTreeKill;
  /** Delay before the direct kill when onKillChild has not settled; default DEFAULT_KILL_FALLBACK_MS. */
  readonly killFallbackMs?: number;
}

/** `unavailable` outcome without starting a process. */
export function workerUnavailable(detail: string): WorkerRunOutcome {
  return { status: "unavailable", response: null, stderr: "", detail };
}

/**
 * Returns `env` with its PATH sanitized (empty, relative and untrusted-root
 * entries removed) so tools started by the worker cannot be picked up from
 * the analyzed workspace either.
 */
export function withSanitizedPath(
  env: Readonly<Record<string, string>>,
  untrustedRoots: readonly string[],
): Record<string, string> {
  const next: Record<string, string> = { ...env };
  for (const key of Object.keys(next)) {
    if (key.toUpperCase() !== "PATH") continue;
    const sanitized = sanitizePathValue(next[key] ?? "", untrustedRoots);
    if (sanitized.length > 0) next[key] = sanitized;
    else delete next[key];
  }
  return next;
}

/**
 * Resolves a configured worker command to an absolute executable using the
 * child's PATH (never the cwd, never an untrusted-root PATH entry).
 */
export function resolveWorkerCommand(
  command: string,
  env: Readonly<Record<string, string>>,
  untrustedRoots: readonly string[],
): { readonly command: string } | { readonly detail: string } {
  const resolved = resolveExecutable(command, { env, untrustedRoots });
  if (resolved === null) {
    return {
      detail: `worker process was not started: executable "${command}" was not found on PATH outside the analyzed workspace (relative paths are not accepted)`,
    };
  }
  return { command: resolved };
}

/**
 * Builds a Windows process-tree killer hook (`taskkill.exe /pid <pid> /T /F`)
 * for wrapper commands such as `go run` whose worker is a grandchild process.
 * Off win32 or when `child.pid` is missing, returns `undefined`.
 */
export function createWindowsProcessTreeKiller(
  spawnProcess: SidecarSpawnFunction,
  env: Readonly<Record<string, string>>,
): ProcessTreeKill {
  return (closing: ChildProcess): Promise<void> | undefined => {
    if (process.platform !== "win32") return undefined;
    const pid = closing.pid;
    if (pid === undefined) return undefined;
    const taskkill = resolveWindowsSystemExecutable("taskkill.exe");
    return new Promise<void>((resolveKill) => {
      let killer: ChildProcess;
      try {
        killer = spawnProcess(
          taskkill,
          ["/pid", String(pid), "/T", "/F"],
          {
            stdio: ["pipe", "pipe", "pipe"],
            env: withoutCwdExecutableSearch(env),
            cwd: dirname(taskkill),
            shell: false,
            windowsHide: true,
          },
        );
      } catch {
        // Test spawn injections may throw synchronously; direct kill follows.
        resolveKill();
        return;
      }
      killer.on("error", () => {
        resolveKill();
      });
      killer.once("exit", () => {
        killer.removeAllListeners();
        killer.on("error", () => {});
        resolveKill();
      });
    });
  };
}

/**
 * Tek satır JSON istek/yanıt protokolüyle çalışan sidecar worker sürecini
 * başlatır, bütçe ve zaman aşımı sınırlarıyla izler ve ilk geçerli JSON
 * satırında sonlandırır.
 */
export function runLineJsonWorker(
  input: RunLineJsonWorkerInput,
): Promise<WorkerRunOutcome> {
  // Bare or relative command names are refused: on Windows they are looked
  // up in the child cwd before PATH. Callers resolve tools with
  // resolveExecutable() first.
  if (!isFullyQualifiedPath(input.command)) {
    return Promise.resolve({
      status: "unavailable",
      response: null,
      stderr: "",
      detail: `worker process was not started: the command must be an absolute path (got: ${input.command})`,
    });
  }
  if (
    input.cwd !== undefined &&
    (input.cwd.trim().length === 0 || input.cwd.includes("\0"))
  ) {
    return Promise.resolve({
      status: "unavailable",
      response: null,
      stderr: "",
      detail: "worker process could not be started: invalid or empty cwd",
    });
  }

  const spawnProcess: SidecarSpawnFunction = input.spawnProcess ?? defaultSpawn;
  const responseMaxChars = input.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS;
  const stderrMaxChars = input.stderrMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS;

  return new Promise<WorkerRunOutcome>((resolveOutcome) => {
    let settled = false;
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
    let stderrText = "";
    let buffer = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const finish = (
      outcome: WorkerRunOutcome,
      closing: ChildProcess | null,
      alreadyExited = false,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer !== undefined) clearTimeout(exitDrainTimer);
      if (
        closing !== null &&
        !alreadyExited &&
        !closing.killed &&
        closing.exitCode === null &&
        closing.signalCode === null
      ) {
        terminateChildProcess(closing, input.onKillChild, input.killFallbackMs);
      }
      closing?.removeAllListeners();
      closing?.stdout?.removeAllListeners();
      closing?.stderr?.removeAllListeners();
      closing?.on("error", () => {});
      // The registry keeps tracking the process until it has really exited.
      if (closing !== null) watchSidecarProcessExit(closing);
      resolveOutcome(outcome);
    };

    const childEnv = withoutCwdExecutableSearch(input.env);
    const spawnOptions: SidecarSpawnOptions =
      input.cwd !== undefined
        ? {
            stdio: ["pipe", "pipe", "pipe"],
            env: childEnv,
            cwd: input.cwd,
            shell: false,
            windowsHide: true,
          }
        : {
            stdio: ["pipe", "pipe", "pipe"],
            env: childEnv,
            shell: false,
            windowsHide: true,
          };

    let child: ChildProcess;
    try {
      child = spawnProcess(input.command, input.args, spawnOptions);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      resolveOutcome({
        status: "unavailable",
        response: null,
        stderr: "",
        detail: `worker process could not be started: ${detail}`,
      });
      return;
    }
    registerSidecarProcess(child, input.onKillChild, input.killFallbackMs);

    const timer = setTimeout(() => {
      finish(
        {
          status: "timeout",
          response: null,
          stderr: stderrText,
          detail: `worker did not respond within ${String(input.requestTimeoutMs)} ms (timeout); the process was terminated and the next request uses a fresh process`,
        },
        child,
      );
    }, input.requestTimeoutMs);

    child.on("error", (error: Error) => {
      const detail = error instanceof Error ? error.message : String(error);
      finish(
        {
          status: "unavailable",
          response: null,
          stderr: stderrText,
          detail: `worker process could not be started: ${detail}`,
        },
        child,
      );
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const incoming = stderrDecoder.write(chunk);
      if (stderrText.length + incoming.length > stderrMaxChars) {
        stderrText = (stderrText + incoming).slice(0, stderrMaxChars);
        finish(
          {
            status: "unavailable",
            response: null,
            stderr: stderrText,
            detail: `worker stderr output exceeded the ${String(stderrMaxChars)} character limit; the process was terminated and the next request uses a fresh process with L0/L1 fallback`,
          },
          child,
        );
        return;
      }
      stderrText += incoming;
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      const incoming = stdoutDecoder.write(chunk);
      if (buffer.length + incoming.length > responseMaxChars) {
        finish(
          {
            status: "unavailable",
            response: null,
            stderr: stderrText,
            detail: `worker response line exceeded the ${String(responseMaxChars)} character limit; the process was terminated and the next request uses a fresh process with L0/L1 fallback`,
          },
          child,
        );
        return;
      }

      buffer += incoming;
      while (true) {
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex < 0) return;

        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line.length === 0) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          finish(
            {
              status: "unavailable",
              response: null,
              stderr: stderrText,
              detail: `worker response is not valid JSON: ${detail}`,
            },
            child,
          );
          return;
        }

        finish(
          {
            status: "ok",
            response: parsed,
            stderr: stderrText,
            detail: "",
          },
          child,
        );
        return;
      }
    });

    // 'exit' can fire before the last stdout chunk has been read: a worker that
    // answers, then sees EOF on stdin and exits 0 would otherwise lose its
    // response. The early-exit outcome is therefore reported on 'close' (all
    // stdio delivered), or EXIT_DRAIN_GRACE_MS after 'exit' when 'close' does
    // not follow (for example a grandchild still holds the pipe).
    const reportExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      finish(
        {
          status: "unavailable",
          response: null,
          stderr: stderrText,
          detail:
            signal !== null
              ? `worker terminated by signal (${signal})`
              : `worker exited (exit=${String(code ?? "unknown")}); stderr: ${stderrText.slice(0, 200).trim() || "(empty)"}`,
        },
        child,
        true,
      );
    };
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      exitDrainTimer = setTimeout(() => reportExit(code, signal), EXIT_DRAIN_GRACE_MS);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      reportExit(code, signal);
    });

    child.stdin?.on("error", () => {});

    try {
      child.stdin?.write(JSON.stringify(input.requestPayload) + "\n");
      child.stdin?.end();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      finish(
        {
          status: "unavailable",
          response: null,
          stderr: stderrText,
          detail: `request could not be written to the worker: ${detail}`,
        },
        child,
      );
    }
  });
}

export interface RequiredAbsolutePathSpec {
  readonly value: string;
  readonly label: string;
}

export type SidecarCommandSpec =
  | { readonly kind: "absolute"; readonly path: string; readonly label?: string }
  | { readonly kind: "resolve"; readonly command: string }
  | {
      readonly kind: "custom";
      readonly resolve: (ctx: {
        readonly env: Readonly<Record<string, string>>;
        readonly untrustedRoots: readonly string[];
      }) => { readonly command: string } | { readonly detail: string };
    };

export interface ExecuteSidecarAnalyzeInput {
  /** Paths that must be fully qualified local paths before building env or spawning. */
  readonly requiredAbsolutePaths?: readonly RequiredAbsolutePathSpec[];
  /** Parent environment keys allowed into the child process. */
  readonly envAllowlist: readonly string[];
  /** Deterministic env overrides applied unconditionally on top of the allowlist. */
  readonly envOverrides?: Readonly<Record<string, string>>;
  /** Optional adapter-specific env transform applied before PATH sanitization. */
  readonly transformEnv?: (
    env: Record<string, string>,
    untrustedRoots: readonly string[],
  ) => Record<string, string>;
  /** Analyzed workspace root(s) excluded from PATH resolution (process cwd is also included). */
  readonly untrustedRoots?: readonly string[];
  /** When false, skips untrusted-root PATH sanitization (default true). */
  readonly sanitizePath?: boolean;
  /** How the worker executable is validated or resolved to an absolute path. */
  readonly command: SidecarCommandSpec;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly requestPayload: unknown;
  readonly requestTimeoutMs: number;
  readonly responseMaxChars?: number;
  readonly stderrMaxChars?: number;
  readonly spawnProcess?: SidecarSpawnFunction;
  /** When true, attaches Windows `taskkill.exe /T /F` tree termination before direct kill. */
  readonly killProcessTreeOnWin32?: boolean;
  readonly onKillChild?: ProcessTreeKill;
  readonly killFallbackMs?: number;
}

/**
 * Shared sidecar analyze lifecycle helper used by language adapters
 * (csharp-roslyn, go, python, rust): validates required absolute paths,
 * builds an allowlisted + sanitized child env, resolves the worker command
 * to an absolute executable, and executes the single-request NDJSON IPC
 * exchange synchronously up to `spawnProcess` (no microtask gap before spawn).
 */
export function executeSidecarAnalyze(
  input: ExecuteSidecarAnalyzeInput,
): Promise<WorkerRunOutcome> {
  if (input.requiredAbsolutePaths !== undefined) {
    for (const req of input.requiredAbsolutePaths) {
      if (!isFullyQualifiedPath(req.value)) {
        return Promise.resolve(
          workerUnavailable(
            `worker process was not started: the ${req.label} must be absolute (got: ${req.value})`,
          ),
        );
      }
    }
  }

  const untrustedRoots = collectUntrustedRoots(input.untrustedRoots ?? []);
  const allowlistedEnv = buildAllowlistedWorkerEnv(input.envAllowlist, input.envOverrides);
  const transformedEnv =
    input.transformEnv !== undefined
      ? input.transformEnv(allowlistedEnv, untrustedRoots)
      : allowlistedEnv;
  const env =
    input.sanitizePath === false
      ? transformedEnv
      : withSanitizedPath(transformedEnv, untrustedRoots);

  let resolvedCommand: string;
  if (input.command.kind === "absolute") {
    if (!isFullyQualifiedPath(input.command.path)) {
      const label = input.command.label ?? "worker executable path";
      return Promise.resolve(
        workerUnavailable(
          `worker process was not started: the ${label} must be absolute (got: ${input.command.path})`,
        ),
      );
    }
    resolvedCommand = input.command.path;
  } else if (input.command.kind === "resolve") {
    const resolved = resolveWorkerCommand(input.command.command, env, untrustedRoots);
    if ("detail" in resolved) {
      return Promise.resolve(workerUnavailable(resolved.detail));
    }
    resolvedCommand = resolved.command;
  } else {
    const resolved = input.command.resolve({ env, untrustedRoots });
    if ("detail" in resolved) {
      return Promise.resolve(workerUnavailable(resolved.detail));
    }
    resolvedCommand = resolved.command;
  }

  const effectiveSpawn = input.spawnProcess ?? defaultSpawn;
  const onKillChild =
    input.onKillChild ??
    (input.killProcessTreeOnWin32 === true
      ? createWindowsProcessTreeKiller(effectiveSpawn, env)
      : undefined);

  return runLineJsonWorker({
    command: resolvedCommand,
    args: input.args,
    env,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    requestPayload: input.requestPayload,
    requestTimeoutMs: input.requestTimeoutMs,
    responseMaxChars: input.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    stderrMaxChars: input.stderrMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    ...(input.spawnProcess !== undefined ? { spawnProcess: input.spawnProcess } : {}),
    ...(onKillChild !== undefined ? { onKillChild } : {}),
    ...(input.killFallbackMs !== undefined ? { killFallbackMs: input.killFallbackMs } : {}),
  });
}
