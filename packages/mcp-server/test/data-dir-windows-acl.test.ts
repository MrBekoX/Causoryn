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

import { buildWorkspaceAutoConfig, CausorynConfigError, createCausorynContext } from "../src/index.js";
import { assertWindowsDataPathsPrivate } from "../src/windows-data-acl.js";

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
