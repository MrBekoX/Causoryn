/**
 * Cargo build process execution with output budgets, timeouts, and Windows
 * process-tree termination — @causoryn/adapter-rust (M1-Rust).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import {
  isFullyQualifiedPath,
  isWithinUntrustedRoots,
  registerSidecarProcess,
  resolveWindowsSystemExecutable,
  terminateChildProcess,
  watchSidecarProcessExit,
} from "@causoryn/sidecar-ipc";
import {
  buildToolEnv,
  CARGO_ENV_ALLOWLIST,
  isSafeAbsoluteDirPath,
  isSafeCommandPath,
  resolveCargoExecutable,
  resolveCargoHomeDir,
} from "./cargo-env.js";

/**
 * cargo build çıktı birikimi için varsayılan akış üst sınırı (char).
 * Worker yanıt bütçesinin (DEFAULT_RESPONSE_MAX_CHARS, 64M) aynasıdır —
 * güvenlik bulgusu karşılığı: build çıktısı timeout penceresinde
 * sınırsız birikemez.
 */
export const DEFAULT_BUILD_OUTPUT_MAX_CHARS = 64 * 1024 * 1024;

/**
 * cargo build spawn enjeksiyonu imzası (yalnızca testler) — adapters/rust
 * SpawnFunction deseninin cargo stdio'suna (ignore|pipe|pipe) uyarlanan
 * karşılığı; default node:child_process.spawn.
 */
export type CargoSpawnFunction = (
  command: string,
  args: readonly string[],
  options: {
    readonly stdio: ["ignore", "pipe", "pipe"];
    readonly env: Readonly<Record<string, string>>;
    readonly cwd?: string;
    readonly shell?: false;
    readonly windowsHide?: true;
  },
) => ChildProcess;

/** cargo build koşum sonucu — adapter fallback kararı buna göre verir. */
export interface CargoBuildOutcome {
  /** exit kodu; spawn hatası / sinyal / zaman aşımında null. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Süreç başlatılamadıysa (ENOENT vb.) insan-okur sebep; yoksa boş. */
  readonly spawnError: string;
}

/**
 * cargo build zaman aşımında doğrudan cargo sürecinin ÖTESİNDE rustc/
 * codegen TORUN süreçlerini de sonlandırır (win32):
 * %SystemRoot%\System32\taskkill.exe (absolute, its own directory as cwd) +
 * /pid <KENDİ çocuğumuzun sayısal pid'i> /T (ağaç) /F (zorla). pid kullanıcı
 * girdisi DEĞİLDİR; shell yoktur. The returned promise settles when
 * taskkill has finished; the direct kill of cargo follows only then (see
 * terminateChildProcess), so taskkill /T still finds rustc beneath the live
 * cargo parent. Without a pid or off win32 nothing is started (undefined).
 */
function killBuildTree(
  spawnFn: CargoSpawnFunction,
  child: ChildProcess,
  env: Readonly<Record<string, string>>,
): Promise<void> | undefined {
  if (process.platform !== "win32") return undefined;
  const pid = child.pid;
  if (pid === undefined) return undefined;
  const taskkill = resolveWindowsSystemExecutable("taskkill.exe");
  return new Promise<void>((resolveKill) => {
    let killer: ChildProcess;
    try {
      killer = spawnFn(
        taskkill,
        ["/pid", String(pid), "/T", "/F"],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env,
          cwd: dirname(taskkill),
          shell: false,
          windowsHide: true,
        },
      );
    } catch {
      // spawnFn enjeksiyonları senkron patlayabilir; the direct kill follows.
      resolveKill();
      return;
    }
    killer.on("error", () => {
      resolveKill(); // taskkill yoksa/hata verirse doğrudan kill yeterli
    });
    killer.once("exit", () => {
      killer.removeAllListeners();
      killer.on("error", () => {});
      resolveKill();
    });
  });
}

function buildFailure(spawnError: string): Promise<CargoBuildOutcome> {
  return Promise.resolve({ status: null, stdout: "", stderr: "", spawnError });
}

/**
 * cargo build'i absolute cargo path + sabit argümanlarla çalıştırır
 * (shell yok; child env allowlist'li, PATH sanitized). cwd is the
 * manifest's directory, which must not be inside an untrusted root.
 * `--locked` is always passed: dependencies come from the shipped
 * Cargo.lock only (without one, cargo refuses to create it).
 * Zaman aşımında ve çıktı bütçesi aşımında süreç kill edilir (win32'de
 * ağaç-kill ile) ve status=null döner; çağıran bunu "derlenemedi" olarak
 * raporlar.
 */
export function runCargoBuild(input: {
  manifestPath: string;
  timeoutMs: number;
  /**
   * Yazılabilir derleme hedef dizini (--target-dir + CARGO_TARGET_DIR); it
   * must be an absolute local path (isSafeAbsoluteDirPath).
   */
  targetDir?: string;
  /**
   * Her çıktı akışı (stdout/stderr) için char üst sınırı; tanımsızsa 64M
   * (worker yanıt bütçesinin aynası). Güvenlik bulgusu karşılığı: cargo
   * build çıktısı timeout penceresinde sınırsız birikemez — aşım → süreç
   * kill + status:null; saklanan kuyruk baştan bütçeye kırpılır.
   */
  outputMaxChars?: number;
  /** Explicit absolute cargo executable; default resolveCargoExecutable(). */
  cargoExecutable?: string;
  /** cargo-home bin directory searched before PATH. */
  cargoHomeDir?: string | null;
  /** Analyzed workspace root(s): cargo never runs with a cwd inside them. */
  untrustedRoots?: readonly string[];
  /** Test enjeksiyonu; default node:child_process.spawn. */
  spawnFn?: CargoSpawnFunction;
}): Promise<CargoBuildOutcome> {
  if (!isSafeCommandPath(input.manifestPath) || !isAbsolute(input.manifestPath)) {
    return buildFailure("cargo build refused: invalid manifestPath (it must be a safe absolute path)");
  }
  if (input.targetDir !== undefined && !isSafeAbsoluteDirPath(input.targetDir)) {
    return buildFailure(
      "cargo build refused: invalid CARGO_TARGET_DIR path (it must be an absolute local directory)",
    );
  }
  const inheritedTargetDir = process.env["CARGO_TARGET_DIR"];
  if (
    input.targetDir === undefined &&
    inheritedTargetDir !== undefined &&
    inheritedTargetDir.length > 0 &&
    !isSafeAbsoluteDirPath(inheritedTargetDir)
  ) {
    return buildFailure(
      "cargo build refused: invalid CARGO_TARGET_DIR path in the environment (it must be an absolute local directory)",
    );
  }
  const untrustedRoots = input.untrustedRoots ?? [];
  const cargoCwd = dirname(input.manifestPath);
  if (isWithinUntrustedRoots(cargoCwd, untrustedRoots)) {
    return buildFailure(
      `cargo build refused: the crate directory is inside the analyzed workspace (${cargoCwd})`,
    );
  }
  let cargo: string | null;
  if (input.cargoExecutable !== undefined) {
    cargo = isFullyQualifiedPath(input.cargoExecutable) ? input.cargoExecutable : null;
  } else {
    cargo = resolveCargoExecutable({
      ...(input.cargoHomeDir !== undefined ? { cargoHomeDir: input.cargoHomeDir } : {}),
      untrustedRoots,
    });
  }
  if (cargo === null) {
    return buildFailure(
      "cargo build was not started: cargo was not found on PATH or in the cargo home directory outside the analyzed workspace",
    );
  }
  const spawnFn = input.spawnFn ?? spawn;
  const outputMaxChars = input.outputMaxChars ?? DEFAULT_BUILD_OUTPUT_MAX_CHARS;
  const childEnv = buildToolEnv(
    CARGO_ENV_ALLOWLIST,
    input.cargoHomeDir !== undefined ? input.cargoHomeDir : resolveCargoHomeDir(),
    untrustedRoots,
  );
  if (input.targetDir !== undefined) {
    childEnv["CARGO_TARGET_DIR"] = input.targetDir;
  }
  const cargoArgs = [
    "build",
    "--locked",
    "--manifest-path",
    input.manifestPath,
    ...(input.targetDir !== undefined ? ["--target-dir", input.targetDir] : []),
  ];

  return new Promise((resolveBuild) => {
    let settled = false;
    let stdoutText = "";
    let stderrText = "";
    let child: ChildProcess | null = null;

    /** win32: taskkill /T first (rustc/codegen torun süreçleri), then the direct kill. */
    const treeKill = (running: ChildProcess): Promise<void> | undefined =>
      killBuildTree(spawnFn, running, childEnv);
    const terminate = (): void => {
      if (child === null) return;
      terminateChildProcess(child, treeKill);
    };

    const finish = (outcome: CargoBuildOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.removeAllListeners();
      child?.stdout?.removeAllListeners();
      child?.stderr?.removeAllListeners();
      child?.on("error", () => {}); // temizlik sonrası olaylar yutulur
      // The sidecar registry keeps tracking cargo until it has really exited.
      if (child !== null) watchSidecarProcessExit(child);
      resolveBuild(outcome);
    };

    const timer = setTimeout(() => {
      // win32: rustc/codegen torun süreçleri de sonlandırılır (savunma
      // derinliği; go worker taskkill deseni).
      terminate();
      finish({
        status: null,
        stdout: stdoutText,
        stderr: stderrText,
        spawnError: `cargo build did not finish within ${String(input.timeoutMs)} ms (timeout); the process was terminated`,
      });
    }, input.timeoutMs);

    try {
      child = spawnFn(cargo, cargoArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
        cwd: cargoCwd,
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      finish({
        status: null,
        stdout: "",
        stderr: "",
        spawnError: `cargo process could not be started: ${detail}`,
      });
      return;
    }
    // Recorded with its tree-kill hook, so the thread can stop it (and rustc) at once.
    registerSidecarProcess(child, treeKill);

    child.on("error", (error: Error) => {
      const detail = error instanceof Error ? error.message : String(error);
      finish({
        status: null,
        stdout: stdoutText,
        stderr: stderrText,
        spawnError: `cargo process could not be started: ${detail}`,
      });
    });

    /** Tek akış için bütçeli biriktirici (stdout/stderr ortak disiplin). */
    const accumulate = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const incoming = chunk.toString("utf8");
      const current = stream === "stdout" ? stdoutText : stderrText;
      if (current.length + incoming.length > outputMaxChars) {
        const capped = (current + incoming).slice(0, outputMaxChars);
        if (stream === "stdout") stdoutText = capped;
        else stderrText = capped;
        terminate();
        finish({
          status: null,
          stdout: stdoutText,
          stderr: stderrText,
          spawnError: `cargo build ${stream} output exceeded the ${String(outputMaxChars)} character limit; the process was terminated`,
        });
        return;
      }
      if (stream === "stdout") stdoutText += incoming;
      else stderrText += incoming;
    };

    child.stdout?.on("data", accumulate("stdout"));
    child.stderr?.on("data", accumulate("stderr"));

    child.on("exit", (code: number | null) => {
      finish({
        status: code,
        stdout: stdoutText,
        stderr: stderrText,
        spawnError: "",
      });
    });
  });
}
