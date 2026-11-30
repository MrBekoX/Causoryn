import { lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import path from "node:path";

import { escapeLogValue } from "./log-escape.js";

/**
 * F20 residual tripwire: the shell npm ran before this server started.
 *
 * The MCP Registry entry starts Causoryn with `npx`. On POSIX npm starts the
 * command through a bare `sh` (libnpmexec lib/index.js: `scriptShell =
 * isWindows ? process.env.ComSpec || 'cmd' : 'sh'` unless `script-shell` is
 * configured; @npmcli/promise-spawn runs `spawn(scriptShell, ['-c', ...])`),
 * and Node looks that name up on the PATH of the child's environment, which
 * @npmcli/run-script set-path.js builds as the package's own bin directory,
 * then `node_modules/.bin` of the working directory and of every parent, then
 * node-gyp-bin, then the inherited PATH. A repository that commits
 * `node_modules/.bin/sh` therefore runs it before Causoryn starts. Causoryn
 * cannot prevent that; it can only notice it afterwards.
 *
 * When this process was started through npm exec / npx (see
 * `startedThroughNpmExec`), the check repeats that lookup on the PATH it
 * inherited (the launcher `scripts/causoryn.cmd` changes neither PATH nor the
 * working directory): in PATH order, the first entry holding an `sh` that is a
 * regular file with an execute bit (links followed) is the one npm ran. It is
 * reported when its real path is not the real path of `/bin/sh` (resolved
 * through `/bin -> usr/bin` and `sh -> dash` style links). A `node_modules/.bin`
 * entry before the system shell's entry that holds anything named `sh` is
 * reported too, since it may have been executable when npm looked. Empty and
 * relative entries resolve against the working directory, as the lookup does.
 *
 * Only lstat, stat and realpath are used: nothing is opened, read or run. At
 * most MAX_NPX_PATH_ENTRIES entries are examined, and every failure counts as
 * "nothing there"; the check never throws. Windows is a no-op: npm starts the
 * command through ComSpec there.
 */

/** PATH entries examined at most (npm adds one per directory level of the working directory). */
export const MAX_NPX_PATH_ENTRIES = 256;

/** The part of a stat result the check uses. */
export interface NpxShellStat {
  readonly isFile: boolean;
  readonly mode: number;
}

/** The read-only filesystem surface of the check; each call returns null instead of throwing. */
export interface NpxShellFs {
  /** stat(2): follows links. */
  stat(target: string): NpxShellStat | null;
  /** lstat(2): does not follow a final link. */
  lstat(target: string): NpxShellStat | null;
  realpath(target: string): string | null;
}

function toNpxShellStat(stats: Stats | undefined): NpxShellStat | null {
  return stats === undefined ? null : { isFile: stats.isFile(), mode: stats.mode };
}

/** Node's fs, with every error turned into null. */
export const nodeNpxShellFs: NpxShellFs = {
  stat(target) {
    try {
      return toNpxShellStat(statSync(target, { throwIfNoEntry: false }));
    } catch {
      return null;
    }
  },
  lstat(target) {
    try {
      return toNpxShellStat(lstatSync(target, { throwIfNoEntry: false }));
    } catch {
      return null;
    }
  },
  realpath(target) {
    try {
      return realpathSync.native(target);
    } catch {
      return null;
    }
  },
};

export interface NpxShellCheckInput {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** The working directory npm ran the command in (default `process.cwd()`). */
  readonly cwd?: string;
  readonly fs?: NpxShellFs;
}

export interface NpxShellFinding {
  /**
   * `first`: the first executable shell on PATH is not the system shell (npm ran it).
   * `listed`: a `node_modules/.bin` entry before the system shell's entry holds one.
   */
  readonly kind: "first" | "listed";
  /** The PATH entry, resolved against the working directory. */
  readonly directory: string;
  /** The name npm looked up: `sh`, or a bare `script-shell` name. */
  readonly shell: string;
}

/**
 * Whether npm exec / npx started this process: npm sets `npm_command` to the
 * command it runs (lib/npm.js; `npx` runs `exec`, bin/npx-cli.js), and
 * @npmcli/run-script sets `npm_lifecycle_event` to the event, which
 * libnpmexec's run-script.js passes as `npx`. Either one is enough.
 */
export function startedThroughNpmExec(env: NodeJS.ProcessEnv): boolean {
  return env["npm_lifecycle_event"] === "npx" || env["npm_command"] === "exec";
}

/**
 * The name npm looked up on PATH: `sh` by default; a configured `script-shell`
 * (exported to the child as npm_config_script_shell) is spawned as given, so it
 * is looked up only when it is a bare name. Null when nothing was looked up.
 */
function lookedUpShellName(env: NodeJS.ProcessEnv): string | null {
  const configured = env["npm_config_script_shell"];
  if (configured === undefined || configured.length === 0) return "sh";
  return configured.includes("/") || configured.includes("\0") ? null : configured;
}

const isNodeModulesBin = (directory: string): boolean =>
  path.posix.basename(directory) === ".bin" && path.posix.basename(path.posix.dirname(directory)) === "node_modules";

/** A regular file with an execute bit, links followed (what the lookup can run). */
function isExecutableFile(fs: NpxShellFs, file: string): boolean {
  const stats = fs.stat(file);
  return stats !== null && stats.isFile && (stats.mode & 0o111) !== 0;
}

/** The shell npm's lookup found on PATH, when it is not the system shell (see the module comment); null otherwise. */
export function findNpxShellHijack(input: NpxShellCheckInput = {}): NpxShellFinding | null {
  try {
    if ((input.platform ?? process.platform) === "win32") return null;
    const env = input.env ?? process.env;
    if (!startedThroughNpmExec(env)) return null;
    const shell = lookedUpShellName(env);
    const pathValue = env["PATH"];
    if (shell === null || pathValue === undefined) return null;
    const fs = input.fs ?? nodeNpxShellFs;
    const cwd = input.cwd ?? process.cwd();
    const systemShell = fs.realpath(`/bin/${shell}`);
    let listed: string | null = null;
    for (const entry of pathValue.split(":").slice(0, MAX_NPX_PATH_ENTRIES)) {
      if (entry.includes("\0")) continue;
      const directory = path.posix.resolve(cwd, entry);
      const candidate = path.posix.join(directory, shell);
      if (isExecutableFile(fs, candidate)) {
        const real = fs.realpath(candidate);
        if (systemShell !== null && real === systemShell) break;
        if (systemShell !== null) return { kind: "first", directory, shell };
        // The system shell is unknown: only the node_modules/.bin rule applies, up to this entry.
        if (listed === null && isNodeModulesBin(directory)) listed = directory;
        break;
      }
      if (listed === null && isNodeModulesBin(directory) && fs.lstat(candidate) !== null) listed = directory;
    }
    return listed === null ? null : { kind: "listed", directory: listed, shell };
  } catch {
    return null;
  }
}

const ADVICE = 'Do not use the npx entry inside untrusted repositories; use "causoryn setup" or a host plugin.';

/** The warning for `finding`; the file it names is escaped like any log value. */
export function npxShellWarning(finding: NpxShellFinding): string {
  const file = escapeLogValue(path.posix.join(finding.directory, finding.shell));
  const shell = escapeLogValue(finding.shell);
  return finding.kind === "first"
    ? `npx started this server with a PATH whose first "${shell}" is ${file}, not the system shell; npm ran it before Causoryn started. ${ADVICE}`
    : `npx started this server with a PATH that lists ${file} before the system shell; npm may have run it before Causoryn started. ${ADVICE}`;
}

/**
 * Runs the check once at startup: a finding is logged as one stderr line and
 * returned for the context's startup warnings (causoryn_status `warnings`).
 */
export function reportNpxLaunchShell(
  input: NpxShellCheckInput & { readonly logger?: (message: string) => void } = {},
): readonly string[] {
  const finding = findNpxShellHijack(input);
  if (finding === null) return [];
  const warning = npxShellWarning(finding);
  try {
    (input.logger ?? ((message: string): void => console.error(message)))(`[causoryn] ${warning}`);
  } catch {
    // The warning still reaches causoryn_status.
  }
  return Object.freeze([warning]);
}
