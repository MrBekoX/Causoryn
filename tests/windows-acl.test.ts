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
import { isOwnerOnlyDirectoryDacl, readWindowsSddl } from "./helpers/windows-sddl.js";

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

  describe(`owner-only rule: Causoryn's own directories and index files (${label})`, () => {
    const ownerOnly = (sddl: string, options?: { ignoreInherited?: boolean }) =>
      impl.evaluateWindowsDataPathSddl(sddl, PRINCIPAL, "owner-only", options);
    const expectOwnerOnlyRefused = (sddl: string, ...fragments: string[]): void => {
      const verdict = ownerOnly(sddl);
      expect(verdict.ok, sddl).toBe(false);
      for (const fragment of fragments) expect(verdict.ok ? "" : verdict.reason).toContain(fragment);
    };

    it("refuses a directory that inherits Read & Execute for another group (measured sandbox-group shape); no-write accepts it", () => {
      const sddl = `O:${ME}G:${ME}D:AI(A;OICIID;0x1200a9;;;${SANDBOX_GROUP})${PRIVATE_ACES}`;
      expect(evaluate(sddl)).toEqual({ ok: true });
      expect(impl.evaluateWindowsDataPathSddl(sddl, PRINCIPAL, "no-write")).toEqual({ ok: true });
      expectOwnerOnlyRefused(sddl, SANDBOX_GROUP, "read it", "0x1200a9");
    });

    it("refuses a database file with its own read entry for Everyone", () => {
      expectOwnerOnlyRefused(`O:${ME}G:${ME}D:AI(A;;FR;;;WD)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`, "S-1-1-0 (Everyone)");
    });

    it("accepts the DACL the server sets (protected, full control for the current user, SYSTEM and Administrators)", () => {
      expect(ownerOnly(`O:${ME}G:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`)).toEqual({ ok: true });
      expect(ownerOnly(`O:${ME}G:${ME}D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`)).toEqual({ ok: true });
    });

    it("refuses every read-capable right (FILE_READ_DATA, GENERIC_READ and the rights that contain them)", () => {
      for (const rights of ["FR", "GR", "CC", "0x1", "0x80000000", "0x120089", "0x1200a9", "FA", "GA", "0x2000000"]) {
        const verdict = ownerOnly(`O:${ME}D:AI${PRIVATE_ACES}(A;;${rights};;;BU)`);
        expect(verdict.ok, rights).toBe(false);
        expect(verdict.ok ? "" : verdict.reason, rights).toContain("S-1-5-32-545 (Users)");
      }
    });

    it("accepts rights that do not reveal the contents (attributes, extended attributes, READ_CONTROL, SYNCHRONIZE, execute/traverse)", () => {
      for (const rights of ["FX", "RC", "GX", "0x80", "0x8", "0x100000", "0x20", "0x1200a0", "0x20088"]) {
        expect(ownerOnly(`O:${ME}D:AI${PRIVATE_ACES}(A;;${rights};;;BU)`), rights).toEqual({ ok: true });
      }
    });

    it("applies to inherit-only entries, but not to CREATOR OWNER inherit-only or OWNER RIGHTS entries", () => {
      expectOwnerOnlyRefused(`O:${ME}D:AI${PRIVATE_ACES}(A;OICIIO;FR;;;BU)`, "S-1-5-32-545 (Users)", "new entries");
      expect(ownerOnly(`O:${ME}D:AI${PRIVATE_ACES}(A;OICIIO;GA;;;CO)(A;;FR;;;OW)`)).toEqual({ ok: true });
    });

    it("can judge a file without its inherited entries (they are replaced when its directory is narrowed)", () => {
      const inherited = `O:${ME}D:AI(A;ID;0x1200a9;;;${SANDBOX_GROUP})(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`;
      expect(ownerOnly(inherited).ok).toBe(false);
      expect(ownerOnly(inherited, { ignoreInherited: true })).toEqual({ ok: true });
      const explicit = `O:${ME}D:AI(A;;FR;;;WD)(A;ID;0x1200a9;;;${SANDBOX_GROUP})(A;ID;FA;;;SY)`;
      expect(ownerOnly(explicit, { ignoreInherited: true }).ok).toBe(false);
      // Inherited write access is never ignored by the no-write rule.
      expect(evaluate(`O:${ME}D:AI(A;ID;0x1301bf;;;${SANDBOX_GROUP})${PRIVATE_ACES}`).ok).toBe(false);
    });
  });

  describe(`narrowing script (${label})`, () => {
    it("narrows by SID with a protected DACL, only after the no-write check of every path, then reads every path again", () => {
      const script = impl.WINDOWS_ACL_SCRIPT;
      expect(script).not.toContain('"');
      expect(script).toContain("$env:CAUSORYN_ACL_NARROW");
      expect(script).toContain("$trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544')");
      expect(script).toContain("SetAccessRuleProtection($true, $false)");
      expect(script).toContain("[System.Security.AccessControl.FileSystemRights]::FullControl");
      expect(script).toContain("'ContainerInherit, ObjectInherit'");
      expect(script).toContain("ReparsePoint");
      // The same bit sets as the TypeScript rules (write-capable or unknown; plus read-capable).
      expect(script).toContain(`$noWriteBits = [int64]${String((0x530d0156 | ~0xf31f01ff) >>> 0)}`);
      expect(script).toContain(`$ownerOnlyBits = [int64]${String((0x530d0156 | ~0xf31f01ff | 0x92000001) >>> 0)}`);
      const gate = script.indexOf("Test-Rule $entry.raw $noWriteBits");
      const narrowing = script.indexOf("Set-OwnerOnly $paths[$i]");
      const secondRead = script.lastIndexOf("Read-Entry $paths[$i]");
      expect(gate).toBeGreaterThan(0);
      expect(narrowing).toBeGreaterThan(gate);
      expect(secondRead).toBeGreaterThan(narrowing);
      expect(script.indexOf("if ($gate) {")).toBeLessThan(narrowing);
    });

    it("lets a created directory pass the gate through inherited entries only, and narrows it only while it holds nothing unexpected", () => {
      const script = impl.WINDOWS_ACL_SCRIPT;
      expect(script).toContain("$env:CAUSORYN_ACL_CREATED");
      // Inherited entries are skipped only when asked, after the ACE type checks (an unparsed type still fails).
      expect(script).toContain("if ($skipInherited -and ([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::Inherited) -ne 0) { continue }");
      expect(script.indexOf("$skipInherited -and")).toBeGreaterThan(script.indexOf("$ace.IsCallback"));
      expect(script).toContain("Test-Rule $entry.raw $noWriteBits $true");
      // The emptiness check comes right before and right after the new DACL is written (case-sensitive names).
      expect(script).toContain("-cnotcontains");
      // Windows PowerShell 5.1 throws on -band with a byte enum such as AceFlags: always through [int].
      expect(script).not.toMatch(/\(\$ace\.AceFlags -band/);
      const narrowing = script.indexOf("Set-OwnerOnly $paths[$i]");
      const before = script.indexOf("Test-OnlyEntries $paths[$i] $created[$i]");
      const after = script.lastIndexOf("Test-OnlyEntries $paths[$i] $created[$i]");
      expect(before).toBeGreaterThan(script.indexOf("if ($gate) {"));
      expect(before).toBeLessThan(narrowing);
      expect(after).toBeGreaterThan(narrowing);
      expect(script.indexOf("$results[$i]['n'] = 1")).toBeGreaterThan(after);
    });
  });

  describe(`inspectWindowsAcls narrowing with an injected runner (${label})`, () => {
    const powershellPath = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const SANDBOX_RX_DIR = `O:${ME}G:${ME}D:AI(A;OICIID;0x1200a9;;;${SANDBOX_GROUP})${PRIVATE_ACES}`;
    const SANDBOX_RX_FILE = `O:${ME}G:${ME}D:AI(A;ID;0x1200a9;;;${SANDBOX_GROUP})(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`;
    const EXPLICIT_READ_FILE = `O:${ME}G:${ME}D:AI(A;;FR;;;WD)(A;ID;0x1200a9;;;${SANDBOX_GROUP})(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`;
    const NARROWED_DIR = `O:${ME}G:${ME}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${ME})`;
    const PRIVATE_FILE = `O:${ME}G:${ME}D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`;
    const EXPLICIT_READ_AFTER = `O:${ME}G:${ME}D:AI(A;;FR;;;WD)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})`;
    const AU_MODIFY_DIR = `O:${ME}G:${ME}D:AI(A;OICIID;0x1301bf;;;AU)${PRIVATE_ACES}`;
    const targets = [
      "C:\\data",
      { path: "C:\\data\\workspaces", narrow: true },
      { path: "C:\\data\\workspaces\\app-aaaaaaaaaaaa", narrow: true },
      { path: "C:\\data\\workspaces\\app-aaaaaaaaaaaa\\graph.sqlite", rule: "owner-only" as const },
      { path: "C:\\data\\workspaces\\app-aaaaaaaaaaaa\\graph.sqlite-wal", rule: "owner-only" as const },
    ];
    const output = (results: unknown[], g = 1): string => JSON.stringify({ v: 1, user: ME, userToken: `O:${ME}`, g, results });
    const runner = (stdout: string, seen: Array<NodeJS.ProcessEnv> = []) => (
      _executable: string,
      _args: readonly string[],
      options: { readonly env: NodeJS.ProcessEnv },
    ) => {
      seen.push(options.env);
      return { status: 0, stdout };
    };

    it("predicts by default: changes nothing, reports the directories to narrow, and judges their files without inherited entries", () => {
      const seen: NodeJS.ProcessEnv[] = [];
      const inspection = impl.inspectWindowsAcls(targets, {
        powershellPath,
        run: runner(
          output([{ s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_FILE }, { s: EXPLICIT_READ_FILE }]),
          seen,
        ),
      });
      expect(JSON.parse(String(seen[0]?.["CAUSORYN_ACL_NARROW"]))).toEqual([]);
      expect(inspection.ok).toBe(true);
      if (!inspection.ok) return;
      expect(inspection.results.slice(0, 4)).toEqual([
        { state: "private" },
        { state: "needs-narrowing" },
        { state: "needs-narrowing" },
        { state: "private" },
      ]);
      expect(inspection.results[4]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(inspection.results[4])).toContain("S-1-1-0 (Everyone)");
    });

    it("applies: asks the script to narrow the owned directories and judges the second read", () => {
      const seen: NodeJS.ProcessEnv[] = [];
      const inspection = impl.inspectWindowsAcls(targets, {
        powershellPath,
        narrowing: "apply",
        run: runner(
          output([
            { s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR },
            { s: SANDBOX_RX_DIR, n: 1, r: NARROWED_DIR },
            { s: SANDBOX_RX_DIR, n: 1, r: NARROWED_DIR },
            { s: SANDBOX_RX_FILE, r: PRIVATE_FILE },
            { s: EXPLICIT_READ_FILE, r: EXPLICIT_READ_AFTER },
          ]),
          seen,
        ),
      });
      expect(JSON.parse(String(seen[0]?.["CAUSORYN_ACL_NARROW"]))).toEqual([1, 2]);
      expect(inspection.ok).toBe(true);
      if (!inspection.ok) return;
      expect(inspection.results.slice(0, 4)).toEqual([
        { state: "private" },
        { state: "private", narrowed: true },
        { state: "private", narrowed: true },
        { state: "private" },
      ]);
      expect(inspection.results[4]).toMatchObject({ state: "refused" });
      expect(JSON.stringify(inspection.results[4])).toContain("read it");
    });

    it("refuses an owned directory that was not narrowed because another path failed the no-write rule", () => {
      const inspection = impl.inspectWindowsAcls(targets, {
        powershellPath,
        narrowing: "apply",
        run: runner(
          output([{ s: AU_MODIFY_DIR }, { s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR }, { s: PRIVATE_FILE }, { e: "missing" }], 0),
        ),
      });
      expect(inspection.ok).toBe(true);
      if (!inspection.ok) return;
      expect(JSON.stringify(inspection.results[0])).toContain("S-1-5-11 (Authenticated Users)");
      expect(inspection.results[1]).toMatchObject({ state: "refused" });
      expect(inspection.results[2]).toMatchObject({ state: "refused" });
      expect(inspection.results[3]).toEqual({ state: "private" });
      expect(inspection.results[4]).toEqual({ state: "missing" });
    });

    it("refuses a directory the script could not narrow (fail closed)", () => {
      for (const [ne, reread] of [
        ["System.UnauthorizedAccessException", true],
        ["not a plain directory", false],
      ] as const) {
        const second = (sddl: string) => (reread ? { r: sddl } : {});
        const inspection = impl.inspectWindowsAcls(targets, {
          powershellPath,
          narrowing: "apply",
          run: runner(
            output([
              { s: SANDBOX_RX_DIR, ...second(SANDBOX_RX_DIR) },
              { s: SANDBOX_RX_DIR, ne, ...second(SANDBOX_RX_DIR) },
              { s: SANDBOX_RX_DIR, ...second(SANDBOX_RX_DIR) },
              { s: PRIVATE_FILE, ...second(PRIVATE_FILE) },
              { e: "missing", ...(reread ? { re: "missing" } : {}) },
            ]),
          ),
        });
        expect(inspection.ok, ne).toBe(true);
        if (!inspection.ok) continue;
        expect(inspection.results[1]).toMatchObject({ state: "refused" });
        expect(JSON.stringify(inspection.results[1])).toContain("could not be made private");
        expect(JSON.stringify(inspection.results[1])).toContain(ne);
        expect(inspection.results[2]).toMatchObject({ state: "refused" });
      }
    });

    describe("a directory this start created that inherits write access (a folder at the root of a data drive)", () => {
      /** The measured shape of a new folder at the root of a non-system drive: Authenticated Users may modify it through inherited entries. */
      const DRIVE_ROOT_CHILD = `O:${ME}G:${ME}D:AI(A;ID;FA;;;BA)(A;OICIIOID;GA;;;BA)(A;ID;FA;;;SY)(A;OICIIOID;GA;;;SY)(A;OICIID;0x1200a9;;;BU)(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)`;
      const EXPLICIT_AU_WRITE = `O:${ME}G:${ME}D:AI(A;OICI;0x1301bf;;;AU)${PRIVATE_ACES}`;
      const OTHER_OWNER_CHILD = DRIVE_ROOT_CHILD.replace(`O:${ME}`, `O:${OTHER_USER}`);
      const created = (entries: readonly string[] = []) => ({ entries });
      const chain = [
        { path: "D:\\new", created: created(["data"]) },
        { path: "D:\\new\\data", created: created() },
      ];

      it("asks the script to narrow it, passes the names it may hold, and accepts it once narrowed", () => {
        const seen: NodeJS.ProcessEnv[] = [];
        const inspection = impl.inspectWindowsAcls(chain, {
          powershellPath,
          narrowing: "apply",
          run: runner(
            output([
              { s: DRIVE_ROOT_CHILD, n: 1, r: NARROWED_DIR },
              { s: DRIVE_ROOT_CHILD, n: 1, r: NARROWED_DIR },
            ]),
            seen,
          ),
        });
        expect(JSON.parse(String(seen[0]?.["CAUSORYN_ACL_NARROW"]))).toEqual([0, 1]);
        expect(JSON.parse(String(seen[0]?.["CAUSORYN_ACL_CREATED"]))).toEqual([
          { i: 0, n: ["data"] },
          { i: 1, n: [] },
        ]);
        expect(inspection).toEqual({
          ok: true,
          results: [
            { state: "private", narrowed: true },
            { state: "private", narrowed: true },
          ],
        });
      });

      it("refuses it when it was not narrowed (another path failed, or it was no longer empty)", () => {
        const notNarrowed = impl.inspectWindowsAcls(chain, {
          powershellPath,
          narrowing: "apply",
          run: runner(output([{ s: DRIVE_ROOT_CHILD }, { s: DRIVE_ROOT_CHILD }], 0)),
        });
        expect(notNarrowed.ok).toBe(true);
        if (!notNarrowed.ok) return;
        for (const result of notNarrowed.results) {
          expect(result).toMatchObject({ state: "refused" });
          expect(JSON.stringify(result)).toContain("S-1-5-11 (Authenticated Users)");
        }
        for (const ne of ["not empty", "not empty after narrowing"]) {
          const reread = ne === "not empty" ? {} : { r: DRIVE_ROOT_CHILD };
          const inspection = impl.inspectWindowsAcls(chain, {
            powershellPath,
            narrowing: "apply",
            run: runner(output([{ s: DRIVE_ROOT_CHILD, ne, ...reread }, { s: DRIVE_ROOT_CHILD, ...reread }])),
          });
          expect(inspection.ok, ne).toBe(true);
          if (!inspection.ok) continue;
          expect(JSON.stringify(inspection.results[0])).toContain(`could not be made private to the current user, SYSTEM and Administrators (${ne}`);
          expect(inspection.results[1]).toMatchObject({ state: "refused" });
        }
      });

      it("keeps refusing an explicit write entry, another owner, and a directory that was not created by this start", () => {
        const cases: Array<[string, string, string | { path: string; narrow?: boolean; created?: { entries: readonly string[] } }]> = [
          ["explicit entry", EXPLICIT_AU_WRITE, { path: "D:\\new", created: created() }],
          ["another owner", OTHER_OWNER_CHILD, { path: "D:\\new", created: created() }],
          ["existing owned directory", DRIVE_ROOT_CHILD, { path: "D:\\new", narrow: true }],
          ["existing user directory", DRIVE_ROOT_CHILD, "D:\\new"],
        ];
        for (const [name, sddl, target] of cases) {
          // Even when a (faulty) script reports it narrowed: the first read decides.
          const narrowable = typeof target !== "string";
          const inspection = impl.inspectWindowsAcls([target], {
            powershellPath,
            narrowing: "apply",
            run: runner(output([narrowable ? { s: sddl, n: 1, r: NARROWED_DIR } : { s: sddl }])),
          });
          expect(inspection.ok, name).toBe(true);
          if (!inspection.ok) continue;
          expect(inspection.results[0], name).toMatchObject({ state: "refused" });
        }
      });

      it("is only a server (apply) notion: doctor's prediction judges such a directory by the no-write rule", () => {
        const seen: NodeJS.ProcessEnv[] = [];
        const inspection = impl.inspectWindowsAcls(chain, {
          powershellPath,
          run: runner(output([{ s: DRIVE_ROOT_CHILD }, { s: DRIVE_ROOT_CHILD }]), seen),
        });
        expect(JSON.parse(String(seen[0]?.["CAUSORYN_ACL_CREATED"]))).toEqual([]);
        expect(inspection.ok && inspection.results.every((result) => result.state === "refused")).toBe(true);
      });
    });

    it("fails closed on a narrowing it did not ask for, a partial second read or a malformed gate", () => {
      const malformed: Array<[string, string, "apply" | "predict"]> = [
        ["narrowed in predict mode", output([{ s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR, n: 1, r: NARROWED_DIR }, { s: SANDBOX_RX_DIR }, { e: "missing" }, { e: "missing" }]), "predict"],
        ["narrowed a file", output([{ s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: PRIVATE_FILE, n: 1, r: PRIVATE_FILE }, { e: "missing", re: "missing" }]), "apply"],
        ["narrowed although the gate failed", output([{ s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR, n: 1, r: NARROWED_DIR }, { s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: PRIVATE_FILE, r: PRIVATE_FILE }, { e: "missing", re: "missing" }], 0), "apply"],
        ["partial second read", output([{ s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR, n: 1, r: NARROWED_DIR }, { s: SANDBOX_RX_DIR }, { s: PRIVATE_FILE }, { e: "missing" }]), "apply"],
        ["second read without a change", output([{ s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR, r: SANDBOX_RX_DIR }, { s: PRIVATE_FILE, r: PRIVATE_FILE }, { e: "missing", re: "missing" }]), "apply"],
        ["gate 2", output([{ s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR }, { s: PRIVATE_FILE }, { e: "missing" }], 2), "apply"],
        ["unknown key", output([{ s: SANDBOX_RX_DIR, x: 1 }, { s: SANDBOX_RX_DIR }, { s: SANDBOX_RX_DIR }, { s: PRIVATE_FILE }, { e: "missing" }]), "apply"],
      ];
      for (const [name, stdout, narrowing] of malformed) {
        const inspection = impl.inspectWindowsAcls(targets, { powershellPath, narrowing, run: runner(stdout) });
        expect(inspection.ok, name).toBe(false);
      }
    });

    it("refuses to narrow when the paths do not fit one PowerShell run", () => {
      const many = Array.from({ length: 300 }, (_, i) => `C:\\${"d".repeat(200)}\\${String(i)}`);
      const inspection = impl.inspectWindowsAcls([{ path: "C:\\data\\workspaces", narrow: true }, ...many], {
        powershellPath,
        narrowing: "apply",
        run: () => {
          throw new Error("no run expected");
        },
      });
      expect(inspection).toEqual({ ok: false, failure: "too many paths to check and narrow in one Windows PowerShell run" });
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
      // In their \\?\ form, so that .NET reads the very entry Node created (see the next test).
      expect(JSON.parse(String(call?.env["CAUSORYN_ACL_PATHS"]))).toEqual(paths.map((p) => `\\\\?\\${p}`));
      // A differently cased copy of the variable is never passed along.
      expect(Object.keys(call?.env ?? {}).filter((k) => k.toUpperCase() === "CAUSORYN_ACL_PATHS")).toEqual([
        "CAUSORYN_ACL_PATHS",
      ]);
      expect(impl.WINDOWS_ACL_SCRIPT).not.toContain('"');
      expect(impl.WINDOWS_ACL_SCRIPT).toContain("$env:CAUSORYN_ACL_PATHS");
    });

    it("passes every path in its \\\\?\\ form, so .NET neither drops a trailing dot or space nor stops at 260 characters", () => {
      calls.length = 0;
      const long = `C:\\${Array.from({ length: 30 }, () => "x".repeat(10)).join("\\")}`;
      const paths = ["C:\\data\\graph.", "C:\\data\\graph ", "C:\\data\\a\\..\\b", "C:/data/slashes", long];
      impl.inspectWindowsAcls(
        paths,
        options(runnerReturning({ status: 0, stdout: okOutput(paths.map(() => ({ e: "missing" }))) })),
      );
      expect(JSON.parse(String(calls[0]?.env["CAUSORYN_ACL_PATHS"]))).toEqual([
        "\\\\?\\C:\\data\\graph.",
        "\\\\?\\C:\\data\\graph ",
        "\\\\?\\C:\\data\\b",
        "\\\\?\\C:\\data\\slashes",
        `\\\\?\\${long}`,
      ]);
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
      const { CAUSORYN_ACL_PATHS: pathsJson, CAUSORYN_ACL_NARROW: narrowJson, CAUSORYN_ACL_CREATED: createdJson, ...rest } = env;
      expect(JSON.parse(String(pathsJson))).toEqual(["\\\\?\\C:\\a"]);
      expect(JSON.parse(String(narrowJson))).toEqual([]);
      expect(JSON.parse(String(createdJson))).toEqual([]);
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

  it("reads and narrows the entry Node created even when its name ends with a dot, never the sibling .NET would normalize it to", () => {
    const parent = path.join(base, "trailing-dot");
    mkdirSync(parent);
    const dotted = path.join(parent, "data.");
    const sibling = path.join(parent, "data");
    mkdirSync(dotted);
    mkdirSync(sibling);
    expect(spawnSync(icacls, [sibling, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { shell: false, windowsHide: true }).status).toBe(0);
    expect(spawnSync(icacls, [`\\\\?\\${dotted}`, "/grant", "*S-1-1-0:(OI)(CI)RX"], { shell: false, windowsHide: true }).status).toBe(0);
    const siblingBefore = readWindowsSddl(sibling).sddl;
    const predicted = serverCopy.inspectWindowsAcls([{ path: dotted, narrow: true }], { powershellPath });
    expect(predicted).toEqual({ ok: true, results: [{ state: "needs-narrowing" }] });
    const applied = cliCopy.inspectWindowsAcls([{ path: dotted, narrow: true }], { powershellPath, narrowing: "apply" });
    expect(applied).toEqual({ ok: true, results: [{ state: "private", narrowed: true }] });
    expect(readWindowsSddl(sibling).sddl).toBe(siblingBefore);
    expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(`\\\\?\\${dotted}`))).toBe(true);
  });

  it("reads a path longer than 260 characters", () => {
    let deep = path.join(base, "long");
    while (deep.length <= 300) deep = path.join(deep, "x".repeat(16));
    mkdirSync(deep, { recursive: true });
    expect(serverCopy.inspectWindowsAcls([deep], { powershellPath })).toEqual({ ok: true, results: [{ state: "private" }] });
  });

  it("accepts an inherit-only CREATOR OWNER entry (as on folders at a drive root) instead of failing the run", () => {
    const creatorOwner = path.join(base, "creator-owner");
    mkdirSync(creatorOwner);
    expect(
      spawnSync(icacls, [creatorOwner, "/grant", "*S-1-3-0:(OI)(CI)(IO)F"], { shell: false, windowsHide: true }).status,
    ).toBe(0);
    expect(readWindowsSddl(creatorOwner).aces).toContain("A;OICIIO;FA;;;CO");
    expect(serverCopy.inspectWindowsAcls([creatorOwner], { powershellPath })).toEqual({ ok: true, results: [{ state: "private" }] });
    expect(cliCopy.inspectWindowsAcls([creatorOwner], { powershellPath })).toEqual({ ok: true, results: [{ state: "private" }] });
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

  it("narrows a directory Causoryn owns only when told to, only after the no-write check, and keeps its owner", () => {
    const shared = path.join(base, "shared-read");
    mkdirSync(shared);
    expect(spawnSync(icacls, [shared, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { shell: false, windowsHide: true }).status).toBe(0);
    const owned = path.join(shared, "owned");
    mkdirSync(owned);
    const graph = path.join(owned, "graph.sqlite");
    const extra = path.join(owned, "extra.sqlite");
    writeFileSync(graph, "x");
    writeFileSync(extra, "x");
    expect(spawnSync(icacls, [extra, "/grant", "*S-1-1-0:(R)"], { shell: false, windowsHide: true }).status).toBe(0);
    const open = path.join(base, "open-for-narrowing");
    mkdirSync(open);
    expect(spawnSync(icacls, [open, "/grant", "*S-1-5-11:(OI)(CI)M"], { shell: false, windowsHide: true }).status).toBe(0);
    const targets = [
      { path: owned, narrow: true },
      { path: graph, rule: "owner-only" as const },
      { path: extra, rule: "owner-only" as const },
    ];
    const initial = readWindowsSddl(owned);
    expect(initial.aces.some((ace) => ace.endsWith(";;;BU"))).toBe(true);

    // predict (the default, doctor): nothing changes.
    const predicted = serverCopy.inspectWindowsAcls(targets, { powershellPath });
    expect(predicted.ok, predicted.ok ? "" : predicted.failure).toBe(true);
    if (!predicted.ok) return;
    expect(predicted.results.slice(0, 2)).toEqual([{ state: "needs-narrowing" }, { state: "private" }]);
    expect(predicted.results[2]).toMatchObject({ state: "refused" });
    expect(readWindowsSddl(owned).sddl).toBe(initial.sddl);

    // Another path fails the no-write rule: nothing is narrowed.
    const gated = cliCopy.inspectWindowsAcls([...targets, open], { powershellPath, narrowing: "apply" });
    expect(gated.ok).toBe(true);
    if (!gated.ok) return;
    expect(gated.results[0]).toMatchObject({ state: "refused" });
    expect(JSON.stringify(gated.results[3])).toContain("S-1-5-11 (Authenticated Users)");
    expect(readWindowsSddl(owned).sddl).toBe(initial.sddl);

    // apply (the server): narrowed in the same run, the file's inherited entries follow, its own entry stays.
    const applied = serverCopy.inspectWindowsAcls(targets, { powershellPath, narrowing: "apply" });
    expect(applied.ok, applied.ok ? "" : applied.failure).toBe(true);
    if (!applied.ok) return;
    expect(applied.results.slice(0, 2)).toEqual([{ state: "private", narrowed: true }, { state: "private" }]);
    expect(applied.results[2]).toMatchObject({ state: "refused" });
    expect(JSON.stringify(applied.results[2])).toContain("S-1-1-0 (Everyone)");
    const narrowed = readWindowsSddl(owned);
    expect(isOwnerOnlyDirectoryDacl(narrowed), narrowed.sddl).toBe(true);
    expect(narrowed.owner).toBe(initial.owner);
    expect(readWindowsSddl(graph).aces.every((ace) => !ace.endsWith(";;;BU"))).toBe(true);
    expect(readWindowsSddl(extra).aces).toContain("A;;FR;;;WD");

    // Already owner-only: nothing more to do.
    const again = serverCopy.inspectWindowsAcls(targets, { powershellPath, narrowing: "apply" });
    expect(again.ok && again.results.slice(0, 2)).toEqual([{ state: "private" }, { state: "private" }]);
  });

  it("narrows a directory this start created that inherits write access, only while it holds nothing unexpected", () => {
    const parent = path.join(base, "au-modify");
    mkdirSync(parent);
    expect(spawnSync(icacls, [parent, "/grant", "*S-1-5-11:(OI)(CI)M"], { shell: false, windowsHide: true }).status).toBe(0);
    const created = path.join(parent, "data");
    mkdirSync(created);
    const initial = readWindowsSddl(created);
    expect(initial.aces.some((ace) => /^A;[A-Z]*ID[A-Z]*;0x1301bf;;;AU$/.test(ace)), initial.sddl).toBe(true);
    const apply = { powershellPath, narrowing: "apply" as const };

    // Not created by this start (an existing directory Causoryn owns): refused, nothing changes.
    const existing = serverCopy.inspectWindowsAcls([{ path: created, narrow: true }], apply);
    expect(existing.ok && existing.results[0]).toMatchObject({ state: "refused" });
    expect(readWindowsSddl(created).sddl).toBe(initial.sddl);

    // Created, but holding an entry this start did not create: refused, nothing changes.
    const stray = path.join(created, "planted.txt");
    writeFileSync(stray, "x");
    const notEmpty = cliCopy.inspectWindowsAcls([{ path: created, created: { entries: ["workspaces"] } }], apply);
    expect(notEmpty.ok).toBe(true);
    expect(JSON.stringify(notEmpty.ok ? notEmpty.results[0] : undefined)).toContain("not empty");
    expect(readWindowsSddl(created).sddl).toBe(initial.sddl);
    rmSync(stray);

    // Created and holding only what this start created inside it: narrowed and accepted.
    mkdirSync(path.join(created, "workspaces"));
    const applied = serverCopy.inspectWindowsAcls([{ path: created, created: { entries: ["workspaces"] } }], apply);
    expect(applied).toEqual({ ok: true, results: [{ state: "private", narrowed: true }] });
    expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(created))).toBe(true);
    expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(path.join(created, "workspaces")))).toBe(false);
    expect(readWindowsSddl(path.join(created, "workspaces")).aces.every((ace) => !ace.endsWith(";;;AU"))).toBe(true);

    // An explicit write entry on a created directory is still refused.
    const explicit = path.join(parent, "explicit");
    mkdirSync(explicit);
    expect(spawnSync(icacls, [explicit, "/grant", "*S-1-5-11:(OI)(CI)M"], { shell: false, windowsHide: true }).status).toBe(0);
    const explicitBefore = readWindowsSddl(explicit).sddl;
    const refused = cliCopy.inspectWindowsAcls([{ path: explicit, created: { entries: [] } }], apply);
    expect(refused.ok && refused.results[0]).toMatchObject({ state: "refused" });
    expect(readWindowsSddl(explicit).sddl).toBe(explicitBefore);
  });

  it("fails closed when PowerShell does not exist at the given path", () => {
    const inspection = serverCopy.inspectWindowsAcls([base], {
      powershellPath: path.join(base, "no-such-powershell.exe"),
    });
    expect(inspection.ok).toBe(false);
  });
});
