/**
 * Advisory read-only Windows diagnostics for `causoryn doctor`: Command
 * Processor AutoRun & non-fully-qualified PATH entries, plus read-only data
 * directory ACL inspection (predict mode).
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";

import { readPathVariable, resolveWindowsSystemExecutable } from "@causoryn/workspace/exec";
import {
  inspectWindowsAclsTiered,
  windowsAclMethodNotice,
  WINDOWS_POWERSHELL_RELATIVE_PATH,
  type WindowsAclInspection,
  type WindowsAclTarget,
} from "@causoryn/workspace/security";

import { buildDoctorProbeEnv } from "./doctor-toolchains.js";
import { readDirEntries } from "./doctor-workspace-checks.js";
import type {
  CommandProcessorAutoRunReader,
  CommandProcessorHive,
  DoctorAutoRunValue,
  DoctorDataDirAclCheck,
  DoctorDataDirAclFinding,
  DoctorWindowsLaunchCheck,
  HostClientId,
  WindowsAclReader,
} from "./types.js";

const COMMAND_PROCESSOR_KEY = "Software\\Microsoft\\Command Processor";
const REG_QUERY_TIMEOUT_MS = 5_000;

/** Reads `<hive>\Software\Microsoft\Command Processor` AutoRun via `reg.exe query`. */
export function readCommandProcessorAutoRun(
  hive: CommandProcessorHive,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (process.platform !== "win32") return null;
  const regExe = resolveWindowsSystemExecutable("reg.exe", env);
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(regExe, ["query", `${hive}\\${COMMAND_PROCESSOR_KEY}`, "/v", "AutoRun"], {
      cwd: path.win32.dirname(regExe),
      env: buildDoctorProbeEnv(env),
      encoding: "utf8",
      shell: false,
      timeout: REG_QUERY_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch {
    return null;
  }
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  return parseRegQueryAutoRun(result.stdout);
}

/** Parses the AutoRun value from `reg.exe query ... /v AutoRun` output. */
export function parseRegQueryAutoRun(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+AutoRun\s+REG_(?:EXPAND_)?SZ\s?(.*)$/i.exec(line);
    if (match !== null) {
      const value = (match[1] ?? "").trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function isFullyQualifiedWindowsPathEntry(entry: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(entry) || /^[\\/]{2}[^\\/]/.test(entry);
}

/** Returns Windows PATH entries that are not fully qualified (deduplicated, in order). */
export function findNonFullyQualifiedPathEntries(pathValue: string): string[] {
  if (pathValue.length === 0) return [];
  const found: string[] = [];
  for (const raw of pathValue.split(";")) {
    let entry = raw.trim();
    if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1);
    if (!isFullyQualifiedWindowsPathEntry(entry) && !found.includes(raw)) found.push(raw);
  }
  return found;
}

/** Hosts whose plugins start the plugin-root `.cmd` launchers on Windows. */
const CMD_LAUNCHER_CLIENTS: readonly HostClientId[] = ["antigravity", "codex"];

/** Advisory Windows checks for the plugin-root `.cmd` launchers. */
export function inspectWindowsLaunch(params: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly clients: readonly HostClientId[];
  readonly readAutoRun: CommandProcessorAutoRunReader;
}): DoctorWindowsLaunchCheck {
  if (params.platform !== "win32") {
    return {
      status: "skipped",
      autoRun: [],
      relativePathEntries: [],
      detail: "Not Windows: the plugin-root .cmd launchers are not used.",
    };
  }
  if (!params.clients.some((client) => CMD_LAUNCHER_CLIENTS.includes(client))) {
    return {
      status: "skipped",
      autoRun: [],
      relativePathEntries: [],
      detail: "Only the Antigravity and Codex plugins start the plugin-root .cmd launchers.",
    };
  }

  const autoRun: DoctorAutoRunValue[] = [];
  if (params.clients.includes("antigravity")) {
    for (const hive of ["HKLM", "HKCU"] as const) {
      const value = params.readAutoRun(hive);
      if (value !== null && value.trim().length > 0) autoRun.push({ hive, value });
    }
  }
  const relativePathEntries = findNonFullyQualifiedPathEntries(readPathVariable(params.env, "win32"));

  const parts: string[] = [];
  if (autoRun.length > 0) {
    parts.push(
      "cmd.exe runs the Command Processor AutoRun before every batch file Windows starts through CreateProcess, which is how Antigravity starts the plugin launchers (scripts/causoryn-plugin.cmd, scripts/causoryn-antigravity.cmd): anything it writes to stdout reaches Antigravity before the first JSON-RPC line and breaks the MCP connection (for example `chcp 65001` without `>nul`). Make it write nothing to stdout, or remove it. Codex starts the launchers with /d, which skips AutoRun.",
    );
  }
  if (relativePathEntries.length > 0) {
    parts.push(
      "PATH holds entries that are not fully qualified (empty, relative, root-relative or drive-relative such as C:bin): a program that looks a command up through PATH resolves them against its current directory, a drive-relative one against the current directory of that drive, so the directory it was started in (for example an analyzed repository) can supply the command. The plugin launchers enter the plugin root and reset the other drives' current directories before they look node or npx up; replace these entries with absolute paths for everything else.",
    );
  }
  if (parts.length === 0) {
    return {
      status: "ok",
      autoRun,
      relativePathEntries,
      detail: params.clients.includes("antigravity")
        ? "No Command Processor AutoRun is set and every PATH entry is fully qualified."
        : "Every PATH entry is fully qualified.",
    };
  }
  parts.push(
    "This advisory check does not change the overall status: the entry `causoryn setup` registers starts node directly, without a .cmd launcher.",
  );
  return { status: "warn", autoRun, relativePathEntries, detail: parts.join(" ") };
}

const WORKSPACE_INDEX_FILE_PATTERN =
  /^graph(?:\.schema-\d+|-[a-z0-9][a-z0-9._-]{0,63})?\.sqlite(?:-wal|-shm|-journal)?$/;

const DATA_DIR_ACL_MAX_PATHS = 512;

/**
 * Read-only Windows ACL check (`narrowing: "predict"`, `icaclsScratch: false`)
 * mirroring the MCP server's tiered ACL verification.
 */
export function readWindowsDataPathAcls(
  paths: readonly string[],
  targets: readonly WindowsAclTarget[] = paths.map((target) => ({ path: target })),
): WindowsAclInspection {
  if (process.platform !== "win32") return { ok: false, failure: "this process is not running on Windows" };
  return inspectWindowsAclsTiered(targets, {
    powershellPath: resolveWindowsSystemExecutable(WINDOWS_POWERSHELL_RELATIVE_PATH),
    icaclsPath: resolveWindowsSystemExecutable("icacls.exe"),
    whoamiPath: resolveWindowsSystemExecutable("whoami.exe"),
    narrowing: "predict",
    icaclsScratch: false,
  });
}

type DoctorAclTarget = Required<Pick<WindowsAclTarget, "path" | "rule" | "narrow">>;

function collectDataRootAclTargets(
  root: string,
  toRead: DoctorAclTarget[],
  refused: DoctorDataDirAclFinding[],
): void {
  const classify = (
    target: string,
    expectDirectory: boolean,
    rule: "root" | "owned-dir" | "index-file",
  ): "read" | "skip" => {
    let st;
    try {
      st = lstatSync(target);
    } catch {
      return "skip";
    }
    if (st.isSymbolicLink()) {
      refused.push({ path: target, reason: "it is a symbolic link or junction (the server refuses links in the data directory)" });
      return "skip";
    }
    if (expectDirectory !== st.isDirectory()) return "skip";
    if (!expectDirectory && st.nlink > 1) {
      refused.push({
        path: target,
        reason: `it has ${String(st.nlink)} hard links (another path could read or replace the index; the server refuses it)`,
      });
      return "skip";
    }
    toRead.push(
      rule === "root"
        ? { path: target, rule: "no-write", narrow: false }
        : { path: target, rule: "owner-only", narrow: rule === "owned-dir" },
    );
    return "read";
  };
  if (classify(root, true, "root") !== "read") return;
  const workspacesDir = path.join(root, "workspaces");
  if (classify(workspacesDir, true, "owned-dir") !== "read") return;
  const entries = (readDirEntries(workspacesDir) ?? []).map((entry) => entry.name).sort();
  for (const name of entries) {
    const workspaceDir = path.join(workspacesDir, name);
    if (classify(workspaceDir, true, "owned-dir") !== "read") continue;
    classify(path.join(workspaceDir, "exports"), true, "owned-dir");
    const files = (readDirEntries(workspaceDir) ?? [])
      .map((entry) => entry.name)
      .filter((fileName) => WORKSPACE_INDEX_FILE_PATTERN.test(fileName))
      .sort();
    for (const fileName of files) classify(path.join(workspaceDir, fileName), false, "index-file");
  }
}

function isLink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Advisory read-only Windows check of the data directory ACLs. */
export function inspectDataDirAcl(params: {
  readonly platform: NodeJS.Platform;
  readonly dataRoots: readonly string[];
  readonly readAcls: WindowsAclReader;
}): DoctorDataDirAclCheck {
  const skipped = (detail: string): DoctorDataDirAclCheck => ({
    status: "skipped",
    dataDirs: [],
    checkedPaths: 0,
    refused: [],
    wouldNarrow: [],
    detail,
  });
  if (params.platform !== "win32") {
    return skipped("Not Windows: the MCP server checks the data directory's owner and mode when it starts.");
  }
  const dataDirs = params.dataRoots.filter((root) => existsSync(root) || isLink(root));
  if (dataDirs.length === 0) {
    return skipped("No data directory exists yet; the MCP server creates it and checks its Windows ACL on its first start.");
  }
  const refused: DoctorDataDirAclFinding[] = [];
  const collected: DoctorAclTarget[] = [];
  for (const root of dataDirs) collectDataRootAclTargets(root, collected, refused);
  const toRead = collected.slice(0, DATA_DIR_ACL_MAX_PATHS);
  const notChecked = collected.length - toRead.length;
  const notCheckedText =
    notChecked > 0
      ? ` ${String(notChecked)} more paths were not checked (doctor reads at most ${String(DATA_DIR_ACL_MAX_PATHS)}).`
      : "";
  const advisory = " This advisory check does not change the overall status.";

  const inspection =
    toRead.length === 0
      ? { ok: true as const, results: [] }
      : params.readAcls(
          toRead.map((target) => target.path),
          toRead,
        );
  const method = inspection.method;
  const methodNotice = method === undefined ? undefined : windowsAclMethodNotice(method);
  const methodText = methodNotice === undefined ? "" : ` ${methodNotice}.`;
  const methodField = method === undefined ? {} : { method };
  if (!inspection.ok) {
    return {
      status: "warn",
      dataDirs,
      checkedPaths: 0,
      refused,
      wouldNarrow: [],
      ...methodField,
      detail: `The Windows ACL check could not run (${inspection.failure}); the MCP server refuses to start when it cannot check the data directory.${methodText}${advisory}`,
    };
  }
  const wouldNarrow: string[] = [];
  inspection.results.forEach((result, index) => {
    const target = toRead[index]?.path as string;
    if (result.state === "refused") refused.push({ path: target, reason: result.reason });
    else if (result.state === "needs-narrowing") wouldNarrow.push(target);
  });
  const narrowText =
    wouldNarrow.length > 0
      ? ` Other local accounts can read ${String(wouldNarrow.length)} of Causoryn's own directories: the MCP server makes them private (only your account, SYSTEM and Administrators) when it next starts, \`workspaces\` on any start and a workspace directory with its \`exports\` when it starts in that workspace. doctor changes nothing.`
      : "";
  if (refused.length > 0) {
    return {
      status: "warn",
      dataDirs,
      checkedPaths: toRead.length,
      refused,
      wouldNarrow,
      ...methodField,
      detail:
        "The MCP server refuses to start with these data paths: another account owns them or may write them, or may read Causoryn's own index files, so another local user could read or replace the index. Allow only your account, SYSTEM and Administrators to write them (and, for the index files, to read them), or move the data directory inside your user profile." +
        narrowText +
        notCheckedText +
        methodText +
        advisory,
    };
  }
  if (wouldNarrow.length > 0) {
    return {
      status: "warn",
      dataDirs,
      checkedPaths: toRead.length,
      refused,
      wouldNarrow,
      ...methodField,
      detail: `${narrowText.trim()}${notCheckedText}${methodText}${advisory}`,
    };
  }
  const privateText =
    method === "icacls"
      ? "The data directory passes the check without PowerShell: it lies inside your user profile, only your account, SYSTEM and Administrators may write it or the folders above it, and only they may read Causoryn's own directories and index files"
      : "The data directory is private: its owner is the current user, SYSTEM or Administrators, only they may write it, and only they may read Causoryn's own directories and index files";
  return {
    status: "ok",
    dataDirs,
    checkedPaths: toRead.length,
    refused,
    wouldNarrow,
    ...methodField,
    detail: `${privateText} (${String(toRead.length)} paths checked).${notCheckedText}${methodText}`,
  };
}
