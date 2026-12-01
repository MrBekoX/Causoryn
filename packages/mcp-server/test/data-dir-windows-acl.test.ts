import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * F41 / F48 on Windows: the data directories Causoryn uses (the base, its
 * `workspaces` directory, the workspace directory and `exports`) and the
 * database files are refused when their Windows ACL lets another account
 * write them or another account owns them, read with one Windows PowerShell
 * run per start (packages/mcp-server/src/windows-acl.ts). A PowerShell that
 * cannot run fails closed. On every platform a database file with a second
 * hard link is refused.
 *
 * The Windows cases run on Windows only and create their directories under
 * os.tmpdir(), which the vitest global setup makes private for the run
 * (tests/helpers/private-temp-root.ts).
 */

const spawned = vi.hoisted(() => ({ powershell: 0 }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = ((command: string, ...rest: unknown[]) => {
    if (String(command).toLowerCase().endsWith("powershell.exe")) spawned.powershell += 1;
    return (actual.spawnSync as (...args: unknown[]) => unknown)(command, ...rest);
  }) as typeof actual.spawnSync;
  return { ...actual, spawnSync };
});

import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isOwnerOnlyDirectoryDacl, readWindowsSddl } from "../../../tests/helpers/windows-sddl.js";
import { buildWorkspaceAutoConfig, CausorynConfigError, createCausorynContext } from "../src/index.js";
import { inspectWindowsAcls, windowsAclMethodNotice } from "@causoryn/workspace/security";
import {
  assertWindowsDataPathsPrivate,
  assertWindowsDataPathsUnchanged,
  windowsAclMethodsOf,
  windowsAclMethodWarnings,
  WindowsDataDirCreateError,
} from "../src/windows-data-acl.js";

const IS_WIN = process.platform === "win32";
const ICACLS = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");

const sandboxes: string[] = [];

afterEach(() => {
  for (const dir of sandboxes.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  readonly base: string;
}

function makeSandbox(): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), "causoryn-winacl-"));
  sandboxes.push(root);
  const home = path.join(root, "home");
  const project = path.join(root, "projects", "acl-app");
  mkdirSync(path.join(project, "src"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(project, "src", "app.ts"), "export const a = 1;\n");
  return { root, home, project, base: path.join(root, "data") };
}

function buildConfig(sandbox: Sandbox): ReturnType<typeof buildWorkspaceAutoConfig> {
  return buildWorkspaceAutoConfig({
    roots: [sandbox.project],
    autoDataDir: true,
    dataDir: sandbox.base,
    homeDir: sandbox.home,
    env: {},
    logger: () => {},
  });
}

function configError(fn: () => unknown): CausorynConfigError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CausorynConfigError);
  return thrown as CausorynConfigError;
}

/** icacls with SIDs only (independent of the system language). */
function icacls(target: string, ...args: string[]): void {
  const result = spawnSync(ICACLS, [target, ...args], { shell: false, windowsHide: true });
  expect(result.status, `icacls ${args.join(" ")}`).toBe(0);
}

describe.runIf(IS_WIN)("Windows data directory ACL (F41 / F48)", () => {
  it("accepts a private data directory and opens its database with one PowerShell run for the whole start", () => {
    const sandbox = makeSandbox();
    spawned.powershell = 0;
    const config = buildConfig(sandbox);
    const context = createCausorynContext(config, { deferAutoIndex: true, logger: () => {} });
    try {
      expect(existsSync(config.storage.dataDbPath as string)).toBe(true);
    } finally {
      context.close();
    }
    expect(spawned.powershell).toBe(1);
  });

  describe("the directories Causoryn owns are made owner-only (Windows form of chmod 0700)", () => {
    /** A folder whose ACL gives Users inherited Read & Execute (like a sandbox group on a user profile). */
    const sharedFolder = (sandbox: Sandbox): string => {
      const shared = path.join(sandbox.root, "shared");
      mkdirSync(shared);
      icacls(shared, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
      return shared;
    };
    const ownedDirs = (dbPath: string): string[] => {
      const workspace = path.dirname(dbPath);
      return [path.dirname(workspace), workspace, path.join(workspace, "exports")];
    };

    it("accepts a data directory created under a folder others may read, narrows it and what it owns, in one PowerShell run", () => {
      const sandbox = makeSandbox();
      const base = path.join(sharedFolder(sandbox), "data");
      spawned.powershell = 0;
      const config = buildConfig({ ...sandbox, base });
      const context = createCausorynContext(config, { deferAutoIndex: true, logger: () => {} });
      context.close();
      expect(spawned.powershell).toBe(1);
      const dbPath = config.storage.dataDbPath as string;
      // The base was created by this start, so it is narrowed like POSIX chmods it to 0700.
      for (const dir of [base, ...ownedDirs(dbPath)]) {
        const sddl = readWindowsSddl(dir);
        expect(isOwnerOnlyDirectoryDacl(sddl), `${dir}: ${sddl.sddl}`).toBe(true);
        // The creator's default owner: the user, or the Administrators group for an elevated administrator
        // (a GitHub runner); both are owners the rules trust.
        expect([sddl.userToken, "BA"]).toContain(sddl.owner);
      }
      expect(readWindowsSddl(dbPath).aces.some((ace) => ace.endsWith(";;;BU"))).toBe(false);
    });

    it("leaves an existing --data-dir as it is and narrows only workspaces, the workspace directory and exports", () => {
      const sandbox = makeSandbox();
      const base = path.join(sharedFolder(sandbox), "data");
      mkdirSync(base);
      const before = readWindowsSddl(base);
      const config = buildConfig({ ...sandbox, base });
      createCausorynContext(config, { deferAutoIndex: true, logger: () => {} }).close();
      expect(readWindowsSddl(base).sddl).toBe(before.sddl);
      expect(before.aces.some((ace) => ace.endsWith(";;;BU"))).toBe(true);
      for (const dir of ownedDirs(config.storage.dataDbPath as string)) {
        expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(dir)), dir).toBe(true);
      }
      // Already owner-only: the next start changes nothing and still starts.
      const again = buildConfig({ ...sandbox, base });
      expect(again.storage.dataDbPath).toBe(config.storage.dataDbPath);
    });

    it("refuses a graph.sqlite that has its own read entry for Everyone, before the database is read", () => {
      const sandbox = makeSandbox();
      const dbPath = buildConfig(sandbox).storage.dataDbPath as string;
      writeFileSync(dbPath, "");
      icacls(dbPath, "/grant", "*S-1-1-0:(R)");
      const error = configError(() => buildConfig(sandbox));
      expect(error.message).toContain("S-1-1-0 (Everyone)");
      expect(error.message).toContain("read it");
      expect(error.message).toContain(dbPath);
    });

    describe("in a folder shaped like the root of a data drive (Authenticated Users may modify it and what is created in it)", () => {
      /** Like C:\: Authenticated Users may create folders in it (no Delete) and modify what is created in it. */
      const driveRootLikeFolder = (sandbox: Sandbox): string => {
        const folder = path.join(sandbox.root, "drive-root-like");
        mkdirSync(folder);
        icacls(folder, "/grant", "*S-1-5-11:(AD)", "/grant", "*S-1-5-11:(OI)(CI)(IO)(GR,GW,GE,D)");
        return folder;
      };

      it("creates the data directory and its missing parents owner-only from the start, in the run that checks the folder, and starts (POSIX parity: mkdir 0700)", () => {
        const sandbox = makeSandbox();
        const folder = driveRootLikeFolder(sandbox);
        const base = path.join(folder, "nested", "data");
        spawned.powershell = 0;
        const config = buildConfig({ ...sandbox, base });
        createCausorynContext(config, { deferAutoIndex: true, logger: () => {} }).close();
        expect(spawned.powershell).toBe(1);
        const dbPath = config.storage.dataDbPath as string;
        for (const dir of [path.join(folder, "nested"), base, ...ownedDirs(dbPath)]) {
          const sddl = readWindowsSddl(dir);
          expect(sddl.aces.some((ace) => ace.endsWith(";;;AU")), `${dir}: ${sddl.sddl}`).toBe(false);
        }
        for (const dir of [path.join(folder, "nested"), base]) {
          const sddl = readWindowsSddl(dir);
          expect(isOwnerOnlyDirectoryDacl(sddl), `${dir}: ${sddl.sddl}`).toBe(true);
        }
        expect(readWindowsSddl(dbPath).aces.some((ace) => ace.endsWith(";;;AU"))).toBe(false);
        // The next start finds everything private and starts with one run.
        spawned.powershell = 0;
        expect(buildConfig({ ...sandbox, base }).storage.dataDbPath).toBe(dbPath);
        expect(spawned.powershell).toBe(1);
      });

      it("refuses to create a data directory in a folder that lets other accounts delete what is inside it, and creates nothing", () => {
        for (const rights of ["*S-1-5-11:(OI)(CI)F", "*S-1-5-11:(DC)", "*S-1-5-11:(DE)", "*S-1-5-11:M"]) {
          const sandbox = makeSandbox();
          const folder = path.join(sandbox.root, "shared-parent");
          mkdirSync(folder);
          icacls(folder, "/grant", rights);
          const base = path.join(folder, "data");
          const error = configError(() => buildConfig({ ...sandbox, base }));
          expect(error.message, rights).toContain("S-1-5-11 (Authenticated Users)");
          expect(error.message, rights).toContain("the folder the data directory is created in");
          expect(error.message, rights).toContain(folder);
          expect(existsSync(base), rights).toBe(false);
        }
      });

      it("refuses an existing data directory that inherits that write access, before it creates anything inside it", () => {
        const sandbox = makeSandbox();
        const base = path.join(driveRootLikeFolder(sandbox), "data");
        mkdirSync(base);
        const before = readWindowsSddl(base).sddl;
        const error = configError(() => buildConfig({ ...sandbox, base }));
        expect(error.message).toContain("S-1-5-11 (Authenticated Users)");
        expect(error.message).toContain(base);
        expect(existsSync(path.join(base, "workspaces"))).toBe(false);
        expect(readWindowsSddl(base).sddl).toBe(before);
      });

      it("refuses an existing data directory with an explicit write entry, before it creates anything inside it", () => {
        const sandbox = makeSandbox();
        const base = path.join(driveRootLikeFolder(sandbox), "data");
        mkdirSync(base);
        icacls(base, "/grant", "*S-1-5-11:(OI)(CI)M");
        const error = configError(() => buildConfig({ ...sandbox, base }));
        expect(error.message).toContain("S-1-5-11 (Authenticated Users)");
        expect(existsSync(path.join(base, "workspaces"))).toBe(false);
      });
    });

    it("checks an existing data directory and creates a new workspace directory in it owner-only in the same run (one run per start)", () => {
      const sandbox = makeSandbox();
      mkdirSync(sandbox.base);
      spawned.powershell = 0;
      const config = buildConfig(sandbox);
      expect(spawned.powershell).toBe(1);
      for (const dir of ownedDirs(config.storage.dataDbPath as string)) {
        expect(readWindowsSddl(dir).aces.every((ace) => !ace.endsWith(";;;BU"))).toBe(true);
      }
      expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(path.join(sandbox.base, "workspaces")))).toBe(true);
      spawned.powershell = 0;
      expect(buildConfig(sandbox).storage.dataDbPath).toBe(config.storage.dataDbPath);
      expect(spawned.powershell).toBe(1);
    });

    it("does not narrow a workspace directory another account may write (refused as before)", () => {
      const sandbox = makeSandbox();
      const workspace = path.dirname(buildConfig(sandbox).storage.dataDbPath as string);
      icacls(workspace, "/grant", "*S-1-5-32-545:(OI)(CI)W");
      const before = readWindowsSddl(workspace).sddl;
      const error = configError(() => buildConfig(sandbox));
      expect(error.message).toContain("S-1-5-32-545 (Users)");
      expect(readWindowsSddl(workspace).sddl).toBe(before);
    });
  });

  it("refuses a --data-dir that Authenticated Users may modify and names the SID and the path", () => {
    const sandbox = makeSandbox();
    mkdirSync(sandbox.base);
    icacls(sandbox.base, "/grant", "*S-1-5-11:(OI)(CI)M");
    const error = configError(() => buildConfig(sandbox));
    expect(error.message).toContain("S-1-5-11 (Authenticated Users)");
    expect(error.message).toContain(sandbox.base);
  });

  it("refuses a workspace data directory with an explicit write entry for another account", () => {
    const sandbox = makeSandbox();
    const workspace = path.dirname(buildConfig(sandbox).storage.dataDbPath as string);
    icacls(workspace, "/grant", "*S-1-5-32-545:(OI)(CI)W");
    const error = configError(() => buildConfig(sandbox));
    expect(error.message).toContain("S-1-5-32-545 (Users)");
    expect(error.message).toContain(workspace);
  });

  it("refuses an existing database file that Everyone may write, before the database is read", () => {
    const sandbox = makeSandbox();
    const dbPath = buildConfig(sandbox).storage.dataDbPath as string;
    writeFileSync(dbPath, "");
    icacls(dbPath, "/grant", "*S-1-1-0:M");
    const error = configError(() => buildConfig(sandbox));
    expect(error.message).toContain("S-1-1-0 (Everyone)");
    expect(error.message).toContain(dbPath);
  });

  it("refuses a legacy per-client database (or its side file) that Everyone may write, before the migration reads it", () => {
    const sandbox = makeSandbox();
    const workspace = path.dirname(buildConfig(sandbox).storage.dataDbPath as string);
    const legacy = path.join(workspace, "graph-codex.sqlite");
    writeFileSync(legacy, "");
    icacls(legacy, "/grant", "*S-1-1-0:M");
    const error = configError(() => buildConfig(sandbox));
    expect(error.message).toContain("S-1-1-0 (Everyone)");
    expect(error.message).toContain(legacy);

    rmSync(legacy, { force: true });
    writeFileSync(legacy, "");
    const legacyWal = `${legacy}-wal`;
    writeFileSync(legacyWal, "");
    icacls(legacyWal, "/grant", "*S-1-1-0:M");
    const sideError = configError(() => buildConfig(sandbox));
    expect(sideError.message).toContain(legacyWal);
  });

  it("refuses a declared storage.dataDbPath whose directory others may write", () => {
    const sandbox = makeSandbox();
    const dataDir = path.join(sandbox.root, "declared");
    mkdirSync(dataDir);
    icacls(dataDir, "/grant", "*S-1-5-11:(OI)(CI)M");
    const error = configError(() =>
      createCausorynContext(
        {
          workspaceId: "ws_acl",
          allowRoots: [sandbox.project],
          autoIndex: false,
          storage: { dataDbPath: path.join(dataDir, "graph.sqlite") },
        },
        { logger: () => {} },
      ),
    );
    expect(error.message).toContain("S-1-5-11 (Authenticated Users)");
    expect(error.message).toContain(dataDir);
    expect(existsSync(path.join(dataDir, "graph.sqlite"))).toBe(false);
  });

  it("checks a declared storage.dataDbPath and wiki.dataDbPath in one PowerShell run and opens a private one", () => {
    const sandbox = makeSandbox();
    const dataDir = path.join(sandbox.root, "declared-private");
    mkdirSync(dataDir);
    spawned.powershell = 0;
    const dbPath = path.join(dataDir, "graph.sqlite");
    const context = createCausorynContext(
      {
        workspaceId: "ws_acl",
        allowRoots: [sandbox.project],
        autoIndex: false,
        storage: { dataDbPath: dbPath },
        wiki: { dataDbPath: dbPath },
      },
      { logger: () => {} },
    );
    context.close();
    expect(spawned.powershell).toBe(1);
  });

  it("refuses a data directory with a path component ending in a dot or a space before anything is created", () => {
    const sandbox = makeSandbox();
    for (const name of ["data.", "data "]) {
      const base = path.join(sandbox.root, "parent", name, "inner");
      const error = configError(() => buildConfig({ ...sandbox, base }));
      expect(error.message).toContain("ends with a dot or a space");
      expect(error.message).toContain(base);
      expect(existsSync(path.join(sandbox.root, "parent"))).toBe(false);
    }
  });

  it("refuses a junction as the data directory", () => {
    const sandbox = makeSandbox();
    const target = path.join(sandbox.root, "real-data");
    mkdirSync(target);
    symlinkSync(target, sandbox.base, "junction");
    const error = configError(() => buildConfig(sandbox));
    expect(error.message).toMatch(/symbolic link/);
  });

  it("fails closed when Windows PowerShell cannot be started", () => {
    const sandbox = makeSandbox();
    const saved = process.env["SystemRoot"];
    process.env["SystemRoot"] = path.join(sandbox.root, "no-windows");
    try {
      const error = configError(() => buildConfig(sandbox));
      expect(error.message).toContain("could not be checked");
      expect(error.message).toContain("fail closed");
    } finally {
      process.env["SystemRoot"] = saved;
    }
  });
});

describe("assertWindowsDataPathsPrivate result handling (every platform, injected ACL reader)", () => {
  const setup = (): { dir: string; file: string } => {
    const sandbox = makeSandbox();
    const dir = path.join(sandbox.root, "checked");
    mkdirSync(dir);
    const file = path.join(dir, "graph.sqlite");
    writeFileSync(file, "");
    return { dir, file };
  };
  const targets = (dir: string, file: string) => [
    { path: dir, subject: "the data directory", optional: false },
    { path: file, subject: "the workspace database file", optional: true },
  ];

  it("accepts private paths and refuses a refused one with its reason and path", () => {
    const { dir, file } = setup();
    expect(() =>
      assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: (paths) => ({ ok: true, results: paths.map(() => ({ state: "private" as const })) }),
      }),
    ).not.toThrow();
    const error = configError(() =>
      assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: (paths) => ({
          ok: true,
          results: paths.map((p) =>
            p === file ? { state: "refused" as const, reason: "its DACL lets S-1-1-0 (Everyone) write" } : { state: "private" as const },
          ),
        }),
      }),
    );
    expect(error.message).toContain("S-1-1-0 (Everyone)");
    expect(error.message).toContain(file);
  });

  it("refuses an existing optional file that the ACL reader reports as missing (fail closed)", () => {
    const { dir, file } = setup();
    const error = configError(() =>
      assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: (paths) => ({
          ok: true,
          results: paths.map((p) => (p === file ? { state: "missing" as const } : { state: "private" as const })),
        }),
      }),
    );
    expect(error.message).toContain(file);
    expect(error.message).toContain("fail closed");
  });

  it("passes each target's rule and narrowing to the ACL reader and asks for owner-only advice on an owner-only refusal", () => {
    const { dir, file } = setup();
    const seen: unknown[] = [];
    const error = configError(() =>
      assertWindowsDataPathsPrivate(
        [
          { path: dir, subject: "the data directory", optional: false, rule: "owner-only", narrow: true },
          { path: file, subject: "the workspace database file", optional: true, rule: "owner-only" },
        ],
        {
          inspect: (paths, targets) => {
            seen.push(...targets);
            return {
              ok: true,
              results: paths.map((p) =>
                p === file
                  ? { state: "refused" as const, reason: "its DACL lets S-1-1-0 (Everyone) read it (access mask 0x120089)" }
                  : { state: "private" as const, narrowed: true as const },
              ),
            };
          },
        },
      ),
    );
    expect(seen).toEqual([
      { path: dir, rule: "owner-only", narrow: true },
      { path: file, rule: "owner-only", narrow: false },
    ]);
    expect(error.message).toContain("S-1-1-0 (Everyone)");
    expect(error.message).toContain("only your account, SYSTEM and Administrators can read or write it");
    expect(error.message).toContain(file);
  });

  describe("the method a locked-down machine needed (tiers 2 and 3)", () => {
    it("records the fallback method of the run with what it verified, and keeps it for paths covered later", () => {
      const { dir, file } = setup();
      const constrained = assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: (paths) => ({ ok: true, method: "constrained-powershell", results: paths.map(() => ({ state: "private" as const })) }),
      });
      expect(windowsAclMethodsOf(constrained)).toEqual(["constrained-powershell"]);
      expect(windowsAclMethodWarnings(constrained)).toEqual([windowsAclMethodNotice("constrained-powershell")]);
      // A later check of the same paths reads nothing again and keeps the method of the run that verified them.
      const later = assertWindowsDataPathsPrivate(targets(dir, file), {
        preverified: constrained,
        inspect: () => {
          throw new Error("covered paths are not read again");
        },
      });
      expect(windowsAclMethodWarnings(later)).toEqual([windowsAclMethodNotice("constrained-powershell")]);
      const icacls = assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: (paths) => ({ ok: true, method: "icacls", results: paths.map(() => ({ state: "private" as const })) }),
      });
      expect(windowsAclMethodWarnings(icacls)).toEqual([windowsAclMethodNotice("icacls")]);
    });

    it("has no warning for the full check (an injected reader without a method counts as the full check)", () => {
      const { dir, file } = setup();
      for (const method of ["powershell" as const, undefined]) {
        const verified = assertWindowsDataPathsPrivate(targets(dir, file), {
          inspect: (paths) => ({ ok: true, ...(method === undefined ? {} : { method }), results: paths.map(() => ({ state: "private" as const })) }),
        });
        expect(windowsAclMethodsOf(verified)).toEqual(["powershell"]);
        expect(windowsAclMethodWarnings(verified)).toEqual([]);
      }
    });

    it("refuses a path outside the profile (check without PowerShell) with that reason and the fix", () => {
      const { dir, file } = setup();
      const reason = "it does not resolve inside your user profile: without Windows PowerShell the owner of a path cannot be read";
      const error = configError(() =>
        assertWindowsDataPathsPrivate(targets(dir, file), {
          inspect: (paths) => ({
            ok: true,
            method: "icacls",
            results: paths.map((p) =>
              p === dir ? { state: "refused" as const, reason, outsideProfile: true as const } : { state: "private" as const },
            ),
          }),
        }),
      );
      expect(error.message).toContain(reason);
      expect(error.message).toContain("Choose a data directory inside your user profile");
      expect(error.message).toContain(dir);
      expect(error.message).not.toContain("Remove the entries");
    });
  });

  describe("a directory the run creates", () => {
    const createTargets = (parent: string, dir: string) => [
      { path: parent, subject: "the folder the data directory is created in", optional: false, rule: "parent" as const },
      { path: dir, subject: "the data directory", optional: false, create: true },
    ];

    it("passes it to the ACL reader although it does not exist yet, and binds it to the directory the run created", () => {
      const { dir } = setup();
      const created = path.join(dir, "new");
      const seen: unknown[] = [];
      const verified = assertWindowsDataPathsPrivate(createTargets(dir, created), {
        inspect: (paths, inspected) => {
          seen.push(...inspected);
          mkdirSync(created);
          return {
            ok: true,
            results: paths.map((p) => (p === created ? { state: "private" as const, created: true as const } : { state: "private" as const })),
          };
        },
      });
      expect(seen).toEqual([
        { path: dir, rule: "parent", narrow: false },
        { path: created, rule: "owner-only", narrow: true, create: true },
      ]);
      expect([...verified.values()].every((entry) => entry.kind === "present")).toBe(true);
    });

    it("refuses one that appears without the run reporting it created, and one the reader reports missing", () => {
      const { dir } = setup();
      const created = path.join(dir, "new");
      for (const reported of [{ state: "private" as const }, { state: "missing" as const }]) {
        rmSync(created, { recursive: true, force: true });
        const error = configError(() =>
          assertWindowsDataPathsPrivate(createTargets(dir, created), {
            inspect: (paths) => {
              mkdirSync(created);
              return { ok: true, results: paths.map((p) => (p === created ? reported : { state: "private" as const })) };
            },
          }),
        );
        expect(error.message).toContain(created);
      }
    });

    it("throws WindowsDataDirCreateError when only the creation failed (the location cannot hold the index), CausorynConfigError when a path was refused", () => {
      const { dir } = setup();
      const created = path.join(dir, "new");
      const createFailed = {
        state: "refused" as const,
        reason: "it could not be created (System.UnauthorizedAccessException; fail closed)",
        createFailed: true as const,
      };
      const onlyCreate = configError(() =>
        assertWindowsDataPathsPrivate(createTargets(dir, created), {
          inspect: (paths) => ({ ok: true, results: paths.map((p) => (p === created ? createFailed : { state: "private" as const })) }),
        }),
      );
      expect(onlyCreate).toBeInstanceOf(WindowsDataDirCreateError);
      expect(onlyCreate.message).toContain("could not be created");
      const refusedParent = configError(() =>
        assertWindowsDataPathsPrivate(createTargets(dir, created), {
          inspect: (paths) => ({
            ok: true,
            results: paths.map((p) =>
              p === created
                ? { state: "refused" as const, reason: "it was not created, because another data path was refused or could not be checked (fail closed)" }
                : { state: "refused" as const, reason: "its DACL lets S-1-5-11 (Authenticated Users) delete or rename the entries inside it" },
            ),
          }),
        }),
      );
      expect(refusedParent).not.toBeInstanceOf(WindowsDataDirCreateError);
      expect(refusedParent.message).toContain("in a folder where other accounts cannot delete, rename or re-permission what you create");
    });
  });

  describe("the identity re-check right before and after the databases are opened (no ACL read)", () => {
    it("accepts unchanged paths and a database file created inside the verified directory, and refuses a directory replaced since", () => {
      const { dir, file } = setup();
      const wal = `${file}-wal`;
      const verified = assertWindowsDataPathsPrivate(
        [...targets(dir, file), { path: wal, subject: "the workspace database file", optional: true }],
        { inspect: (paths) => ({ ok: true, results: paths.map(() => ({ state: "private" as const })) }) },
      );
      // SQLite creates its side file once the database is open: absent when verified, inside the verified directory.
      writeFileSync(wal, "");
      expect(() => assertWindowsDataPathsUnchanged(verified, [dir, file, wal], "the data directory")).not.toThrow();
      // Another tree put in its place (the folder renamed away, a new one made at its path).
      renameSync(dir, `${dir}-moved`);
      mkdirSync(dir);
      writeFileSync(file, "");
      const error = configError(() => assertWindowsDataPathsUnchanged(verified, [dir, file], "the data directory"));
      expect(error.message).toContain("changed after its Windows ACL was checked");
      expect(error.message).toContain(dir);
      // A path that was never verified is refused too.
      expect(() => assertWindowsDataPathsUnchanged(verified, [path.join(dir, "other")], "the data directory")).toThrow(
        CausorynConfigError,
      );
    });
  });

  it("does not claim that every owned directory is made private", () => {
    const { dir } = setup();
    const error = configError(() =>
      assertWindowsDataPathsPrivate([{ path: dir, subject: "the data directory", optional: false, narrow: true }], {
        inspect: (paths) => ({
          ok: true,
          results: paths.map(() => ({
            state: "refused" as const,
            reason: "its DACL lets S-1-5-11 (Authenticated Users) write, delete or re-permission it (access mask 0x1301bf)",
          })),
        }),
      }),
    );
    expect(error.message).toContain("S-1-5-11 (Authenticated Users)");
    expect(error.message).not.toContain("Causoryn makes its own directories private when it starts");
    expect(error.message).toContain("never removes an entry set on a file or directory itself");
  });

  it("defaults to the no-write rule and refuses a directory left unnarrowed (fail closed)", () => {
    const { dir, file } = setup();
    const seen: unknown[] = [];
    const error = configError(() =>
      assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: (paths, inspected) => {
          seen.push(...inspected);
          return { ok: true, results: paths.map(() => ({ state: "needs-narrowing" as const })) };
        },
      }),
    );
    expect(seen).toEqual([
      { path: dir, rule: "no-write", narrow: false },
      { path: file, rule: "no-write", narrow: false },
    ]);
    expect(error.message).toContain("fail closed");
    expect(error.message).toContain(dir);
  });

  describe("an optional SQLite side file that another process removes during the check", () => {
    const withWal = (): { dir: string; file: string; wal: string; all: ReturnType<typeof targets> } => {
      const { dir, file } = setup();
      const wal = `${file}-wal`;
      writeFileSync(wal, "");
      return {
        dir,
        file,
        wal,
        all: [...targets(dir, file), { path: wal, subject: "the workspace database file", optional: true }],
      };
    };

    it("accepts it when the ACL reader reports it missing and it is still absent afterwards", () => {
      const { all, wal } = withWal();
      const verified = assertWindowsDataPathsPrivate(all, {
        inspect: (paths) => {
          rmSync(wal);
          return { ok: true, results: paths.map((p) => (p === wal ? { state: "missing" as const } : { state: "private" as const })) };
        },
      });
      expect([...verified.values()].filter((entry) => entry.kind === "absent")).toHaveLength(1);
    });

    it("accepts it when it was read as private and is gone before the identity re-check", () => {
      const { all, wal } = withWal();
      expect(() =>
        assertWindowsDataPathsPrivate(all, {
          inspect: (paths) => {
            rmSync(wal);
            return { ok: true, results: paths.map(() => ({ state: "private" as const })) };
          },
        }),
      ).not.toThrow();
    });

    it("still refuses another entry created in its place", () => {
      const { all, wal } = withWal();
      const error = configError(() =>
        assertWindowsDataPathsPrivate(all, {
          inspect: (paths) => {
            rmSync(wal);
            const keep = `${wal}.keep`;
            writeFileSync(keep, "other");
            renameSync(keep, wal);
            return { ok: true, results: paths.map((p) => (p === wal ? { state: "missing" as const } : { state: "private" as const })) };
          },
        }),
      );
      expect(error.message).toContain(wal);
    });

    it("still refuses a link created in its place", () => {
      const { all, wal, dir } = withWal();
      const elsewhere = path.join(path.dirname(dir), "elsewhere");
      mkdirSync(elsewhere);
      const error = configError(() =>
        assertWindowsDataPathsPrivate(all, {
          inspect: (paths) => {
            rmSync(wal);
            symlinkSync(elsewhere, wal, "junction");
            return { ok: true, results: paths.map(() => ({ state: "private" as const })) };
          },
        }),
      );
      expect(error.message).toContain(wal);
    });

    it("still refuses a required directory the ACL reader reports missing", () => {
      const { dir, file } = setup();
      const error = configError(() =>
        assertWindowsDataPathsPrivate(targets(dir, file), {
          inspect: (paths) => ({
            ok: true,
            results: paths.map((p) => (p === dir ? { state: "missing" as const } : { state: "private" as const })),
          }),
        }),
      );
      expect(error.message).toContain(dir);
      expect(error.message).toContain("fail closed");
    });
  });

  it("refuses to start with the explicit reason when Windows PowerShell runs in ConstrainedLanguage mode (injected output)", () => {
    const { dir, file } = setup();
    const error = configError(() =>
      assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: (_paths, inspected) =>
          inspectWindowsAcls(inspected, {
            powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            narrowing: "apply",
            run: () => ({ status: 0, stdout: JSON.stringify({ v: 1, lm: "ConstrainedLanguage" }) }),
          }),
      }),
    );
    expect(error.message).toContain(
      "Windows PowerShell runs in ConstrainedLanguage mode (AppLocker or WDAC script enforcement), so Causoryn cannot check the data directory ACL on this machine",
    );
    expect(error.message).toContain("fail closed");
  });

  it("fails closed when the ACL reader cannot run", () => {
    const { dir, file } = setup();
    const error = configError(() =>
      assertWindowsDataPathsPrivate(targets(dir, file), {
        inspect: () => ({ ok: false, failure: "Windows PowerShell could not be started (ENOENT)" }),
      }),
    );
    expect(error.message).toContain("could not be checked");
    expect(error.message).toContain("ENOENT");
  });
});

describe("database hard links (F48, every platform)", () => {
  it("refuses a database file that has a second hard link", () => {
    const sandbox = makeSandbox();
    const dataDir = path.join(sandbox.root, "declared-links");
    const elsewhere = path.join(sandbox.root, "elsewhere");
    mkdirSync(dataDir);
    mkdirSync(elsewhere);
    const dbPath = path.join(dataDir, "graph.sqlite");
    writeFileSync(dbPath, "");
    linkSync(dbPath, path.join(elsewhere, "copy.sqlite"));
    const error = configError(() =>
      createCausorynContext(
        {
          workspaceId: "ws_links",
          allowRoots: [sandbox.project],
          autoIndex: false,
          storage: { dataDbPath: dbPath },
        },
        { logger: () => {} },
      ),
    );
    expect(error.message).toContain("hard links");
    expect(error.message).toContain(dbPath);
  });
});
