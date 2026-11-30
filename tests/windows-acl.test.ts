/**
 * Windows data-path ACL policy (F41 / F48 on Windows).
 *
 * The SDDL parser, the write-access policy and the PowerShell output handling
 * are pure, so this suite runs on every platform, against both copies of the
 * module (packages/mcp-server/src/windows-acl.ts for the server and
 * packages/causoryn/src/windows-acl.ts for `causoryn doctor`), which must stay
 * identical below their header comment. The real-PowerShell cases run on
 * Windows only.
 *
 * The SIDs below are synthetic (S-1-5-21-111-222-333-<rid>); the descriptors
 * are shaped like the ones measured with Get-Acl / GetAccessControl on
 * Windows 11 (profile directory, %LOCALAPPDATA%\Temp with an extra Modify
 * entry, a new folder at a drive root).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as cliCopy from "../packages/causoryn/src/windows-acl.js";
import * as serverCopy from "../packages/mcp-server/src/windows-acl.js";

const IS_WIN = process.platform === "win32";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COPIES = ["packages/mcp-server/src/windows-acl.ts", "packages/causoryn/src/windows-acl.ts"] as const;

const ME = "S-1-5-21-111-222-333-1001";
const OTHER_USER = "S-1-5-21-111-222-333-1002";
const SANDBOX_GROUP = "S-1-5-21-111-222-333-1005";
const PRINCIPAL = { userSid: ME, userToken: ME } as const;

const PRIVATE_ACES = `(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`;

/** Source text after the leading header comment, with normalized line endings. */
function codeBelowHeader(relativePath: string): string {
  const text = readFileSync(path.join(REPO_ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");
  const headerEnd = text.indexOf("*/\n");
  expect(text.startsWith("/**")).toBe(true);
  expect(headerEnd).toBeGreaterThan(0);
  return text.slice(headerEnd + 3);
}

describe("windows-acl copies", () => {
  it("are identical below their header comment", () => {
    const [reference, other] = COPIES.map((copy) => codeBelowHeader(copy));
    expect(other, `${COPIES[1]} differs from ${COPIES[0]}`).toBe(reference);
  });
});

for (const [label, impl] of [
  ["server copy", serverCopy],
  ["cli copy", cliCopy],
] as const) {
  const evaluate = (sddl: string, principal: { userSid: string; userToken?: string } = PRINCIPAL) =>
    impl.evaluateWindowsDataPathSddl(sddl, principal);
  const expectRefused = (sddl: string, ...fragments: string[]): string => {
    const verdict = evaluate(sddl);
    expect(verdict.ok, sddl).toBe(false);
    const reason = verdict.ok ? "" : verdict.reason;
    for (const fragment of fragments) expect(reason).toContain(fragment);
    return reason;
  };

  describe(`evaluateWindowsDataPathSddl (${label})`, () => {
    it("accepts a profile-style private directory (protected or inherited DACL)", () => {
      expect(evaluate(`O:${ME}G:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`)).toEqual({ ok: true });
      expect(evaluate(`O:${ME}G:${ME}D:AI${PRIVATE_ACES}`)).toEqual({ ok: true });
      // A file inside it: only inherited, non-container entries.
      expect(evaluate(`O:${ME}G:${ME}D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`)).toEqual({ ok: true });
    });

    it("accepts SYSTEM or Administrators as the owner (an elevated process owns what it creates)", () => {
      expect(evaluate(`O:BAG:SYD:AI${PRIVATE_ACES}`)).toEqual({ ok: true });
      expect(evaluate(`O:SYG:SYD:AI${PRIVATE_ACES}`)).toEqual({ ok: true });
      expect(evaluate(`O:S-1-5-32-544G:S-1-5-18D:AI${PRIVATE_ACES}`)).toEqual({ ok: true });
    });

    it("refuses a directory owned by another account and names that SID", () => {
      expectRefused(`O:${OTHER_USER}G:${OTHER_USER}D:AI${PRIVATE_ACES}`, OTHER_USER, "owned by");
      expectRefused(`O:BUG:BUD:AI${PRIVATE_ACES}`, "S-1-5-32-545 (Users)");
    });

    it("refuses a descriptor without an owner", () => {
      expectRefused(`G:${ME}D:AI${PRIVATE_ACES}`, "owner");
    });

    it("refuses %LOCALAPPDATA%\\Temp with an inherited Modify entry for another group (measured shape)", () => {
      const sddl =
        `O:${ME}G:${ME}D:AI(A;OICIID;0x1301bf;;;${SANDBOX_GROUP})(A;OICIID;0x1301ff;;;${SANDBOX_GROUP})` +
        PRIVATE_ACES;
      expectRefused(sddl, SANDBOX_GROUP, "0x1301bf");
    });

    it("refuses a new folder at a drive root (Authenticated Users: Modify) and names the well-known SID in English", () => {
      const sddl =
        `O:${ME}G:${ME}D:AI(A;ID;FA;;;BA)(A;OICIIOID;GA;;;BA)(A;ID;FA;;;SY)(A;OICIIOID;GA;;;SY)` +
        "(A;OICIID;0x1200a9;;;BU)(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)";
      expectRefused(sddl, "S-1-5-11 (Authenticated Users)");
    });

    it("allows read-only access by other accounts (POSIX parity: only writability is refused)", () => {
      expect(evaluate(`O:${ME}D:AI${PRIVATE_ACES}(A;OICIID;0x1200a9;;;BU)(A;;FR;;;WD)(A;;FX;;;AU)(A;;GRGX;;;IU)`)).toEqual({ ok: true });
      expect(evaluate(`O:${ME}D:AI${PRIVATE_ACES}(A;;CCSWWPLORC;;;${OTHER_USER})`)).toEqual({ ok: true });
    });

    it("refuses every write-capable right granted to another SID", () => {
      const writeRights = [
        "FA", "FW", "GA", "GW", "SD", "WD", "WO", "DC", "LC", "DT", "RP", "CR",
        "KA", "KW", "0x2", "0x4", "0x10", "0x40", "0x100", "0x10000", "0x40000",
        "0x80000", "0x1000000", "0x2000000", "0x10000000", "0x40000000", "0x1301BF",
      ];
      for (const rights of writeRights) {
        expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;;${rights};;;WD)`, "S-1-1-0 (Everyone)");
      }
    });

    it("refuses an access mask with bits it does not recognise (fail closed)", () => {
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;;0x200;;;BU)`, "does not recognise", "0x200");
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;;0x4000000;;;BU)`, "does not recognise");
    });

    it("refuses an inherit-only entry that would give new files write access", () => {
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;OICIIO;0x1301bf;;;BU)`, "S-1-5-32-545 (Users)", "new entries");
    });

    it("ignores deny entries (they never grant access)", () => {
      expect(evaluate(`O:${ME}D:AI(D;;FA;;;WD)${PRIVATE_ACES}`)).toEqual({ ok: true });
      expect(evaluate(`O:${ME}D:AI(D;OICI;0x1301bf;;;${OTHER_USER})${PRIVATE_ACES}`)).toEqual({ ok: true });
    });

    it("accepts inherit-only CREATOR OWNER and OWNER RIGHTS entries, refuses a CREATOR OWNER entry that applies to the object", () => {
      expect(evaluate(`O:${ME}D:AI${PRIVATE_ACES}(A;OICIIO;FA;;;CO)(A;;FA;;;OW)(A;OICI;0x1301bf;;;S-1-3-4)`)).toEqual({ ok: true });
      expect(evaluate(`O:${ME}D:AI${PRIVATE_ACES}(A;OICIIOID;GA;;;S-1-3-0)`)).toEqual({ ok: true });
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;OICI;FA;;;CO)`, "S-1-3-0 (CREATOR OWNER)");
    });

    it("refuses a NULL or missing DACL", () => {
      expectRefused(`O:${ME}G:${ME}D:NO_ACCESS_CONTROL`, "NULL DACL");
      expectRefused(`O:${ME}G:${ME}`, "no DACL");
      expectRefused(`O:${ME}G:${ME}D:PNO_ACCESS_CONTROL`, "NULL DACL");
    });

    it("accepts an empty DACL (nobody but the owner can change it)", () => {
      expect(evaluate(`O:${ME}G:${ME}D:P`)).toEqual({ ok: true });
      expect(evaluate(`O:${ME}D:`)).toEqual({ ok: true });
    });

    it("parses the auto-inherit-required flag and an ignored SACL section", () => {
      expect(evaluate(`O:${ME}G:${ME}D:PARAI${PRIVATE_ACES}S:AI(ML;;NW;;;LW)`)).toEqual({ ok: true });
      expect(evaluate(`O:${ME}G:${ME}D:AI${PRIVATE_ACES}S:(AU;SA;FA;;;WD)`)).toEqual({ ok: true });
    });

    it("refuses ACE types it does not evaluate: conditional, callback, object and others (fail closed)", () => {
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(XA;;FR;;;WD;(@User.Title=="PM"))`, "XA");
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(XD;;FA;;;WD;(Member_of {SID(BA)}))`, "XD");
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(OA;;FR;bf967aba-0de6-11d0-a285-00aa003049e2;;WD)`, "OA");
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(ZA;;FR;;;WD;(Exists x))`, "ZA");
    });

    it("treats the current user's SDDL alias as the current user (built-in Administrator account)", () => {
      const principal = { userSid: "S-1-5-21-111-222-333-500", userToken: "LA" };
      expect(evaluate(`O:LAG:LAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)`, principal)).toEqual({ ok: true });
      // The same alias is another principal for any other user.
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;OICI;FA;;;LA)`, "LA (local Administrator account)");
      expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;OICI;FA;;;DU)`, "DU (Domain Users)");
    });

    it("refuses malformed descriptors (fail closed)", () => {
      const malformed = [
        "",
        "garbage",
        `O:${ME}D:AI(A;OICIID;FA;;;SY`,
        `O:${ME}D:AI(A;ZZ;FA;;;SY)`,
        `O:${ME}D:AI(A;;QQ;;;SY)`,
        `O:${ME}D:AI(A;;FA;;;QZ)`,
        `O:${ME}D:AI(A;;FA;;;S-1-5-)`,
        `O:${ME}D:AI(A;;FA;bf967aba-0de6-11d0-a285-00aa003049e2;;SY)`,
        `O:${ME}D:AI(A;;FA;;;SY;extra)`,
        `O:${ME}D:AI(A;;FA;;SY)`,
        `O:${ME}D:AI(A;;0xZZ;;;SY)`,
        `O:${ME}D:AI(A;;0x1FFFFFFFF;;;SY)`,
        `O:${ME}D:XX${PRIVATE_ACES}`,
        `O:${ME}O:${ME}D:AI${PRIVATE_ACES}`,
        `O:${ME}D:AI${PRIVATE_ACES}D:AI${PRIVATE_ACES}`,
        `O:${ME}D:AI${PRIVATE_ACES}trailing`,
        `O:${ME}D:AI${PRIVATE_ACES}(A;;FA;;;S-1-5-21-111-222-333-1002\u00e9)`,
      ];
      for (const sddl of malformed) {
        const verdict = evaluate(sddl);
        expect(verdict.ok, JSON.stringify(sddl)).toBe(false);
      }
    });

    it("never names the current user in a refusal", () => {
      const reason = expectRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;;FA;;;WD)`);
      expect(reason).not.toContain(ME);
    });
  });

  describe(`describeWindowsSid (${label})`, () => {
    it("gives well-known SIDs and aliases their English names", () => {
      expect(impl.describeWindowsSid("S-1-5-11")).toBe("S-1-5-11 (Authenticated Users)");
      expect(impl.describeWindowsSid("S-1-1-0")).toBe("S-1-1-0 (Everyone)");
      expect(impl.describeWindowsSid("S-1-5-32-545")).toBe("S-1-5-32-545 (Users)");
      expect(impl.describeWindowsSid(OTHER_USER)).toBe(OTHER_USER);
    });
  });

  describe(`inspectWindowsAcls with an injected runner (${label})`, () => {
    const okOutput = (results: unknown[], user = ME, token = `O:${ME}`): string =>
      JSON.stringify({ v: 1, user, userToken: token, results });
    const calls: Array<{ executable: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const runnerReturning =
      (result: { status: number | null; stdout: string; error?: Error; signal?: NodeJS.Signals | null }) =>
      (executable: string, args: readonly string[], options: { readonly env: NodeJS.ProcessEnv }) => {
        calls.push({ executable, args, env: options.env });
        return result;
      };
    const options = (run: ReturnType<typeof runnerReturning>) => ({
      powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      env: { Path: "C:\\Windows\\System32", causoryn_acl_paths: "stale" },
      run,
    });

    it("passes the paths as JSON in an environment variable, never in the command line, and runs a fixed script", () => {
      calls.length = 0;
      const paths = ["C:\\data\\a b", "C:\\data\\$(evil)'\"`;x"];
      const inspection = impl.inspectWindowsAcls(
        paths,
        options(runnerReturning({ status: 0, stdout: okOutput([{ s: `O:${ME}D:AI${PRIVATE_ACES}` }, { e: "missing" }]) })),
      );
      expect(inspection).toEqual({ ok: true, results: [{ state: "private" }, { state: "missing" }] });
      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call?.executable).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(call?.args.slice(0, -1)).toEqual([
        "-NoProfile",
        "-NonInteractive",
        "-NoLogo",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
      ]);
      expect(call?.args.at(-1)).toBe(impl.WINDOWS_ACL_SCRIPT);
      for (const arg of call?.args ?? []) {
        for (const p of paths) expect(arg).not.toContain(p);
      }
      expect(JSON.parse(String(call?.env["CAUSORYN_ACL_PATHS"]))).toEqual(paths);
      // A differently cased copy of the variable is never passed along.
      expect(Object.keys(call?.env ?? {}).filter((k) => k.toUpperCase() === "CAUSORYN_ACL_PATHS")).toEqual([
        "CAUSORYN_ACL_PATHS",
      ]);
      expect(impl.WINDOWS_ACL_SCRIPT).not.toContain('"');
      expect(impl.WINDOWS_ACL_SCRIPT).toContain("$env:CAUSORYN_ACL_PATHS");
    });

    it("starts PowerShell with a minimal environment: nothing of the caller's environment but SystemRoot, TEMP and TMP", () => {
      calls.length = 0;
      const parent: NodeJS.ProcessEnv = {
        SystemRoot: "C:\\Windows",
        windir: "C:\\Windows",
        Path: "C:\\tools;C:\\Windows\\System32",
        TEMP: "C:\\Temp\\run",
        tmp: "C:\\Temp\\run2",
        PSModulePath: "C:\\tools\\Modules",
        COR_ENABLE_PROFILING: "1",
        COR_PROFILER: "{00000000-0000-0000-0000-000000000000}",
        COR_PROFILER_PATH: "C:\\tools\\profiler.dll",
        __PSLockDownPolicy: "4",
        USERPROFILE: "D:\\profiles\\someone",
        NODE_OPTIONS: "--require C:\\tools\\hook.js",
      };
      impl.inspectWindowsAcls(["C:\\a"], {
        powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        env: parent,
        run: runnerReturning({ status: 0, stdout: okOutput([{ e: "missing" }]) }),
      });
      expect(calls).toHaveLength(1);
      const env = calls[0]?.env ?? {};
      const { CAUSORYN_ACL_PATHS: pathsJson, ...rest } = env;
      expect(JSON.parse(String(pathsJson))).toEqual(["C:\\a"]);
      expect(rest).toEqual({
        SystemRoot: "C:\\Windows",
        windir: "C:\\Windows",
        TEMP: "C:\\Temp\\run",
        TMP: "C:\\Temp\\run2",
        PSModulePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
      });
      // The same environment for any caller (the server and causoryn doctor share it).
      expect(impl.buildWindowsAclEnvironment("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", parent)).toEqual({
        SystemRoot: "D:\\Win",
        windir: "D:\\Win",
        TEMP: "C:\\Temp\\run",
        TMP: "C:\\Temp\\run2",
        PSModulePath: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\Modules",
      });
    });

    it("reports refused paths with their reason and unreadable ACLs as refused", () => {
      const inspection = impl.inspectWindowsAcls(
        ["C:\\a", "C:\\b"],
        options(
          runnerReturning({
            status: 0,
            stdout: okOutput([
              { s: `O:${ME}D:AI${PRIVATE_ACES}(A;ID;0x1301bf;;;AU)` },
              { e: "error", t: "System.UnauthorizedAccessException" },
            ]),
          }),
        ),
      );
      expect(inspection.ok).toBe(true);
      if (!inspection.ok) return;
      expect(inspection.results[0]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(inspection.results[0])).toContain("S-1-5-11 (Authenticated Users)");
      expect(inspection.results[1]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(inspection.results[1])).toContain("System.UnauthorizedAccessException");
    });

    it("accepts the output after a UTF-8 byte order mark (a console set to UTF-8)", () => {
      for (const bom of ["\u00EF\u00BB\u00BF", "\uFEFF"]) {
        const inspection = impl.inspectWindowsAcls(
          ["C:\\a"],
          options(runnerReturning({ status: 0, stdout: `${bom}${okOutput([{ e: "missing" }])}\r\n` })),
        );
        expect(inspection).toEqual({ ok: true, results: [{ state: "missing" }] });
      }
    });

    it("uses the current user's SDDL alias from the output", () => {
      const inspection = impl.inspectWindowsAcls(
        ["C:\\a"],
        options(
          runnerReturning({
            status: 0,
            stdout: okOutput([{ s: "O:LAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;LA)" }], "S-1-5-21-111-222-333-500", "O:LA"),
          }),
        ),
      );
      expect(inspection).toEqual({ ok: true, results: [{ state: "private" }] });
    });

    it("accepts a service account that Windows writes as a machine-independent alias (SY, LS, NS)", () => {
      for (const [sid, alias] of [
        ["S-1-5-18", "SY"],
        ["S-1-5-19", "LS"],
        ["S-1-5-20", "NS"],
      ] as const) {
        const inspection = impl.inspectWindowsAcls(
          ["C:\\a"],
          options(
            runnerReturning({
              status: 0,
              stdout: okOutput([{ s: `O:${alias}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${alias})` }], sid, `O:${alias}`),
            }),
          ),
        );
        expect(inspection, alias).toEqual({ ok: true, results: [{ state: "private" }] });
      }
      // An alias that names another SID than the reported user is still refused.
      const mismatch = impl.inspectWindowsAcls(
        ["C:\\a"],
        options(runnerReturning({ status: 0, stdout: okOutput([{ e: "missing" }], "S-1-5-18", "O:LS") })),
      );
      expect(mismatch.ok).toBe(false);
    });

    it("fails closed when PowerShell cannot start, times out, exits non-zero or prints something unexpected", () => {
      const enoent = Object.assign(new Error("spawnSync powershell.exe ENOENT"), { code: "ENOENT" });
      const timeout = Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
      const tooMuch = Object.assign(new Error("spawnSync powershell.exe ENOBUFS"), { code: "ENOBUFS" });
      const failures: Array<[string, Parameters<typeof runnerReturning>[0]]> = [
        ["ENOENT", { status: null, stdout: "", error: enoent }],
        ["ETIMEDOUT", { status: null, stdout: "", error: timeout, signal: "SIGTERM" }],
        ["ENOBUFS", { status: null, stdout: "", error: tooMuch }],
        ["exit code 1", { status: 1, stdout: okOutput([{ e: "missing" }]) }],
        ["signal", { status: null, stdout: "", signal: "SIGKILL" }],
        ["not JSON", { status: 0, stdout: "Get-Acl : access denied" }],
        ["empty", { status: 0, stdout: "" }],
        ["wrong version", { status: 0, stdout: JSON.stringify({ v: 2, user: ME, userToken: `O:${ME}`, results: [{ e: "missing" }] }) }],
        ["bad user SID", { status: 0, stdout: okOutput([{ e: "missing" }], "someone") }],
        ["bad user token", { status: 0, stdout: okOutput([{ e: "missing" }], ME, "LA") }],
        ["count mismatch", { status: 0, stdout: okOutput([]) }],
        ["unknown result", { status: 0, stdout: okOutput([{ x: 1 }]) }],
        ["unknown error kind", { status: 0, stdout: okOutput([{ e: "weird" }]) }],
        ["non-string SDDL", { status: 0, stdout: okOutput([{ s: 42 }]) }],
      ];
      for (const [name, result] of failures) {
        const inspection = impl.inspectWindowsAcls(["C:\\a"], options(runnerReturning(result)));
        expect(inspection.ok, name).toBe(false);
        if (!inspection.ok) {
          expect(inspection.failure.length, name).toBeGreaterThan(0);
          expect(inspection.failure, name).not.toContain(ME);
        }
      }
    });

    it("runs no process for an empty path list", () => {
      calls.length = 0;
      expect(impl.inspectWindowsAcls([], options(runnerReturning({ status: 1, stdout: "" })))).toEqual({
        ok: true,
        results: [],
      });
      expect(calls).toHaveLength(0);
    });

    it("splits a path list too large for one environment variable into several runs", () => {
      calls.length = 0;
      const paths = Array.from({ length: 300 }, (_, i) => `C:\\${"d".repeat(200)}\\${String(i)}`);
      const run = (executable: string, args: readonly string[], runOptions: { readonly env: NodeJS.ProcessEnv }) => {
        calls.push({ executable, args, env: runOptions.env });
        const chunk = JSON.parse(String(runOptions.env["CAUSORYN_ACL_PATHS"])) as string[];
        expect(JSON.stringify(chunk).length).toBeLessThanOrEqual(30_000);
        return { status: 0, stdout: okOutput(chunk.map(() => ({ e: "missing" }))) };
      };
      const inspection = impl.inspectWindowsAcls(paths, { ...options(runnerReturning({ status: 0, stdout: "" })), run });
      expect(inspection.ok).toBe(true);
      if (inspection.ok) expect(inspection.results).toHaveLength(300);
      expect(calls.length).toBeGreaterThan(1);
    });
  });
}

describe.runIf(IS_WIN)("inspectWindowsAcls against the real PowerShell (Windows)", () => {
  const icacls = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");
  const powershellPath = path.join(
    process.env["SystemRoot"] ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  let base: string;

  beforeAll(() => {
    base = mkdtempSync(path.join(os.tmpdir(), "causoryn-acl-real-"));
  });
  afterAll(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("accepts a private directory and file, reports a missing path, and refuses an Authenticated Users Modify entry", () => {
    const privateDir = path.join(base, "private");
    const openDir = path.join(base, "open");
    mkdirSync(privateDir);
    mkdirSync(openDir);
    const file = path.join(privateDir, "graph.sqlite");
    writeFileSync(file, "x");
    const grant = spawnSync(icacls, [openDir, "/grant", "*S-1-5-11:(OI)(CI)M"], { shell: false, windowsHide: true });
    expect(grant.status).toBe(0);

    const inspection = serverCopy.inspectWindowsAcls(
      [privateDir, file, path.join(base, "missing"), openDir],
      { powershellPath },
    );
    expect(inspection.ok, inspection.ok ? "" : inspection.failure).toBe(true);
    if (!inspection.ok) return;
    expect(inspection.results[0]).toEqual({ state: "private" });
    expect(inspection.results[1]).toEqual({ state: "private" });
    expect(inspection.results[2]).toEqual({ state: "missing" });
    expect(inspection.results[3]).toMatchObject({ state: "refused" });
    expect(JSON.stringify(inspection.results[3])).toContain("S-1-5-11 (Authenticated Users)");
  });

  it("runs with the minimal environment while the caller's environment holds a CLR profiler and another module path", () => {
    const single = path.join(base, "minimal-env");
    mkdirSync(single);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      COR_ENABLE_PROFILING: "1",
      COR_PROFILER: "{00000000-0000-0000-0000-000000000000}",
      COR_PROFILER_PATH: path.join(base, "no-such-profiler.dll"),
      PSModulePath: path.join(base, "no-such-modules"),
    };
    expect(serverCopy.inspectWindowsAcls([single], { powershellPath, env })).toEqual({
      ok: true,
      results: [{ state: "private" }],
    });
  });

  it("handles a single path (the script's JSON keeps a one-element result array)", () => {
    const single = path.join(base, "single");
    mkdirSync(single);
    expect(serverCopy.inspectWindowsAcls([single], { powershellPath })).toEqual({
      ok: true,
      results: [{ state: "private" }],
    });
    expect(cliCopy.inspectWindowsAcls([path.join(base, "absent")], { powershellPath })).toEqual({
      ok: true,
      results: [{ state: "missing" }],
    });
  });

  it("fails closed when PowerShell does not exist at the given path", () => {
    const inspection = serverCopy.inspectWindowsAcls([base], {
      powershellPath: path.join(base, "no-such-powershell.exe"),
    });
    expect(inspection.ok).toBe(false);
  });
});
