/**
 * @causoryn/sidecar-ipc — ortak sidecar worker süreç IPC çekirdeği
 * (TŞ v2.1 §7 adapter izolasyonu, §9 resource budget).
 *
 * Dört dilin sidecar adapter'larının (csharp-roslyn, python, go, rust)
 * paylaştığı süreç yönetimi disiplini:
 * - analyze başına taze süreç (long-lived daemon değil; durum sızıntısı yok).
 * - Allowlist tabanlı minimal child env + deterministik override desteği.
 * - Satır-bazlı NDJSON stdout framing (kısmi parça biriktirme, boş satır atlama,
 *   ilk tam JSON satırında çözümleme).
 * - Per-request timeout + responseMaxChars + stderrMaxChars karakter bütçeleri.
 * - stdin EPIPE yutma (erken çöken worker motoru düşürmez) ve onKillChild
 *   kancası (örn. Go `go run` modunda ağaç-kill).
 * - Per-thread registry of the running sidecar processes with their
 *   tree-kill hooks (registerSidecarProcess / terminateSidecarProcesses /
 *   onSidecarProcessEvent), so a thread can stop all of them at once and
 *   report their pids.
 */
export {
  collectUntrustedRoots,
  isFullyQualifiedPath,
  isWithinUntrustedRoots,
  processCwdUntrustedRoot,
  readPathVariable,
  resolveExecutable,
  resolveWindowsSystemExecutable,
  sanitizePathValue,
  trustedSearchDirectories,
  trustedWorkingDirectory,
  withoutCwdExecutableSearch,
  type ExecutableSearchEnv,
  type ResolveExecutableOptions,
} from "@causoryn/workspace/exec";

export {
  DEFAULT_KILL_FALLBACK_MS,
  buildAllowlistedWorkerEnv,
  onSidecarProcessEvent,
  registerSidecarProcess,
  resolveCausorynAssetRoot,
  runningSidecarProcessIds,
  terminateChildProcess,
  terminateSidecarProcesses,
  watchSidecarProcessExit,
  type ProcessTreeKill,
  type ResolveCausorynAssetRootOptions,
  type SidecarProcessEvent,
  type SidecarProcessListener,
} from "./process-registry.js";

export {
  DEFAULT_RESPONSE_MAX_CHARS,
  EXIT_DRAIN_GRACE_MS,
  createWindowsProcessTreeKiller,
  executeSidecarAnalyze,
  resolveWorkerCommand,
  runLineJsonWorker,
  withSanitizedPath,
  workerUnavailable,
  type ExecuteSidecarAnalyzeInput,
  type RequiredAbsolutePathSpec,
  type RunLineJsonWorkerInput,
  type SidecarCommandSpec,
  type SidecarSpawnFunction,
  type SidecarSpawnOptions,
  type WorkerRunOutcome,
} from "./worker-runner.js";
