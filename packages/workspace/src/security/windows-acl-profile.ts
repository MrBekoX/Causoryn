/**
 * Minimal Windows PowerShell environment builder, default spawn runner, path
 * chunking, and user-profile containment / ancestor helpers for tier-3 checks.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_PATHS_JSON_LENGTH,
  WINDOWS_POWERSHELL_RELATIVE_PATH,
  type FallbackContext,
  type WindowsAclRunResult,
  type WindowsAclRunner,
  type WindowsProfileFileSystem,
} from "./windows-acl-types.js";

/** Upper bound of the output of whoami.exe and icacls.exe (stdout is not used past the status). */
const MAX_TOOL_OUTPUT_BYTES = 1024 * 1024;

export const defaultRunner: WindowsAclRunner = (executable, args, options) => {
  const result = spawnSync(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: options.timeoutMs,
    maxBuffer: options.maxOutputBytes,
    encoding: "latin1",
  });
  return { status: result.status, stdout: result.stdout ?? "", error: result.error, signal: result.signal };
};

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function isPlainWindowsDirectory(value: string): boolean {
  return /^[A-Za-z]:\\[^;"<>|?*\0]*$/.test(value) && !value.split(/[\\/]/).includes("..");
}

/**
 * Minimal environment for PowerShell and fallback tool runs: SystemRoot,
 * windir, PSModulePath (`$PSHOME\Modules`), TEMP, and TMP only.
 */
export function buildWindowsAclEnvironment(
  powershellPath: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  const suffix = `\\System32\\${WINDOWS_POWERSHELL_RELATIVE_PATH}`;
  const fromPath = powershellPath.toLowerCase().endsWith(suffix.toLowerCase())
    ? powershellPath.slice(0, -suffix.length)
    : undefined;
  const systemRoot = fromPath ?? envValue(sourceEnv, "SystemRoot") ?? envValue(sourceEnv, "windir");
  if (systemRoot !== undefined && isPlainWindowsDirectory(systemRoot)) {
    const root = systemRoot.replace(/[\\/]+$/, "");
    env["SystemRoot"] = root;
    env["windir"] = root;
    env["PSModulePath"] = path.win32.join(
      root,
      "System32",
      path.win32.dirname(WINDOWS_POWERSHELL_RELATIVE_PATH),
      "Modules",
    );
  }
  for (const name of ["TEMP", "TMP"]) {
    const value = envValue(sourceEnv, name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Splits the path list so each JSON chunk fits one environment variable. */
export function chunkPaths(paths: readonly string[]): string[][] | undefined {
  const chunks: string[][] = [];
  let current: string[] = [];
  let length = 2;
  for (const entry of paths) {
    const entryLength = JSON.stringify(entry).length + 1;
    if (entryLength + 2 > MAX_PATHS_JSON_LENGTH) return undefined;
    if (current.length > 0 && length + entryLength > MAX_PATHS_JSON_LENGTH) {
      chunks.push(current);
      current = [];
      length = 2;
    }
    current.push(entry);
    length += entryLength;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** `%SystemRoot%\System32` when `powershellPath` is Windows PowerShell's place in it. */
export function system32Of(powershellPath: string): string | undefined {
  const suffix = `\\${WINDOWS_POWERSHELL_RELATIVE_PATH}`;
  return powershellPath.toLowerCase().endsWith(suffix.toLowerCase())
    ? powershellPath.slice(0, -suffix.length)
    : undefined;
}

export function runTool(
  context: FallbackContext,
  executable: string,
  args: readonly string[],
  timeoutMs: number,
): WindowsAclRunResult {
  return context.run(executable, args, {
    cwd: path.win32.dirname(executable),
    env: context.env,
    timeoutMs,
    maxOutputBytes: MAX_TOOL_OUTPUT_BYTES,
  });
}

const NODE_PROFILE_FILE_SYSTEM: WindowsProfileFileSystem = {
  lstat: (target) => {
    try {
      return lstatSync(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
  },
  realpath: (target) => realpathSync.native(target),
};

const DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;

function trimTrailingBackslashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x5c) end -= 1;
  return value.slice(0, end);
}

/** A drive-absolute path, resolved, without a `\\?\` prefix or trailing separator, lower case. */
export function comparableDrivePath(target: string): string {
  const resolved = path.win32.resolve(target.replace(/^\\\\\?\\(?=[A-Za-z]:)/, ""));
  return (/^[A-Za-z]:\\$/.test(resolved) ? resolved : trimTrailingBackslashes(resolved)).toLowerCase();
}

function isSameOrInsideDrivePath(child: string, parent: string): boolean {
  const c = comparableDrivePath(child);
  const p = comparableDrivePath(parent);
  return c === p || c.startsWith(p.endsWith("\\") ? p : `${p}\\`);
}

const OUTSIDE_PROFILE_REASON =
  "it does not resolve inside your user profile: without Windows PowerShell the owner of a path cannot be read, so only paths inside the profile (whose default ACL keeps other accounts out) are trusted";

function locateInProfile(
  target: string,
  profileDir: string | undefined,
  fileSystem: WindowsProfileFileSystem,
): { readonly real: string; readonly realProfile: string } | { readonly problem: string } {
  if (profileDir === undefined || !DRIVE_ABSOLUTE_PATTERN.test(profileDir)) {
    return {
      problem:
        "your user profile directory is unknown or not on a local drive, so without Windows PowerShell no data path can be shown to be private",
    };
  }
  const plainTarget = target.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
  if (!DRIVE_ABSOLUTE_PATTERN.test(plainTarget)) {
    return { problem: "it is not on a local drive, so without Windows PowerShell it cannot be shown to be private" };
  }
  const anchor = path.win32.resolve(profileDir);
  const resolved = path.win32.resolve(plainTarget);
  try {
    const root = path.win32.parse(resolved).root;
    let current = root;
    let nearest = root;
    const rest: string[] = [];
    for (const segment of resolved.slice(root.length).split("\\").filter((part) => part.length > 0)) {
      current = path.win32.join(current, segment);
      if (rest.length > 0) {
        rest.push(segment);
        continue;
      }
      const entry = fileSystem.lstat(current);
      if (entry === undefined) {
        rest.push(segment);
        continue;
      }
      if (entry.isSymbolicLink() && !isSameOrInsideDrivePath(anchor, current)) {
        return {
          problem: `it is reached through a link or junction (${current}); without Windows PowerShell only a path of real directories inside your user profile is trusted`,
        };
      }
      nearest = current;
    }
    let realProfile: string;
    try {
      realProfile = fileSystem.realpath(anchor).replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
    } catch {
      return {
        problem:
          "your user profile directory could not be resolved, so without Windows PowerShell no data path can be shown to be private",
      };
    }
    const real = path.win32.join(fileSystem.realpath(nearest).replace(/^\\\\\?\\(?=[A-Za-z]:)/, ""), ...rest);
    return isSameOrInsideDrivePath(real, realProfile) ? { real, realProfile } : { problem: OUTSIDE_PROFILE_REASON };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    return { problem: `it could not be checked against your user profile (${code})` };
  }
}

/** Profile location rule for the check without PowerShell (tier 3). */
export function windowsProfileLocationProblem(
  target: string,
  profileDir: string | undefined,
  fileSystem: WindowsProfileFileSystem = NODE_PROFILE_FILE_SYSTEM,
): string | undefined {
  const located = locateInProfile(target, profileDir, fileSystem);
  return "problem" in located ? located.problem : undefined;
}

/** Existing folders from the profile directory down to the parent of `target`, top down. */
export function windowsProfileAncestors(
  target: string,
  profileDir: string | undefined,
  fileSystem: WindowsProfileFileSystem = NODE_PROFILE_FILE_SYSTEM,
): readonly string[] | undefined {
  const located = locateInProfile(target, profileDir, fileSystem);
  if ("problem" in located) return undefined;
  const { real, realProfile } = located;
  const top = path.win32.resolve(realProfile);
  const below = path.win32.resolve(real).slice(top.length).split("\\").filter((part) => part.length > 0);
  if (below.length === 0) return [];
  const ancestors = [top];
  let current = top;
  try {
    for (const segment of below.slice(0, -1)) {
      current = path.win32.join(current, segment);
      if (fileSystem.lstat(current) === undefined) break;
      ancestors.push(current);
    }
  } catch {
    return undefined;
  }
  return ancestors;
}

/** Account profile directory from the process token (`os.userInfo().homedir`). */
export function defaultWindowsProfileDir(): string | undefined {
  try {
    const dir = os.userInfo().homedir;
    return typeof dir === "string" && dir.length > 0 ? dir : undefined;
  } catch {
    return undefined;
  }
}
