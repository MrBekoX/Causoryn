/**
 * Cargo toolchain environment, path validation, and executable resolution —
 * @causoryn/adapter-rust (M1-Rust).
 *
 * Spawn safety (red line 6):
 * - cargo is resolved to an ABSOLUTE path (cargo-home bin first, then PATH;
 *   never the cwd, never a PATH entry inside the analyzed workspace) and is
 *   started with fixed arguments and shell:false.
 * - isSafeCommandPath / isSafeAbsoluteDirPath filter override directories
 *   (control and shell meta characters) before any process is started.
 */
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import {
  resolveExecutable,
  sanitizePathValue,
  trustedWorkingDirectory,
  withoutCwdExecutableSearch,
} from "@causoryn/sidecar-ipc";

/**
 * cargo build alt sürecine geçilen ortam değişkeni allowlist'i (savunma
 * derinliği; csharp-roslyn WORKER_ENV_ALLOWLIST karşılığı): cargo'nun
 * ÇALIŞMASI için gereken küçüktür — PATH (rustc/linker), SystemRoot,
 * COMSPEC, TEMP/TMP (Windows süreç altyapısı), USERPROFILE/HOME
 * (cargo registry + .cargo konumu), CARGO_HOME/RUSTUP_HOME. Allowlist
 * dışı değerler (token/anahtar) sürece taşınmaz.
 */
export const CARGO_ENV_ALLOWLIST = [
  "PATH",
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "CARGO_TARGET_DIR",
] as const;

/** Worker alt süreci (yürütülebilir binary) için daraltılmış allowlist. */
export const WORKER_ENV_ALLOWLIST = [
  "PATH",
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
] as const;

/**
 * Dizin güvenlik filtresi (savunma katmanı 2): boş/aşırı uzun değerler,
 * kontrol karakterleri ve kabuk meta karakterleri reddedilir.
 * shell:false ile zaten kabuk yorumlaması yoktur; bu katman, PATH öneki
 * dizininin süreç başlatılmadan FİLTRElenmesini sağlar.
 */
export function isSafeCommandPath(value: string): boolean {
  if (value.length === 0 || value.length > 4096) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
    if ("<>|&;^$`\"'".includes(ch)) return false;
  }
  return true;
}

/**
 * CARGO_HOME / RUSTUP_HOME için mutlak ve yerel dizin doğrulaması:
 * - boş / kontrol karakteri / kabuk meta karakteri reddedilir,
 * - UNC (\\host\share, //host/share) ve Win32 device (\\?\, \\.\) yolları reddedilir,
 * - göreli yollar (ör. ".cargo", "./evil") güvenilmeyen cwd'ye çözülebileceğinden reddedilir,
 * - ".." kaçış segmenti reddedilir.
 */
export function isSafeAbsoluteDirPath(value: string): boolean {
  if (!isSafeCommandPath(value)) return false;
  if (/^(?:\\\\|\/\/|\/\\|\\\/)/.test(value)) return false;
  const isAbs = value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value);
  if (!isAbs) return false;
  if (value.split(/[\\/]/).includes("..")) return false;
  return true;
}

/**
 * cargo-home dizinini çözümler: (1) CAUSORYN_CARGO_HOME env override'ı
 * (config kuralı — mutlak yerel yol filtresinden geçmek zorunda), (2)
 * %USERPROFILE%\.cargo\bin / $HOME/.cargo/bin sabit aday yolu. Hiçbiri
 * yoksa null — çağıran PATH'siz default PATH ile devam eder ya da düşer.
 */
export function resolveCargoHomeDir(): string | null {
  const override = process.env["CAUSORYN_CARGO_HOME"];
  if (override !== undefined && override.trim().length > 0) {
    const trimmed = override.trim();
    return isSafeAbsoluteDirPath(trimmed) ? trimmed : null;
  }
  const home = process.env["USERPROFILE"] ?? process.env["HOME"];
  if (home !== undefined && home.length > 0 && isSafeAbsoluteDirPath(home)) {
    return join(home, ".cargo", "bin");
  }
  return null;
}

/**
 * Tool süreçleri için allowlist'li ortam kurar; cargo-home dizini
 * biliniyorsa PATH'in başına ÖNEKLENİR — böylece LİTERAL "cargo" komutu
 * PATH çözümlemesiyle o dizinden bulunur (komut değişkeni YOKTUR).
 * Cargo toolchain ortamında CARGO_HOME/RUSTUP_HOME/CARGO_TARGET_DIR mutlak
 * yerel yol doğrulamasından geçer (relative, drive-relative, UNC and ".."
 * values are dropped) ve CARGO_BUILD_RUSTC_WRAPPER /
 * CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER zorla boşaltılır. On win32 the
 * cwd-first executable search is disabled for cargo's own children.
 */
export function buildToolEnv(
  allowlist: readonly string[],
  prependDir: string | null,
  untrustedRoots: readonly string[] = [],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const value = process.env[key];
    if (value !== undefined && value.length > 0) {
      if (
        (key === "CARGO_HOME" || key === "RUSTUP_HOME" || key === "CARGO_TARGET_DIR") &&
        !isSafeAbsoluteDirPath(value)
      ) {
        continue;
      }
      env[key] = value;
    }
  }
  if (allowlist.includes("CARGO_HOME")) {
    env["CARGO_BUILD_RUSTC_WRAPPER"] = "";
    env["CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER"] = "";
    env["RUSTC_WRAPPER"] = "";
    env["RUSTC_WORKSPACE_WRAPPER"] = "";
  }
  if (prependDir !== null && isSafeCommandPath(prependDir)) {
    env["PATH"] = prependDir + delimiter + (env["PATH"] ?? "");
  }
  if (env["PATH"] !== undefined) {
    // Tools cargo starts (rustc, linker) must not come from the workspace.
    const sanitized = sanitizePathValue(env["PATH"], untrustedRoots);
    if (sanitized.length > 0) env["PATH"] = sanitized;
    else delete env["PATH"];
  }
  return withoutCwdExecutableSearch(env);
}

export interface CargoResolutionOptions {
  /** cargo-home bin directory searched before PATH; default resolveCargoHomeDir(). */
  readonly cargoHomeDir?: string | null;
  /** Analyzed workspace root(s): PATH entries inside them are never searched. */
  readonly untrustedRoots?: readonly string[];
}

/**
 * Resolves cargo to an absolute executable: cargo-home bin first, then PATH;
 * never the cwd, never a PATH entry inside an untrusted root.
 */
export function resolveCargoExecutable(options: CargoResolutionOptions = {}): string | null {
  const cargoHome =
    options.cargoHomeDir !== undefined ? options.cargoHomeDir : resolveCargoHomeDir();
  return resolveExecutable("cargo", {
    env: process.env,
    untrustedRoots: options.untrustedRoots ?? [],
    prependDirs: cargoHome !== null && isSafeCommandPath(cargoHome) ? [cargoHome] : [],
  });
}

/**
 * cargo toolchain'i kullanılabilir mi? cargo is resolved to an absolute path
 * and probed with `--version` from its own directory (a trusted cwd: rustup
 * would otherwise read a `rust-toolchain.toml` from the cwd's ancestors).
 * process.cwd() asla miraslanmaz.
 */
export function isCargoAvailable(
  _manifestPath?: string,
  options: CargoResolutionOptions = {},
): boolean {
  const cargo = resolveCargoExecutable(options);
  if (cargo === null) return false;
  const untrustedRoots = options.untrustedRoots ?? [];
  const cwd = trustedWorkingDirectory([dirname(cargo)], untrustedRoots);
  if (cwd === null) return false;
  const probe = spawnSync(cargo, ["--version"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    cwd,
    timeout: 15_000,
    env: buildToolEnv(CARGO_ENV_ALLOWLIST, null, untrustedRoots),
  });
  return probe.status === 0;
}
