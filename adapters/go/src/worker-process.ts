/**
 * Go worker süreç yönetimi — spawn, istek yazma, satır-bazlı framing ve
 * per-request timeout (M1-Go; native/go-worker/PROTOCOL.md v1).
 *
 * Ortak IPC çekirdeği (@causoryn/sidecar-ipc) üzerinden yürütülür:
 * - goWorkerBinaryPath VERİLMİŞSE: [binaryPath, []] — önceden derlenmiş binary.
 * - DEĞİLSE: [goBinaryPath, ["run", "./cmd/worker"]] + cwd=workerDir ve
 *   win32'de ağaç-kill (torun worker temizliği).
 * Komut her iki modda config sabitidir; kullanıcı girdisi asla komut satırına
 * interpole edilmez (kırmızı çizgi 6).
 */
import {
  executeSidecarAnalyze,
  type WorkerRunOutcome,
} from "@causoryn/sidecar-ipc";
import {
  DEFAULT_RESPONSE_MAX_CHARS,
  WORKER_ENV_ALLOWLIST,
  type SpawnFunction,
} from "./types.js";

export type { WorkerRunOutcome } from "@causoryn/sidecar-ipc";

/**
 * Go toolchain isolation for both `go run` and the prebuilt binary:
 * - GOTOOLCHAIN=local: never switch to (or download) another toolchain,
 * - GOWORK=off: no go.work discovery,
 * - GOPROXY=off: no network (the worker module has no dependencies),
 * - GOENV=off: the user-level go env file (`go env -w`) is not read, so
 *   GOFLAGS / CC / GOTOOLCHAIN values stored there do not apply,
 * - GOFLAGS=-mod=readonly: go.mod is never rewritten,
 * - CGO_ENABLED=0: the pure-Go worker never starts a C compiler.
 */
const GO_ISOLATION_ENV_OVERRIDES = {
  GOTOOLCHAIN: "local",
  GOWORK: "off",
  GOPROXY: "off",
  GOENV: "off",
  GOFLAGS: "-mod=readonly",
  CGO_ENABLED: "0",
} as const;

export interface RunGoWorkerAnalyzeInput {
  readonly goBinaryPath: string;
  /** Boş değilse önceden derlenmiş binary modu (args boş dizi). */
  readonly goWorkerBinaryPath: string;
  /** go module kökü — SABİT cwd (kullanıcı girdisi değildir). */
  readonly workerDir: string;
  /** Tek analyze isteği (JSON'a serileştirilir; stdin'e tek satır yazılır). */
  readonly requestPayload: unknown;
  readonly requestTimeoutMs: number;
  /** Tek yanıt satırı üst sınırı (char); aşım → kill + fallback. */
  readonly responseMaxChars?: number;
  /**
   * Birikmiş stderr için char üst sınırı; tanımsızsa 64M (yanıt
   * bütçesinin aynası). Aşım → süreç kill + L0/L1 fallback; saklanan
   * kuyruk baştan bütçeye kırpılır.
   */
  readonly stderrMaxChars?: number;
  /** Test enjeksiyonu; default node:child_process.spawn. */
  readonly spawnProcess?: SpawnFunction;
  /**
   * Analyzed workspace root(s): PATH entries inside them are never used to
   * resolve the go executable (the process cwd is always included).
   */
  readonly untrustedRoots?: readonly string[];
}

export function runGoWorkerAnalyze(
  input: RunGoWorkerAnalyzeInput,
): Promise<WorkerRunOutcome> {
  const isBinaryMode = input.goWorkerBinaryPath.length > 0;
  return executeSidecarAnalyze({
    requiredAbsolutePaths: [
      { value: input.workerDir, label: "Go worker directory" },
    ],
    envAllowlist: WORKER_ENV_ALLOWLIST,
    envOverrides: GO_ISOLATION_ENV_OVERRIDES,
    ...(input.untrustedRoots !== undefined
      ? { untrustedRoots: input.untrustedRoots }
      : {}),
    command: isBinaryMode
      ? {
          kind: "absolute",
          path: input.goWorkerBinaryPath,
          label: "prebuilt Go worker binary path",
        }
      : { kind: "resolve", command: input.goBinaryPath },
    args: isBinaryMode ? [] : ["run", "./cmd/worker"],
    cwd: input.workerDir,
    requestPayload: input.requestPayload,
    requestTimeoutMs: input.requestTimeoutMs,
    responseMaxChars: input.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    stderrMaxChars: input.stderrMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    ...(input.spawnProcess !== undefined
      ? { spawnProcess: input.spawnProcess }
      : {}),
    killProcessTreeOnWin32: !isBinaryMode,
  });
}
