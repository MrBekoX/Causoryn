/**
 * Sidecar toolchain probing and version-floor evaluation helpers for
 * `causoryn doctor`.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

import {
  collectUntrustedRoots,
  resolveExecutable,
  sanitizePathValue,
  trustedWorkingDirectory,
  withoutCwdExecutableSearch,
} from "@causoryn/workspace/exec";

import {
  pythonCommandCandidates,
  SIDECAR_TOOLCHAIN_IDS,
  type DoctorToolchainStatus,
  type SidecarToolchainId,
  type ToolchainProbeFn,
  type ToolchainProbeOutcome,
} from "./types.js";

const SIDECAR_PROBE_TIMEOUT_MS = 5_000;
const WINDOWS_COMMAND_NOT_FOUND_EXIT = 9009;

export const DOCTOR_PROBE_ENV_ALLOWLIST = [
  "PATH",
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "DOTNET_ROOT",
  "DOTNET_CLI_HOME",
  "GOPATH",
  "GOROOT",
  "GOCACHE",
  "GOMODCACHE",
  "CARGO_HOME",
  "RUSTUP_HOME",
] as const;

/**
 * Probe environment: allowlisted variables only, plus the same Go toolchain
 * pinning the Go adapter uses (`GOTOOLCHAIN=local`, `GOENV=off`, `GOWORK=off`),
 * `RUSTUP_AUTO_INSTALL=0` and, on win32, `NoDefaultCurrentDirectoryInExePath=1`.
 *
 * `RUSTUP_AUTO_INSTALL=0`: a rustup proxy (`cargo`) whose default toolchain is
 * not installed in `RUSTUP_HOME` would otherwise download and install it
 * (rustup's default is `1`). Homebrew's rustup sets a fallback default of
 * `stable`, so with an empty `RUSTUP_HOME` the probe started a download that
 * outlasted the 5 s timeout and wrote a toolchain under the home directory.
 * With the variable set, the proxy exits with "toolchain ... is not
 * installed" and the toolchain reports `absent`.
 */
export function buildDoctorProbeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of DOCTOR_PROBE_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (val !== undefined && val.length > 0) {
      env[key] = val;
    }
  }
  env["PYTHONIOENCODING"] = "utf-8";
  env["GOTOOLCHAIN"] = "local";
  env["GOENV"] = "off";
  env["GOWORK"] = "off";
  env["RUSTUP_AUTO_INSTALL"] = "0";
  return withoutCwdExecutableSearch(env);
}

const PROBE_NOT_FOUND: ToolchainProbeOutcome = {
  available: false,
  version: null,
  detail: "ENOENT",
  failure: "not-found",
};

/**
 * Resolves `<command>` to an absolute executable outside untrusted roots, runs
 * it from its own directory with a minimal environment, and classifies the result.
 */
export function defaultToolchainProbe(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): ToolchainProbeOutcome {
  const untrustedRoots = collectUntrustedRoots();
  const probeEnv = buildDoctorProbeEnv();
  for (const key of Object.keys(probeEnv)) {
    if (key.toUpperCase() !== "PATH") continue;
    const sanitized = sanitizePathValue(probeEnv[key] ?? "", untrustedRoots);
    if (sanitized.length > 0) probeEnv[key] = sanitized;
    else delete probeEnv[key];
  }
  const runOnce = (cmd: string): ToolchainProbeOutcome => {
    const executable = resolveExecutable(cmd, { env: probeEnv, untrustedRoots });
    if (executable === null) {
      return PROBE_NOT_FOUND;
    }
    const cwd = trustedWorkingDirectory([path.dirname(executable)], untrustedRoots);
    if (cwd === null) {
      return PROBE_NOT_FOUND;
    }
    const res = spawnSync(executable, [...args], {
      cwd,
      shell: false,
      timeout: timeoutMs,
      windowsHide: true,
      encoding: "utf8",
      env: probeEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error !== undefined) {
      const code = (res.error as NodeJS.ErrnoException).code ?? res.error.message;
      return {
        available: false,
        version: null,
        detail: String(code),
        failure: code === "ENOENT" ? "not-found" : "error",
      };
    }
    if (res.status !== 0) {
      const stderrLine = (res.stderr ?? "").trim().split(/\r?\n/)[0] ?? "";
      return {
        available: false,
        version: null,
        detail: stderrLine.length > 0 ? stderrLine : `exit ${String(res.status)}`,
        failure:
          process.platform === "win32" && res.status === WINDOWS_COMMAND_NOT_FOUND_EXIT
            ? "not-found"
            : "exited",
      };
    }
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
    const firstLine = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return {
      available: true,
      version: firstLine ?? cmd,
      detail: "ok",
      output,
    };
  };

  return runOnce(command);
}

interface ToolchainVersionCheck {
  readonly version: string | null;
  readonly problem: string | null;
}

interface SidecarToolchainSpec {
  readonly id: SidecarToolchainId;
  readonly commands: (platform: NodeJS.Platform) => readonly string[];
  readonly args: readonly string[];
  readonly label: string;
  readonly minimumVersion: string | null;
  readonly check: (output: string, cmd: string) => ToolchainVersionCheck;
}

interface NumericVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly text: string;
}

function toNumericVersion(match: RegExpExecArray): NumericVersion {
  const major = Number.parseInt(match[1] ?? "0", 10);
  const minor = Number.parseInt(match[2] ?? "0", 10);
  const patch = Number.parseInt(match[3] ?? "0", 10);
  const text = [match[1], match[2], match[3]].filter((part) => part !== undefined).join(".");
  return { major, minor, patch, text: `${text}${match[4] ?? ""}` };
}

function compareNumericVersion(a: NumericVersion, b: NumericVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function firstOutputLine(output: string): string {
  return (
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

function unreadableVersion(cmd: string, args: readonly string[], output: string): ToolchainVersionCheck {
  return {
    version: null,
    problem: `Could not read a version from the \`${[cmd, ...args].join(" ")}\` output ("${firstOutputLine(output)}")`,
  };
}

function checkVersionFloor(params: {
  readonly output: string;
  readonly pattern: RegExp;
  readonly label: string;
  readonly minimum: { readonly major: number; readonly minor: number };
  readonly cmd: string;
  readonly args: readonly string[];
}): ToolchainVersionCheck {
  const match = params.pattern.exec(params.output);
  if (match === null) {
    return unreadableVersion(params.cmd, params.args, params.output);
  }
  const version = toNumericVersion(match);
  const floor: NumericVersion = { ...params.minimum, patch: 0, text: "" };
  if (compareNumericVersion(version, floor) < 0) {
    return {
      version: version.text,
      problem: `${params.label} ${version.text} is below the supported minimum ${String(params.minimum.major)}.${String(params.minimum.minor)}`,
    };
  }
  return { version: version.text, problem: null };
}

const REQUIRED_DOTNET_RUNTIME_MAJOR = 10;
const NETCORE_RUNTIME_LINE = /^Microsoft\.NETCore\.App (\d+)\.(\d+)\.(\d+)(\S*)/gm;

function checkDotnetRuntimes(output: string): ToolchainVersionCheck {
  const runtimes = [...output.matchAll(NETCORE_RUNTIME_LINE)].map((m) => toNumericVersion(m));
  const supported = runtimes
    .filter((runtime) => runtime.major === REQUIRED_DOTNET_RUNTIME_MAJOR)
    .sort(compareNumericVersion);
  const best = supported[supported.length - 1];
  if (best !== undefined) {
    return { version: best.text, problem: null };
  }
  const installed = runtimes.map((runtime) => runtime.text).join(", ");
  return {
    version: null,
    problem: `No .NET ${String(REQUIRED_DOTNET_RUNTIME_MAJOR)} runtime (Microsoft.NETCore.App ${String(REQUIRED_DOTNET_RUNTIME_MAJOR)}.x) found; installed Microsoft.NETCore.App runtimes: ${installed.length > 0 ? installed : "none"}. The C# worker targets net${String(REQUIRED_DOTNET_RUNTIME_MAJOR)}.0, and the default roll-forward policy does not run it on another major version`,
  };
}

const SIDECAR_TOOLCHAIN_SPECS: readonly SidecarToolchainSpec[] = [
  {
    id: "dotnet",
    commands: () => ["dotnet"],
    args: ["--list-runtimes"],
    label: ".NET runtime",
    minimumVersion: `${String(REQUIRED_DOTNET_RUNTIME_MAJOR)}.0`,
    check: checkDotnetRuntimes,
  },
  {
    id: "python",
    commands: pythonCommandCandidates,
    args: ["--version"],
    label: "Python",
    minimumVersion: "3.10",
    check: (output, cmd) =>
      checkVersionFloor({
        output,
        pattern: /\bPython (\d+)\.(\d+)(?:\.(\d+))?/,
        label: "Python",
        minimum: { major: 3, minor: 10 },
        cmd,
        args: ["--version"],
      }),
  },
  {
    id: "go",
    commands: () => ["go"],
    args: ["version"],
    label: "Go",
    minimumVersion: "1.26",
    check: (output, cmd) =>
      checkVersionFloor({
        output,
        pattern: /\bgo(\d+)\.(\d+)(?:\.(\d+))?/,
        label: "Go",
        minimum: { major: 1, minor: 26 },
        cmd,
        args: ["version"],
      }),
  },
  {
    id: "cargo",
    commands: () => ["cargo"],
    args: ["--version"],
    label: "Cargo",
    minimumVersion: null,
    check: (output, cmd) => {
      const match = /\bcargo (\d+)\.(\d+)\.(\d+)/.exec(output);
      return match === null
        ? unreadableVersion(cmd, ["--version"], output)
        : { version: toNumericVersion(match).text, problem: null };
    },
  },
];

const L0_L1_FALLBACK_NOTE = "this language falls back to L0/L1 file-level analysis";

function evaluateSidecarToolchain(
  spec: SidecarToolchainSpec,
  res: ToolchainProbeOutcome,
  cmd: string,
  tried: readonly string[],
): DoctorToolchainStatus {
  const base = { id: spec.id, available: res.available, minimumVersion: spec.minimumVersion };
  const via = tried.length > 1 ? ` via \`${cmd}\`` : "";
  if (!res.available) {
    const probeCommand = `\`${[cmd, ...spec.args].join(" ")}\``;
    if (res.failure === "error") {
      return {
        ...base,
        version: null,
        status: "warn",
        mode: "l0-l1-fallback",
        detail: `${probeCommand} probe failed (${res.detail}) — ${L0_L1_FALLBACK_NOTE} until the toolchain works`,
      };
    }
    return {
      ...base,
      version: null,
      status: "absent",
      mode: "l0-l1-fallback",
      detail:
        res.failure === "exited"
          ? `Not usable: ${probeCommand} exited without a working toolchain (${res.detail}); treated as not installed — ${L0_L1_FALLBACK_NOTE}`
          : `Not found (${res.detail}${tried.length > 1 ? `; tried ${tried.join(", ")}` : ""}) — ${L0_L1_FALLBACK_NOTE}`,
    };
  }
  const check = spec.check(res.output ?? res.version ?? "", cmd);
  if (check.problem !== null) {
    return {
      ...base,
      version: check.version,
      status: "warn",
      mode: "l0-l1-fallback",
      detail: `${check.problem}${via} — unsupported: the sidecar may fail, and this language then falls back to L0/L1 file-level analysis`,
    };
  }
  return {
    ...base,
    version: check.version,
    status: "ok",
    mode: "sidecar-ready",
    detail: `${spec.label} ${check.version ?? ""}${via}${spec.minimumVersion !== null ? `, minimum ${spec.minimumVersion}` : ""}`,
  };
}

function isNotFoundOutcome(res: ToolchainProbeOutcome): boolean {
  return !res.available && (res.failure ?? "not-found") === "not-found";
}

export function probeSidecarToolchains(
  probe: ToolchainProbeFn,
  platform: NodeJS.Platform,
): Record<SidecarToolchainId, DoctorToolchainStatus> {
  const out = {} as Record<SidecarToolchainId, DoctorToolchainStatus>;
  for (const spec of SIDECAR_TOOLCHAIN_SPECS) {
    const candidates = spec.commands(platform);
    let cmd = candidates[0] ?? spec.id;
    let res = probe(cmd, spec.args, SIDECAR_PROBE_TIMEOUT_MS);
    for (let i = 1; i < candidates.length && isNotFoundOutcome(res); i += 1) {
      cmd = candidates[i] ?? cmd;
      res = probe(cmd, spec.args, SIDECAR_PROBE_TIMEOUT_MS);
    }
    out[spec.id] = evaluateSidecarToolchain(spec, res, cmd, candidates);
  }
  return out;
}

export function hasToolchainProbeWarn(
  toolchains: Readonly<Record<SidecarToolchainId, DoctorToolchainStatus>>,
): boolean {
  return SIDECAR_TOOLCHAIN_IDS.some((tcId) => toolchains[tcId].status === "warn");
}
