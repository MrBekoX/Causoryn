/**
 * The Windows data-path ACL check on locked-down machines (windows-acl.ts):
 * when Windows PowerShell runs in ConstrainedLanguage mode (AppLocker / WDAC
 * script enforcement) the check reads each path with Get-Acl (tier 2); when
 * Windows PowerShell cannot run at all it reads the DACLs with icacls.exe and
 * requires every path to lie inside the user's profile (tier 3).
 *
 * The parsers, the profile rule and the tier selection are pure and run on
 * every platform against both copies of the module. The real-PowerShell and
 * real-icacls cases run on Windows only: a real PowerShell session switched to
 * ConstrainedLanguage stands in for AppLocker / WDAC (which a test cannot set
 * up), and an injected spawn failure stands in for a blocked PowerShell.
 *
 * The SIDs below are synthetic (S-1-5-21-111-222-333-<rid>).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as windowsAcl from "@causoryn/workspace/security";
import { isOwnerOnlyDirectoryDacl, makeOwnerOnlyDirectory, readWindowsSddl } from "./helpers/windows-sddl.js";

const IS_WIN = process.platform === "win32";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REMOVED_ACL_DUPLICATES = [
  "packages/mcp-server/src/windows-acl.ts",
  "packages/causoryn/src/windows-acl.ts",
] as const;

const ME = "S-1-5-21-111-222-333-1001";
const BUILTIN_ADMIN = "S-1-5-21-111-222-333-500";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const ICACLS = "C:\\Windows\\System32\\icacls.exe";
const PRIVATE = `O:${ME}G:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;
const PRINCIPAL_KNOWN = { userSid: ME, userToken: ME } as const;
const AU_MODIFY = `O:${ME}D:AI(A;OICIID;0x1301bf;;;AU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`;

const utf16 = (text: string, bom = false): Buffer =>
  Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, "utf16le")]);

describe("windows-acl fallback single source (@causoryn/workspace/security)", () => {
  it("confirms legacy duplicate windows-acl files no longer exist on disk", () => {
    for (const rel of REMOVED_ACL_DUPLICATES) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `${rel} must be deleted`).toBe(false);
    }
  });
});

for (const [label, impl] of [["@causoryn/workspace/security", windowsAcl]] as const) {
  describe(`whoami /user /fo csv /nh parsing (${label})`, () => {
    it("takes the SID column only, whatever the (localized) name in the first column", () => {
      expect(impl.parseWhoamiUserSid(`"desktop-abc\\user","${ME}"\r\n`)).toBe(ME);
      expect(impl.parseWhoamiUserSid(`"NT AUTHORITY\\SYSTEM","S-1-5-18"\r\n`)).toBe("S-1-5-18");
      // A quoted name may hold a comma or a doubled quote; non-ASCII names arrive as latin1 bytes.
      expect(impl.parseWhoamiUserSid(`"dom,ain\\na""me","${ME}"`)).toBe(ME);
      expect(impl.parseWhoamiUserSid(`"bilgisayar\\kullan\u00fdc\u00fd","${ME}"\n`)).toBe(ME);
      expect(impl.parseWhoamiUserSid(`\uFEFF"pc\\u","${ME}"\r\n`)).toBe(ME);
    });

    it("rejects anything else (fail closed)", () => {
      for (const stdout of [
        "",
        "\r\n",
        `"pc\\u","${ME}"\r\n"pc\\v","${ME}"\r\n`,
        `"pc\\u","${ME}","x"`,
        `"pc\\u"`,
        `"pc\\u",${ME}x`,
        `"pc\\u","someone"`,
        `"pc\\u","${ME}`,
        `"pc\\u" ,"${ME}"`,
        `ERROR: access denied`,
      ]) {
        expect(impl.parseWhoamiUserSid(stdout), JSON.stringify(stdout)).toBeUndefined();
      }
    });
  });

  describe(`icacls /save output parsing (${label})`, () => {
    const dacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;

    it("reads the DACL of the one saved entry: UTF-16LE with or without a byte order mark, CRLF or LF", () => {
      expect(impl.parseIcaclsSavedDacl(utf16(`data\r\n${dacl}\r\n`))).toBe(dacl);
      expect(impl.parseIcaclsSavedDacl(utf16(`data\r\n${dacl}\r\n`, true))).toBe(dacl);
      expect(impl.parseIcaclsSavedDacl(utf16(`data\n${dacl}\n`))).toBe(dacl);
      expect(impl.parseIcaclsSavedDacl(utf16(`graph.sqlite\r\nD:AI(A;ID;FA;;;SY)\r\n`))).toBe("D:AI(A;ID;FA;;;SY)");
    });

    it("rejects any other shape: odd length, no pair, several entries, an owner or no DACL", () => {
      for (const content of [
        Buffer.alloc(0),
        Buffer.from([0x64, 0x00, 0x61]),
        utf16(`data\r\n`),
        utf16(`${dacl}\r\n`),
        utf16(`a\r\n${dacl}\r\nb\r\n${dacl}\r\n`),
        utf16(`data\r\nO:${ME}${dacl}\r\n`),
        utf16(`data\r\n\r\n`),
        utf16(`\r\n${dacl}\r\n`),
        Buffer.from(`data\r\n${dacl}\r\n`, "latin1"),
      ]) {
        expect(impl.parseIcaclsSavedDacl(content), content.toString("hex").slice(0, 40)).toBeUndefined();
      }
    });
  });

  describe(`ConstrainedLanguage script output parsing (${label})`, () => {
    it("reads one line per path in order: the SDDL, missing, or the error's .NET reason", () => {
      const stdout = `0|ok|${PRIVATE}\r\n1|missing\r\n2|error|UnauthorizedAccessException\r\n3|error|\r\n`;
      expect(impl.parseConstrainedAclOutput(stdout, 4)).toEqual([
        { sddl: PRIVATE },
        { error: "missing" },
        { error: "error", type: "UnauthorizedAccessException" },
        { error: "error", type: "unknown error" },
      ]);
      // A byte order mark (console set to UTF-8); a conditional ACE may hold "||".
      const conditional = `O:${ME}D:(XA;;FA;;;WD;(@User.a == 1 || @User.b == 2))`;
      expect(impl.parseConstrainedAclOutput(`\uFEFF0|ok|${conditional}`, 1)).toEqual([{ sddl: conditional }]);
      expect(impl.parseConstrainedAclOutput(`ï»¿0|missing\n`, 1)).toEqual([{ error: "missing" }]);
    });

    it("rejects a wrong count, order, status or reason (fail closed)", () => {
      for (const [stdout, count] of [
        ["", 1],
        [`0|ok|${PRIVATE}`, 2],
        [`0|ok|${PRIVATE}\r\n1|missing`, 1],
        [`1|missing\r\n0|missing`, 2],
        [`0|gone`, 1],
        [`0|error|access denied`, 1],
        [`0|missing|x`, 1],
        [`x|missing`, 1],
        [`Import-Module : blocked\r\n0|missing`, 1],
      ] as const) {
        expect(impl.parseConstrainedAclOutput(stdout, count), JSON.stringify(stdout)).toBeUndefined();
      }
    });
  });

  describe(`the ConstrainedLanguage script (${label})`, () => {
    const script = impl.WINDOWS_ACL_CONSTRAINED_SCRIPT;

    it("loads only the Security module, by its manifest under $PSHOME, with auto-loading off", () => {
      const lines = script.split("\n");
      expect(lines[0]).toBe("$ErrorActionPreference = 'Stop'");
      expect(lines[1]).toBe("$PSModuleAutoLoadingPreference = 'None'");
      expect(lines[2]).toBe(
        "Import-Module -Name ($PSHOME + '\\Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')",
      );
      expect(script).toContain("Get-Acl -LiteralPath $p");
      expect(script).toContain("$env:CAUSORYN_ACL_PATHS -split [string][char]10");
    });

    it("uses nothing ConstrainedLanguage blocks: no method call, no static member, no type creation, no double quote", () => {
      expect(script).not.toMatch(/\.[A-Za-z_]\w*\(/);
      expect(script).not.toContain("::");
      expect(script).not.toContain('"');
      for (const blocked of ["New-Object", "Add-Type", "ConvertTo-Json", "ConvertFrom-Json", "GetType", "[System."]) {
        expect(script).not.toContain(blocked);
      }
    });
  });

  describe(`DACL-only evaluation when the owner is unknown (check without PowerShell) (${label})`, () => {
    const unknownOwner = { userSid: ME, userToken: ME, ownerUnknown: true } as const;
    const ownerOnly = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;

    it("judges the DACL itself with the same rules, without needing an owner", () => {
      expect(impl.evaluateWindowsDataPathSddl(ownerOnly, unknownOwner, "no-write")).toEqual({ ok: true });
      expect(impl.evaluateWindowsDataPathSddl(ownerOnly, unknownOwner, "owner-only")).toEqual({ ok: true });
      const open = impl.evaluateWindowsDataPathSddl(`${ownerOnly}(A;OICIID;0x1301bf;;;AU)`, unknownOwner, "no-write");
      expect(open.ok).toBe(false);
      expect(open.ok ? "" : open.reason).toContain("S-1-5-11 (Authenticated Users)");
      // With a known owner the same DACL-only descriptor is refused (the owner must be read then).
      expect(impl.evaluateWindowsDataPathSddl(ownerOnly, { userSid: ME, userToken: ME }).ok).toBe(false);
    });

    it("gives the unknown owner nothing: an OWNER RIGHTS entry counts as another SID's", () => {
      const ownerRights = `${ownerOnly}(A;OICI;0x1301bf;;;OW)`;
      // With the owner read as the current user, OWNER RIGHTS entries apply to a trusted account.
      expect(impl.evaluateWindowsDataPathSddl(`O:${ME}${ownerRights}`, PRINCIPAL_KNOWN, "no-write")).toEqual({ ok: true });
      const refused = impl.evaluateWindowsDataPathSddl(ownerRights, unknownOwner, "no-write");
      expect(refused.ok).toBe(false);
      expect(refused.ok ? "" : refused.reason).toContain("S-1-3-4 (OWNER RIGHTS)");
      const readOnly = `${ownerOnly}(A;OICI;0x1200a9;;;OW)`;
      expect(impl.evaluateWindowsDataPathSddl(readOnly, unknownOwner, "no-write")).toEqual({ ok: true });
      expect(impl.evaluateWindowsDataPathSddl(readOnly, unknownOwner, "owner-only").ok).toBe(false);
    });

    it("refuses a descriptor that names an owner where none can be read (fail closed)", () => {
      expect(impl.evaluateWindowsDataPathSddl(`O:${ME}${ownerOnly}`, unknownOwner, "no-write").ok).toBe(false);
    });
  });

  describe(`profile rule for the check without PowerShell (${label})`, () => {
    /**
     * An injected file system: `existing` lists real entries by their real path, `links` maps a link
     * (by its real path) to its target; an entry is looked up through the links of its parent path.
     */
    const fakeFs = (existing: readonly string[], links: Readonly<Record<string, string>> = {}) => {
      const key = (p: string): string => path.win32.resolve(p).toLowerCase();
      const present = new Set(existing.map(key));
      const linkTargets = new Map(Object.entries(links).map(([from, to]) => [key(from), to]));
      const resolveReal = (p: string): string => {
        const resolved = path.win32.resolve(p);
        const root = path.win32.parse(resolved).root;
        let current = root;
        for (const segment of resolved.slice(root.length).split("\\").filter((s) => s.length > 0)) {
          current = path.win32.join(current, segment);
          const target = linkTargets.get(key(current));
          if (target !== undefined) current = resolveReal(target);
        }
        return current;
      };
      const lstat = (p: string) => {
        const resolved = path.win32.resolve(p);
        if (path.win32.parse(resolved).root === resolved) return { isSymbolicLink: () => false };
        const entry = path.win32.join(resolveReal(path.win32.dirname(resolved)), path.win32.basename(resolved));
        if (linkTargets.has(key(entry))) return { isSymbolicLink: () => true };
        return present.has(key(entry)) ? { isSymbolicLink: () => false } : undefined;
      };
      return {
        lstat,
        realpath: (p: string) => {
          if (lstat(p) === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return resolveReal(p);
        },
      };
    };
    const profile = "C:\\Users\\user";
    const tree = ["C:\\Users", profile, `${profile}\\.causoryn`, `${profile}\\AppData`, "D:\\evil"];

    it("accepts a path inside the profile, existing or not, in any letter case", () => {
      const fs = fakeFs(tree);
      expect(impl.windowsProfileLocationProblem(`${profile}\\.causoryn`, profile, fs)).toBeUndefined();
      expect(impl.windowsProfileLocationProblem(`${profile}\\.causoryn\\workspaces\\app-1`, profile, fs)).toBeUndefined();
      expect(impl.windowsProfileLocationProblem("c:\\USERS\\USER\\.causoryn", profile, fs)).toBeUndefined();
      expect(impl.windowsProfileLocationProblem(profile, profile, fs)).toBeUndefined();
    });

    it("refuses a path outside the profile, such as a data directory under a spoofed USERPROFILE", () => {
      const fs = fakeFs(tree);
      for (const outside of ["D:\\evil\\.causoryn", "C:\\Users\\username\\.causoryn", "C:\\Users", "C:\\data"]) {
        const problem = impl.windowsProfileLocationProblem(outside, profile, fs);
        expect(problem, outside).toContain("does not resolve inside your user profile");
      }
    });

    it("refuses a link or junction below the profile, also one that points back inside it", () => {
      const fs = fakeFs(tree, { [`${profile}\\link`]: "D:\\evil", [`${profile}\\loop`]: `${profile}\\.causoryn` });
      expect(impl.windowsProfileLocationProblem(`${profile}\\link\\data`, profile, fs)).toContain("link or junction");
      expect(impl.windowsProfileLocationProblem(`${profile}\\loop\\data`, profile, fs)).toContain("link or junction");
    });

    it("accepts a relocated profile (a link at or above it) and judges the real path", () => {
      const fs = fakeFs(["D:\\Profiles", "D:\\Profiles\\user", "D:\\Profiles\\user\\.causoryn", "D:\\evil"], {
        "C:\\Users": "D:\\Profiles",
      });
      expect(impl.windowsProfileLocationProblem(`${profile}\\.causoryn\\workspaces`, profile, fs)).toBeUndefined();
      expect(impl.windowsProfileLocationProblem("D:\\Profiles\\user\\.causoryn", profile, fs)).toBeUndefined();
      expect(impl.windowsProfileLocationProblem("D:\\evil\\x", profile, fs)).toContain("does not resolve inside your user profile");
    });

    it("lists the existing folders from the profile down to a path's parent, by their real paths", () => {
      const fs = fakeFs([...tree, `${profile}\\.causoryn\\workspaces`]);
      expect(impl.windowsProfileAncestors(`${profile}\\.causoryn\\workspaces\\app-1`, profile, fs)).toEqual([
        profile,
        `${profile}\\.causoryn`,
        `${profile}\\.causoryn\\workspaces`,
      ]);
      // Missing folders below are not listed (the check creates them); the profile itself has none above it.
      expect(impl.windowsProfileAncestors(`${profile}\\new\\deeper\\data`, profile, fs)).toEqual([profile]);
      expect(impl.windowsProfileAncestors(`${profile}\\.causoryn`, profile, fs)).toEqual([profile]);
      expect(impl.windowsProfileAncestors(profile, profile, fs)).toEqual([]);
      const relocated = fakeFs(["D:\\Profiles", "D:\\Profiles\\user", "D:\\Profiles\\user\\.causoryn"], { "C:\\Users": "D:\\Profiles" });
      expect(impl.windowsProfileAncestors(`${profile}\\.causoryn\\workspaces`, profile, relocated)).toEqual([
        "D:\\Profiles\\user",
        "D:\\Profiles\\user\\.causoryn",
      ]);
      expect(impl.windowsProfileAncestors("D:\\evil\\x", profile, fs)).toBeUndefined();
    });

    it("refuses everything when the profile directory is unknown, relative, on a network share or unresolvable", () => {
      const fs = fakeFs(tree);
      for (const anchor of [undefined, "", "Users\\user", "\\\\server\\profiles\\user", "C:\\Users\\demo"]) {
        const problem = impl.windowsProfileLocationProblem(`${profile}\\.causoryn`, anchor, fs);
        expect(problem, String(anchor)).toBeDefined();
      }
      expect(impl.windowsProfileLocationProblem("\\\\server\\share\\data", profile, fs)).toBeDefined();
    });
  });

  describe(`tier selection after the full-language run (${label})`, () => {
    const enoent = Object.assign(new Error("spawnSync powershell.exe ENOENT"), { code: "ENOENT" });
    const eacces = Object.assign(new Error("spawnSync powershell.exe EACCES"), { code: "EACCES" });
    const blocked = Object.assign(new Error("spawnSync powershell.exe UNKNOWN"), { code: "UNKNOWN" });
    const timeout = Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
    const tooMuch = Object.assign(new Error("spawnSync powershell.exe ENOBUFS"), { code: "ENOBUFS" });
    const fullOutput = JSON.stringify({ v: 1, user: ME, userToken: `O:${ME}`, g: 1, results: [{ e: "missing" }] });

    it("uses the ConstrainedLanguage check when the script reports a restricted language mode", () => {
      for (const mode of ["ConstrainedLanguage", "RestrictedLanguage", "NoLanguage"]) {
        expect(impl.selectWindowsAclFallback({ status: 0, stdout: JSON.stringify({ v: 1, lm: mode }) })).toBe(
          "constrained-powershell",
        );
      }
    });

    it("uses the check without PowerShell when PowerShell cannot start, or exits non-zero with nothing recognisable", () => {
      for (const error of [enoent, eacces, blocked]) {
        expect(impl.selectWindowsAclFallback({ status: null, stdout: "", error })).toBe("icacls");
      }
      expect(impl.selectWindowsAclFallback({ status: 1, stdout: "" })).toBe("icacls");
      expect(impl.selectWindowsAclFallback({ status: 4294770688, stdout: "Program 'powershell.exe' failed to run" })).toBe("icacls");
    });

    it("falls back to nothing (fail closed) after a success, a timeout, too much output, a signal or unexpected output", () => {
      expect(impl.selectWindowsAclFallback({ status: 0, stdout: fullOutput })).toBeUndefined();
      expect(impl.selectWindowsAclFallback({ status: null, stdout: "", error: timeout, signal: "SIGTERM" })).toBeUndefined();
      expect(impl.selectWindowsAclFallback({ status: null, stdout: "", error: tooMuch })).toBeUndefined();
      expect(impl.selectWindowsAclFallback({ status: null, stdout: "", signal: "SIGKILL" })).toBeUndefined();
      expect(impl.selectWindowsAclFallback({ status: 0, stdout: "garbage" })).toBeUndefined();
      expect(impl.selectWindowsAclFallback({ status: 1, stdout: fullOutput })).toBeUndefined();
    });
  });

  describe(`inspectWindowsAclsTiered with an injected runner (${label})`, () => {
    interface Call {
      readonly executable: string;
      readonly args: readonly string[];
      readonly env: NodeJS.ProcessEnv;
    }
    const isFullScript = (args: readonly string[]): boolean => args.at(-1) === impl.WINDOWS_ACL_SCRIPT;
    const isConstrainedScript = (args: readonly string[]): boolean => args.at(-1) === impl.WINDOWS_ACL_CONSTRAINED_SCRIPT;
    const constrainedMode = { status: 0, stdout: JSON.stringify({ v: 1, lm: "ConstrainedLanguage" }) };
    const fakeRunner = (
      calls: Call[],
      answers: {
        readonly full: { status: number | null; stdout: string; error?: Error; signal?: NodeJS.Signals | null };
        readonly constrained?: (paths: readonly string[]) => string;
        readonly whoami?: { status: number | null; stdout: string; error?: Error };
      },
    ) => {
      return (executable: string, args: readonly string[], options: { readonly env: NodeJS.ProcessEnv }) => {
        calls.push({ executable, args, env: options.env });
        if (executable === POWERSHELL && isFullScript(args)) return answers.full;
        if (executable === POWERSHELL && isConstrainedScript(args)) {
          const paths = String(options.env["CAUSORYN_ACL_PATHS"]).split("\n");
          return { status: 0, stdout: answers.constrained?.(paths) ?? "" };
        }
        if (executable === WHOAMI) return answers.whoami ?? { status: 0, stdout: `"pc\\me","${ME}"\r\n` };
        throw new Error(`unexpected process ${executable}`);
      };
    };
    const options = (run: ReturnType<typeof fakeRunner>) => ({
      powershellPath: POWERSHELL,
      whoamiPath: WHOAMI,
      icaclsPath: ICACLS,
      env: { SystemRoot: "C:\\Windows", TEMP: "C:\\Temp" },
      run,
    });

    it("keeps the full-language result when it succeeds: no whoami, no second script", () => {
      const calls: Call[] = [];
      const full = { status: 0, stdout: JSON.stringify({ v: 1, user: ME, userToken: `O:${ME}`, g: 1, results: [{ s: PRIVATE }] }) };
      const inspection = impl.inspectWindowsAclsTiered(["C:\\a"], options(fakeRunner(calls, { full })));
      expect(inspection).toEqual({ ok: true, method: "powershell", results: [{ state: "private" }] });
      expect(calls.map((call) => call.executable)).toEqual([POWERSHELL]);
    });

    it("reads every path with Get-Acl in ConstrainedLanguage mode and judges it with the same rules", () => {
      const calls: Call[] = [];
      const run = fakeRunner(calls, {
        full: constrainedMode,
        constrained: (paths) => paths.map((_, i) => `${String(i)}|${i === 0 ? `ok|${PRIVATE}` : i === 1 ? `ok|${AU_MODIFY}` : "missing"}`).join("\r\n"),
      });
      const inspection = impl.inspectWindowsAclsTiered(["C:\\a", "C:\\b", "C:\\c"], options(run));
      expect(inspection.ok).toBe(true);
      if (!inspection.ok) return;
      expect(inspection.method).toBe("constrained-powershell");
      expect(inspection.results[0]).toEqual({ state: "private" });
      expect(inspection.results[1]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(inspection.results[1])).toContain("S-1-5-11 (Authenticated Users)");
      expect(inspection.results[2]).toEqual({ state: "missing" });
      // The paths travel in an environment variable, newline-separated, in their \\?\ form; the script is fixed.
      const constrained = calls.find((call) => isConstrainedScript(call.args));
      expect(constrained?.env["CAUSORYN_ACL_PATHS"]).toBe("\\\\?\\C:\\a\n\\\\?\\C:\\b\n\\\\?\\C:\\c");
      expect(constrained?.args.join(" ")).not.toContain("C:\\a");
      expect(Object.keys(constrained?.env ?? {}).sort()).toEqual(
        ["CAUSORYN_ACL_PATHS", "PSModulePath", "SystemRoot", "TEMP", "windir"].sort(),
      );
      const whoami = calls.find((call) => call.executable === WHOAMI);
      expect(whoami?.args).toEqual(["/user", "/fo", "csv", "/nh"]);
    });

    it("recognises the built-in Administrator as the SDDL alias LA (a GitHub runner)", () => {
      const calls: Call[] = [];
      const run = fakeRunner(calls, {
        full: constrainedMode,
        whoami: { status: 0, stdout: `"runner\\administrator","${BUILTIN_ADMIN}"\r\n` },
        constrained: () => `0|ok|O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)`,
      });
      expect(impl.inspectWindowsAclsTiered([{ path: "C:\\a", narrow: true }], options(run))).toEqual({
        ok: true,
        method: "constrained-powershell",
        results: [{ state: "private" }],
      });
    });

    it("predicts which owned directories the server would narrow, changing nothing", () => {
      const calls: Call[] = [];
      const readable = `O:${ME}D:AI(A;OICIID;0x1200a9;;;BU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`;
      const run = fakeRunner(calls, { full: constrainedMode, constrained: () => `0|ok|${readable}` });
      expect(impl.inspectWindowsAclsTiered([{ path: "C:\\owned", narrow: true }], options(run))).toEqual({
        ok: true,
        method: "constrained-powershell",
        results: [{ state: "needs-narrowing" }],
      });
      expect(calls.filter((call) => call.executable === ICACLS)).toHaveLength(0);
    });

    it("fails closed with both reasons when whoami cannot run or the ConstrainedLanguage script prints something unexpected", () => {
      const noWhoami = impl.inspectWindowsAclsTiered(
        ["C:\\a"],
        options(fakeRunner([], { full: constrainedMode, whoami: { status: 1, stdout: "" } })),
      );
      expect(noWhoami.ok).toBe(false);
      if (!noWhoami.ok) {
        expect(noWhoami.failure).toContain("ConstrainedLanguage mode");
        expect(noWhoami.failure).toContain("whoami.exe exited with code 1");
      }
      const garbage = impl.inspectWindowsAclsTiered(
        ["C:\\a"],
        options(fakeRunner([], { full: constrainedMode, constrained: () => "0|weird" })),
      );
      expect(garbage.ok).toBe(false);
      if (!garbage.ok) expect(garbage.failure).toContain("printed an unexpected result");
    });

    it("does not fall back after a timeout or unexpected output of the full-language run", () => {
      const timeout = Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
      for (const full of [
        { status: null, stdout: "", error: timeout, signal: "SIGTERM" as const },
        { status: 0, stdout: "garbage" },
      ]) {
        const calls: Call[] = [];
        const inspection = impl.inspectWindowsAclsTiered(["C:\\a"], options(fakeRunner(calls, { full })));
        expect(inspection.ok).toBe(false);
        expect(calls.map((call) => call.executable)).toEqual([POWERSHELL]);
      }
    });

    it("refuses a path that holds a line break instead of passing it to the ConstrainedLanguage script", () => {
      const calls: Call[] = [];
      const inspection = impl.inspectWindowsAclsTiered(
        ["C:\\a\nC:\\b"],
        options(fakeRunner(calls, { full: constrainedMode, constrained: () => "0|missing\r\n1|missing" })),
      );
      expect(inspection.ok).toBe(false);
      expect(calls.some((call) => isConstrainedScript(call.args))).toBe(false);
    });
  });

  describe(`method notices (${label})`, () => {
    it("names the method and its limitation for the fallbacks only", () => {
      expect(impl.windowsAclMethodNotice("powershell")).toBeUndefined();
      const constrained = impl.windowsAclMethodNotice("constrained-powershell") ?? "";
      expect(constrained).toContain("ConstrainedLanguage");
      expect(constrained).toContain("reparse point");
      const icacls = impl.windowsAclMethodNotice("icacls") ?? "";
      expect(icacls).toContain("icacls.exe");
      expect(icacls).toContain("owner");
      expect(icacls).toContain("inside your user profile");
    });
  });
}

describe.runIf(IS_WIN)("the fallback checks against the real Windows tools (Windows)", { timeout: 120_000 }, () => {
  const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
  const powershellPath = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const icaclsPath = path.join(systemRoot, "System32", "icacls.exe");
  const grant = (target: string, ...args: string[]): void => {
    expect(spawnSync(icaclsPath, [target, ...args], { shell: false, windowsHide: true }).status, args.join(" ")).toBe(0);
  };
  type Runner = NonNullable<Parameters<typeof windowsAcl.inspectWindowsAclsTiered>[1]["run"]>;
  const realRun: Runner = (executable, args, runOptions) => {
    const result = spawnSync(executable, [...args], {
      cwd: runOptions.cwd,
      env: runOptions.env,
      encoding: "latin1",
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: runOptions.timeoutMs,
      maxBuffer: runOptions.maxOutputBytes,
    });
    return { status: result.status, stdout: result.stdout ?? "", error: result.error, signal: result.signal };
  };
  /** Every PowerShell run starts in ConstrainedLanguage (what AppLocker / WDAC script enforcement does). */
  const constrainedRun: Runner = (executable, args, runOptions) =>
    executable === powershellPath
      ? realRun(executable, [...args.slice(0, -1), `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${String(args.at(-1))}`], runOptions)
      : realRun(executable, args, runOptions);
  /** PowerShell is blocked: it cannot even start. */
  const blockedRun: Runner = (executable, args, runOptions) =>
    executable === powershellPath
      ? { status: null, stdout: "", error: Object.assign(new Error("spawnSync powershell.exe EACCES"), { code: "EACCES" }) }
      : realRun(executable, args, runOptions);

  let base: string;
  beforeAll(() => {
    base = mkdtempSync(path.join(os.tmpdir(), "causoryn-acl-fallback-"));
  });
  afterAll(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe("ConstrainedLanguage (tier 2)", () => {
    const options = (narrowing: "predict" | "apply" = "predict") => ({ powershellPath, run: constrainedRun, narrowing });

    it("accepts a private directory and refuses one that gives Authenticated Users Modify", () => {
      const privateDir = path.join(base, "t2-private");
      const openDir = path.join(base, "t2-open");
      mkdirSync(privateDir);
      makeOwnerOnlyDirectory(privateDir);
      mkdirSync(openDir);
      grant(openDir, "/grant", "*S-1-5-11:(OI)(CI)M");
      const inspection = windowsAcl.inspectWindowsAclsTiered(
        [{ path: privateDir, narrow: true }, openDir, path.join(base, "t2-absent")],
        options(),
      );
      expect(inspection.ok, inspection.ok ? "" : inspection.failure).toBe(true);
      if (!inspection.ok) return;
      expect(inspection.method).toBe("constrained-powershell");
      expect(inspection.results[0]).toEqual({ state: "private" });
      expect(inspection.results[1]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(inspection.results[1])).toContain("S-1-5-11 (Authenticated Users)");
      expect(inspection.results[2]).toEqual({ state: "missing" });
    });

    it("narrows an owned directory others may read with icacls, after the gate, and then accepts it", () => {
      const shared = path.join(base, "t2-shared");
      mkdirSync(shared);
      grant(shared, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
      const owned = path.join(shared, "owned");
      const explicit = path.join(shared, "explicit");
      mkdirSync(owned);
      mkdirSync(explicit);
      // An entry set on the directory itself (not inherited) is removed too, as the full check replaces the DACL.
      grant(explicit, "/grant", "*S-1-5-32-545:(OI)(CI)R");
      const graph = path.join(owned, "graph.sqlite");
      writeFileSync(graph, "x");
      const targets = [
        { path: owned, narrow: true },
        { path: explicit, narrow: true },
        { path: graph, rule: "owner-only" as const },
      ];
      const before = readWindowsSddl(owned).sddl;
      expect(windowsAcl.inspectWindowsAclsTiered(targets, options())).toEqual({
        ok: true,
        method: "constrained-powershell",
        results: [{ state: "needs-narrowing" }, { state: "needs-narrowing" }, { state: "private" }],
      });
      expect(readWindowsSddl(owned).sddl).toBe(before);

      // Another path fails the no-write rule: nothing is narrowed.
      const open = path.join(base, "t2-open-gate");
      mkdirSync(open);
      grant(open, "/grant", "*S-1-5-11:(OI)(CI)M");
      const gated = windowsAcl.inspectWindowsAclsTiered([...targets, open], options("apply"));
      expect(gated.ok && gated.results[0]).toMatchObject({ state: "refused" });
      expect(readWindowsSddl(owned).sddl).toBe(before);

      const applied = windowsAcl.inspectWindowsAclsTiered(targets, options("apply"));
      expect(applied).toEqual({
        ok: true,
        method: "constrained-powershell",
        results: [{ state: "private", narrowed: true }, { state: "private", narrowed: true }, { state: "private" }],
      });
      for (const dir of [owned, explicit]) {
        const sddl = readWindowsSddl(dir);
        expect(isOwnerOnlyDirectoryDacl(sddl), sddl.sddl).toBe(true);
      }
      expect(readWindowsSddl(graph).aces.some((ace) => ace.endsWith(";;;BU"))).toBe(false);
    });

    it("creates missing directories with Node, narrows each at once, and accepts them owner-only", () => {
      const parent = path.join(base, "t2-parent");
      mkdirSync(parent);
      makeOwnerOnlyDirectory(parent);
      const created = path.join(parent, "new");
      const inner = path.join(created, "inner");
      const result = windowsAcl.inspectWindowsAclsTiered(
        [{ path: parent, rule: "parent" }, { path: created, create: true }, { path: inner, create: true }],
        options("apply"),
      );
      expect(result).toEqual({
        ok: true,
        method: "constrained-powershell",
        results: [{ state: "private" }, { state: "private", created: true }, { state: "private", created: true }],
      });
      for (const dir of [created, inner]) expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(dir)), dir).toBe(true);
    });

    it("refuses to narrow a reparse point (it cannot read the tag) and leaves it as it was", () => {
      const target = path.join(base, "t2-junction-target");
      mkdirSync(target);
      grant(target, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
      const junction = path.join(base, "t2-junction");
      symlinkSync(target, junction, "junction");
      // The junction's own descriptor must need narrowing too (/L applies the grant to the link itself).
      grant(junction, "/grant", "*S-1-5-32-545:(RX)", "/L");
      const before = readWindowsSddl(target).sddl;
      const result = windowsAcl.inspectWindowsAclsTiered([{ path: junction, narrow: true }], options("apply"));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.results[0]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(result.results[0])).toMatch(/reparse point|link or junction/);
      expect(readWindowsSddl(target).sddl).toBe(before);
    });

    it("falls back to the check without PowerShell when the ConstrainedLanguage script cannot run either", () => {
      const anchor = path.join(base, "t2-to-t3-profile");
      mkdirSync(anchor);
      const dir = path.join(anchor, "data");
      mkdirSync(dir);
      makeOwnerOnlyDirectory(dir);
      // The first run reports ConstrainedLanguage; the second one (the Get-Acl script) exits 1 with no output.
      const run: Runner = (executable, args, runOptions) =>
        executable === powershellPath && args.at(-1) === windowsAcl.WINDOWS_ACL_CONSTRAINED_SCRIPT
          ? { status: 1, stdout: "" }
          : constrainedRun(executable, args, runOptions);
      const inspection = windowsAcl.inspectWindowsAclsTiered([dir], { powershellPath, run, profileDir: anchor });
      expect(inspection).toEqual({ ok: true, method: "icacls", results: [{ state: "private" }] });
    });

    it("measures a ConstrainedLanguage read of a few paths with the minimal environment", () => {
      const paths = Array.from({ length: 6 }, (_, i) => path.join(base, `t2-time-${String(i)}`));
      for (const dir of paths) mkdirSync(dir);
      const started = process.hrtime.bigint();
      const inspection = windowsAcl.inspectWindowsAclsTiered(paths, options());
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      expect(inspection.ok).toBe(true);
      // Two PowerShell runs (the full-language one stops at its first line) and whoami; generous bound for CI.
      expect(elapsedMs).toBeLessThan(15_000);
    });
  });

  describe("without PowerShell (tier 3)", () => {
    it("accepts and narrows a directory inside the profile, refuses one outside it, and leaves no scratch behind", () => {
      const anchor = path.join(base, "t3-profile");
      mkdirSync(anchor);
      const shared = path.join(anchor, "shared");
      mkdirSync(shared);
      grant(shared, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
      const owned = path.join(shared, "owned");
      mkdirSync(owned);
      const graph = path.join(owned, "graph.sqlite");
      writeFileSync(graph, "x");
      const options = (narrowing: "predict" | "apply") => ({ powershellPath, run: blockedRun, profileDir: anchor, narrowing });
      const targets = [
        { path: shared, rule: "no-write" as const },
        { path: owned, narrow: true },
        { path: graph, rule: "owner-only" as const },
      ];
      const before = readWindowsSddl(owned).sddl;
      expect(windowsAcl.inspectWindowsAclsTiered(targets, options("predict"))).toEqual({
        ok: true,
        method: "icacls",
        results: [{ state: "private" }, { state: "needs-narrowing" }, { state: "private" }],
      });
      expect(readWindowsSddl(owned).sddl).toBe(before);
      expect(windowsAcl.inspectWindowsAclsTiered(targets, options("apply"))).toEqual({
        ok: true,
        method: "icacls",
        results: [{ state: "private" }, { state: "private", narrowed: true }, { state: "private" }],
      });
      expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(owned))).toBe(true);

      const outside = path.join(base, "t3-outside");
      mkdirSync(outside);
      makeOwnerOnlyDirectory(outside);
      const inside = path.join(anchor, "inside");
      mkdirSync(inside);
      grant(inside, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
      const insideBefore = readWindowsSddl(inside).sddl;
      const refused = windowsAcl.inspectWindowsAclsTiered([outside, { path: inside, narrow: true }], options("apply"));
      expect(refused.ok).toBe(true);
      if (!refused.ok) return;
      expect(refused.results[0]).toMatchObject({ state: "refused", outsideProfile: true });
      expect(JSON.stringify(refused.results[0])).toContain("does not resolve inside your user profile");
      // The gate failed: the owned directory inside the profile was left as it was.
      expect(refused.results[1]).toMatchObject({ state: "refused" });
      expect(readWindowsSddl(inside).sddl).toBe(insideBefore);
      expect(readdirSync(anchor).filter((name) => name.startsWith(".causoryn-acl-"))).toEqual([]);
    });

    it("creates missing directories inside the profile owner-only, the profile itself passing the parent rule", () => {
      const anchor = path.join(base, "t3-create-profile");
      mkdirSync(anchor);
      makeOwnerOnlyDirectory(anchor);
      const created = path.join(anchor, ".causoryn");
      const workspaces = path.join(created, "workspaces");
      const result = windowsAcl.inspectWindowsAclsTiered(
        [{ path: anchor, rule: "parent" }, { path: created, create: true }, { path: workspaces, create: true }],
        { powershellPath, run: blockedRun, profileDir: anchor, narrowing: "apply" },
      );
      expect(result).toEqual({
        ok: true,
        method: "icacls",
        results: [{ state: "private" }, { state: "private", created: true }, { state: "private", created: true }],
      });
      for (const dir of [created, workspaces]) expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(dir)), dir).toBe(true);
    });

    it("refuses a path whose folder below the profile lets another account write or delete entries in it", () => {
      const anchor = path.join(base, "t3-ancestor-profile");
      mkdirSync(anchor);
      // Delete subfolders and files, then Add subdirectory: set on the folder itself (not inherited by the data below it).
      for (const [name, right] of [
        ["delete-child", "(DC)"],
        ["add-subdirectory", "(AD)"],
      ] as const) {
        const middle = path.join(anchor, name);
        mkdirSync(middle);
        grant(middle, "/grant", `*S-1-5-32-545:${right}`);
        const data = path.join(middle, "data");
        mkdirSync(data);
        makeOwnerOnlyDirectory(data);
        const owned = path.join(data, "owned");
        mkdirSync(owned);
        grant(owned, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
        const before = readWindowsSddl(owned).sddl;
        // The full check reads the owner and accepts the data directory itself.
        expect(windowsAcl.inspectWindowsAclsTiered([data], { powershellPath })).toEqual({
          ok: true,
          method: "powershell",
          results: [{ state: "private" }],
        });
        for (const narrowing of ["predict", "apply"] as const) {
          const inspection = windowsAcl.inspectWindowsAclsTiered([data, { path: owned, narrow: true }], {
            powershellPath,
            run: blockedRun,
            profileDir: anchor,
            narrowing,
          });
          expect(inspection.ok, name).toBe(true);
          if (!inspection.ok) continue;
          expect(inspection.method).toBe("icacls");
          for (const result of inspection.results) {
            expect(result, `${name} ${narrowing}`).toMatchObject({ state: "refused" });
            expect(JSON.stringify(result)).toContain("S-1-5-32-545 (Users)");
          }
          // The refusal names the folder by its real path: on a GitHub runner tmpdir() is an 8.3 short
          // name (RUNNER~1), which the check expands like every other path.
          expect(JSON.stringify(inspection.results[0])).toContain(realpathSync.native(middle).replace(/\\/g, "\\\\"));
        }
        // Nothing was narrowed.
        expect(readWindowsSddl(owned).sddl, name).toBe(before);
      }
    });

    it("gives the owner it cannot read nothing: an OWNER RIGHTS entry is judged as another account's", () => {
      const anchor = path.join(base, "t3-owner-rights-profile");
      mkdirSync(anchor);
      const dir = path.join(anchor, "data");
      mkdirSync(dir);
      makeOwnerOnlyDirectory(dir);
      grant(dir, "/grant", "*S-1-3-4:(OI)(CI)M");
      // The full check reads the owner (the current user or Administrators), whom OWNER RIGHTS then names.
      expect(windowsAcl.inspectWindowsAclsTiered([dir], { powershellPath })).toEqual({
        ok: true,
        method: "powershell",
        results: [{ state: "private" }],
      });
      const inspection = windowsAcl.inspectWindowsAclsTiered([dir], { powershellPath, run: blockedRun, profileDir: anchor });
      expect(inspection.ok).toBe(true);
      if (!inspection.ok) return;
      expect(inspection.method).toBe("icacls");
      expect(inspection.results[0]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(inspection.results[0])).toContain("S-1-3-4 (OWNER RIGHTS)");
    });

    it("writes nothing for a caller that may not write (doctor): no scratch folder, the method and why it stopped", () => {
      const anchor = path.join(base, "t3-read-only-profile");
      mkdirSync(anchor);
      const dir = path.join(anchor, "data");
      mkdirSync(dir);
      const outside = path.join(base, "t3-read-only-outside");
      mkdirSync(outside);
      const options = { powershellPath, run: blockedRun, profileDir: anchor, icaclsScratch: false };
      const inspection = windowsAcl.inspectWindowsAclsTiered([dir], options);
      expect(inspection.ok).toBe(false);
      if (!inspection.ok) {
        expect(inspection.method).toBe("icacls");
        expect(inspection.failure).toContain("temporary private folder");
      }
      expect(readdirSync(anchor)).toEqual(["data"]);
      // A path outside the profile needs no read: its verdict is known without writing anything.
      expect(windowsAcl.inspectWindowsAclsTiered([outside], options)).toMatchObject({
        ok: true,
        method: "icacls",
        results: [{ state: "refused", outsideProfile: true }],
      });
    });

    it("fails closed with an explicit reason when whoami.exe cannot run either", () => {
      const anchor = path.join(base, "t3-no-whoami");
      mkdirSync(anchor);
      const whoamiPath = path.join(base, "no-such-whoami.exe");
      const inspection = windowsAcl.inspectWindowsAclsTiered([anchor], {
        powershellPath,
        run: blockedRun,
        profileDir: anchor,
        whoamiPath,
      });
      expect(inspection.ok).toBe(false);
      if (!inspection.ok) {
        expect(inspection.failure).toContain("Windows PowerShell could not be started (EACCES)");
        expect(inspection.failure).toContain("whoami.exe could not be started");
      }
      expect(existsSync(path.join(anchor, "x"))).toBe(false);
    });

    it("anchors the profile on the account's profile directory, not on USERPROFILE", () => {
      const saved = process.env["USERPROFILE"];
      try {
        process.env["USERPROFILE"] = path.join(base, "spoofed-profile");
        expect(os.homedir()).toBe(path.join(base, "spoofed-profile"));
        expect(windowsAcl.defaultWindowsProfileDir()).toBe(os.userInfo().homedir);
        expect(windowsAcl.defaultWindowsProfileDir()).not.toBe(path.join(base, "spoofed-profile"));
      } finally {
        if (saved === undefined) delete process.env["USERPROFILE"];
        else process.env["USERPROFILE"] = saved;
      }
    });
  });
});

/**
 * Tiers 2 and 3 create a missing directory with mkdirSync and narrow it with icacls afterwards, so
 * until then it carries what its parent passes on: an account that may write it could open a
 * handle in that window and keep its access after the narrowing. Their gate therefore also counts
 * the parent's inheritable entries (tier 1 creates the directory owner-only from the start).
 */
describe("fallback gate: what the parent passes on to a directory created in it", () => {
  const me = "S-1-5-21-1-2-3-1001";
  const principal = { userSid: me };
  // A data drive's root: Authenticated Users may create folders in it and modify what they create.
  const driveRoot = "O:SYG:SYD:(A;OICIIO;SDGXGWGR;;;AU)(A;;0x1301bf;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
  // A user profile: only the user, SYSTEM and Administrators; another group may read.
  const profile = `O:${me}G:${me}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${me})(A;OICI;0x1200a9;;;S-1-5-32-545)`;

  for (const [label, impl] of [["@causoryn/workspace/security", windowsAcl]] as const) {
    it(`${label}: tier 1 accepts a drive root as the parent; the fallback gate refuses it`, () => {
      expect(impl.evaluateWindowsDataPathSddl(driveRoot, principal, "parent", { volumeRoot: true }).ok).toBe(true);
      const fallback = impl.evaluateWindowsDataPathSddl(driveRoot, principal, "parent", { volumeRoot: true, inheritedByNewEntries: true });
      expect(fallback.ok).toBe(false);
      expect(fallback.ok ? "" : fallback.reason).toContain("S-1-5-11 (Authenticated Users)");
      expect(fallback.ok ? "" : fallback.reason).toContain("passes on");
    });

    it(`${label}: the fallback gate accepts a profile whose inheritable entries let other accounts only read`, () => {
      expect(impl.evaluateWindowsDataPathSddl(profile, principal, "parent", { inheritedByNewEntries: true }).ok).toBe(true);
    });

    it(`${label}: the fallback gate refuses an inheritable write entry even when it also applies to the parent itself`, () => {
      const parent = `O:${me}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${me})(A;CI;0x100116;;;S-1-5-32-545)`;
      expect(impl.evaluateWindowsDataPathSddl(parent, principal, "parent", { inheritedByNewEntries: true }).ok).toBe(false);
    });
  }
});
