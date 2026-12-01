/**
 * Test helper (Windows only): reads the owner and DACL of a path with Windows
 * PowerShell, independently of the code under test (the path travels in an
 * environment variable), so tests can assert what the server changed.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$p = $env:CAUSORYN_TEST_SDDL_PATH",
  "if ([System.IO.Directory]::Exists($p)) { $acl = [System.IO.Directory]::GetAccessControl($p) } else { $acl = [System.IO.File]::GetAccessControl($p) }",
  "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  // How Windows writes the user in SDDL: an alias such as LA for the built-in Administrator (a GitHub runner), else the SID.
  "$token = [System.Security.AccessControl.RawSecurityDescriptor]::new('O:' + $user).GetSddlForm([System.Security.AccessControl.AccessControlSections]::Owner).Substring(2)",
  "[Console]::Out.Write($user + '|' + $token + '|' + $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]'Owner, Access'))",
].join("\n");

export interface WindowsSddl {
  /** The current user's SID. */
  readonly user: string;
  /** The current user as SDDL writes it: an alias such as `LA` (built-in Administrator) or the SID. */
  readonly userToken: string;
  /** The owner SID or alias as Windows writes it. */
  readonly owner: string;
  /** Whether the DACL is protected (inherits nothing from the parent). */
  readonly protectedDacl: boolean;
  /** The ACE strings, without parentheses. */
  readonly aces: readonly string[];
  readonly sddl: string;
}

export function readWindowsSddl(target: string): WindowsSddl {
  const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT], {
    shell: false,
    windowsHide: true,
    encoding: "latin1",
    env: { ...process.env, CAUSORYN_TEST_SDDL_PATH: target },
  });
  const [user, userToken, sddl] = (result.stdout ?? "").replace(/^\uFEFF|^ï»¿/, "").trim().split("|");
  if (result.status !== 0 || user === undefined || userToken === undefined || sddl === undefined) {
    throw new Error(`could not read the SDDL of ${target}: ${result.stderr ?? ""}`);
  }
  const owner = /^O:([^:]+?)(?=D:)/.exec(sddl)?.[1] ?? "";
  const daclFlags = /D:([A-Z]*)/.exec(sddl)?.[1] ?? "";
  const aces = [...sddl.matchAll(/\(([^()]*)\)/g)].map((match) => match[1] as string);
  return { user, userToken, owner, protectedDacl: daclFlags.startsWith("P"), aces, sddl };
}

/**
 * Gives `dir` a protected DACL with full control for the current user,
 * SYSTEM and Administrators only (by SID), so a test can start from a
 * private directory whatever the machine's temporary directory grants.
 */
export function makeOwnerOnlyDirectory(dir: string): void {
  const { user } = readWindowsSddl(dir);
  const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
  const result = spawnSync(
    path.win32.join(systemRoot, "System32", "icacls.exe"),
    [dir, "/inheritance:r", "/grant:r", `*${user}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"],
    { shell: false, windowsHide: true },
  );
  if (result.status !== 0) throw new Error(`icacls could not make ${dir} private (exit code ${String(result.status)})`);
}

/**
 * Whether the DACL is what the server sets on a directory it owns: protected,
 * and exactly three entries giving full control, inherited by everything
 * inside, to SYSTEM, Administrators and the current user.
 */
export function isOwnerOnlyDirectoryDacl(sddl: WindowsSddl): boolean {
  if (!sddl.protectedDacl || sddl.aces.length !== 3) return false;
  const expected = new Set([`A;OICI;FA;;;SY`, `A;OICI;FA;;;BA`, `A;OICI;FA;;;${sddl.userToken}`]);
  return sddl.aces.every((ace) => expected.has(ace));
}
