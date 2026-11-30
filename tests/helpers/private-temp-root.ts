/**
 * Vitest global setup: on Windows, every test run gets a private temporary
 * root and TEMP / TMP point at it for the run (test workers and the servers
 * they start inherit it, so `os.tmpdir()` returns it).
 *
 * Why: on Windows the MCP server refuses a data directory whose ACL lets
 * another account write it (F41 / F48), and most tests create their data
 * directories under `os.tmpdir()`. `%LOCALAPPDATA%\Temp` is normally private
 * to the user, but a machine can add inheritable entries to it (for example a
 * sandbox or antivirus group with Modify), which would make every such test
 * fail on that machine while the check itself is right. The root is created
 * with a protected DACL that grants full control only to the current user,
 * SYSTEM and Administrators (SIDs, so the command does not depend on the
 * system language); everything created below it inherits that. Production
 * code has no switch for this: the tests run the real check.
 *
 * Off Windows nothing changes.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function system32(fileName: string): string {
  const systemRoot = process.env["SystemRoot"] ?? process.env["windir"] ?? "C:\\Windows";
  return path.win32.join(systemRoot, "System32", fileName);
}

function currentUserSid(): string {
  const result = spawnSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    shell: false,
    windowsHide: true,
    encoding: "latin1",
  });
  const sid = /"(S-1-\d+(?:-\d+)+)"\s*$/.exec(result.stdout ?? "")?.[1];
  if (result.status !== 0 || sid === undefined) {
    throw new Error("private temp root: could not read the current user's SID with whoami /user");
  }
  return sid;
}

export default function setup(): () => void {
  if (process.platform !== "win32") return () => {};
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-test-"));
  const grant = spawnSync(
    system32("icacls.exe"),
    [
      root,
      "/inheritance:r",
      "/grant:r",
      `*${currentUserSid()}:(OI)(CI)F`,
      "*S-1-5-18:(OI)(CI)F",
      "*S-1-5-32-544:(OI)(CI)F",
    ],
    { shell: false, windowsHide: true },
  );
  if (grant.status !== 0) {
    rmSync(root, { recursive: true, force: true });
    throw new Error(`private temp root: icacls could not restrict ${root} (exit code ${String(grant.status)})`);
  }
  const previous = { TEMP: process.env["TEMP"], TMP: process.env["TMP"] };
  process.env["TEMP"] = root;
  process.env["TMP"] = root;
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      // A process a test started may still hold a file; the run's result does not depend on it.
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
      console.warn(`private temp root: could not remove ${root} (${code}); remove it by hand`);
    }
  };
}
