import { spawn } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCausorynContext } from "@causoryn/mcp-server";
import { SqliteGraphRepository } from "@causoryn/storage-sqlite";

import * as runtimeCli from "../packages/mcp-server/src/runtime-cli.js";
import * as legacyMigration from "../packages/storage-sqlite/src/legacy-migration.js";

/** The migration from the storage package's source, with the cleanup options (injected remover, short retry delay). */
function migrateFromSource(
  target: string,
  options?: legacyMigration.LegacyMigrationOptions,
): Promise<legacyMigration.LegacyMigrationResult> {
  return legacyMigration.migrateLegacyWorkspaceDatabase(target, options);
}

/**
 * Task 1.7 criteria 4 (schema version key) and the legacy per-client DB
 * migration:
 * - a shared graph.sqlite stamped by a NEWER schema is never written by this
 *   build: explicit configs are refused with a typed English error, and the
 *   runtime CLI falls back to graph.schema-<N>.sqlite with a stderr warning;
 * - legacy graph-<client>.sqlite files are migrated once into graph.sqlite.
 */

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(TEST_DIR);
const STDIO_ENTRY = path.join(REPO_ROOT, "packages", "mcp-server", "src", "cli-stdio.ts");
const LOADER_ENTRY = path.join(
  REPO_ROOT,
  "packages",
  "mcp-server",
  "test",
  "loader",
  "register-strip.mjs",
);
const READY_MARKER = "causoryn mcp server ready";

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "causoryn-schema-guard-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const workspaceDir = path.join(tempRoot, "project");
  mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
  writeFileSync(
    path.join(workspaceDir, "src", "index.ts"),
    "export function hello(): string { return 'hi'; }\n",
    "utf8",
  );
  return workspaceDir;
}

function stampVersion(file: string, version: number): void {
  const db = new Database(file);
  db.pragma(`user_version = ${String(version)}`);
  db.close();
}

// A real pre-0.3.3 install records allowRoots[0] as the workspace root in the
// root-hashed data dir, so the legacy fixture records the workspace it belongs
// to (CAU-03: a DB recorded for another root is refused at open).
function makeLegacyDb(file: string, marker: string, rootPath: string): void {
  const repo = new SqliteGraphRepository(file);
  try {
    repo.registerWorkspace({ id: "project", rootPath, createdAt: "2026-11-01T00:00:00.000Z" });
    repo.upsertFile({
      workspaceId: "project",
      relativePath: marker,
      contentHash: "legacy-hash",
      sizeBytes: 1,
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
  } finally {
    repo.close();
  }
  const raw = new Database(file);
  raw.exec(`
    ALTER TABLE build_leases DROP COLUMN hostname;
    ALTER TABLE build_leases DROP COLUMN owner_instance;
    ALTER TABLE workspaces DROP COLUMN root_canonical;
    PRAGMA user_version = 4;
  `);
  raw.close();
}

describe("schema version guard", { timeout: 60_000 }, () => {
  it("explicit storage.dataDbPath with a newer schema is refused with a typed English error", () => {
    const workspaceDir = makeWorkspace();
    const dataDir = path.join(tempRoot, "data");
    mkdirSync(dataDir);
    const dbPath = path.join(dataDir, "graph.sqlite");
    stampVersion(dbPath, 99);
    expect(() =>
      createCausorynContext(
        { allowRoots: [workspaceDir], storage: { dataDbPath: dbPath } },
        { logger: () => {} },
      ),
    ).toThrow(/schema v99 is newer than this Causoryn build supports/);
    const probe = new Database(dbPath, { readonly: true });
    try {
      expect(probe.pragma("user_version", { simple: true })).toBe(99);
    } finally {
      probe.close();
    }
  });

  it("auto data dir: a newer graph.sqlite makes the CLI use graph.schema-<N>.sqlite with one stderr warning", () => {
    const workspaceDir = makeWorkspace();
    const baseDataDir = path.join(tempRoot, "causoryn-data");
    const first = runtimeCli.buildWorkspaceAutoConfig({
      roots: [workspaceDir],
      autoDataDir: true,
      dataDir: baseDataDir,
      logger: () => {},
    } as Parameters<typeof runtimeCli.buildWorkspaceAutoConfig>[0]);
    const sharedPath = first.storage.dataDbPath as string;
    expect(path.basename(sharedPath)).toBe("graph.sqlite");
    stampVersion(sharedPath, 99);

    const warnings: string[] = [];
    const second = runtimeCli.buildWorkspaceAutoConfig({
      roots: [workspaceDir],
      autoDataDir: true,
      dataDir: baseDataDir,
      logger: (message: string) => warnings.push(message),
    } as Parameters<typeof runtimeCli.buildWorkspaceAutoConfig>[0]);
    const fallback = path.join(path.dirname(sharedPath), "graph.schema-6.sqlite");
    expect(second.storage.dataDbPath).toBe(fallback);
    expect(second.wiki.dataDbPath).toBe(fallback);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/schema v99, newer than this Causoryn build supports \(v6\)/);
    expect(warnings[0]).toContain("graph.schema-6.sqlite");

    const context = createCausorynContext(second, { logger: () => {}, deferAutoIndex: true });
    context.close();
    const probe = new Database(sharedPath, { readonly: true });
    try {
      // The newer shared file was never touched.
      expect(probe.pragma("user_version", { simple: true })).toBe(99);
    } finally {
      probe.close();
    }
    expect(existsSync(fallback)).toBe(true);
  });
});

describe("legacy graph-<client>.sqlite migration", { timeout: 120_000 }, () => {
  it("prepareWorkspaceDatabase migrates the newest valid legacy DB once and logs one English line", async () => {
    const workspaceDir = makeWorkspace();
    const baseDataDir = path.join(tempRoot, "causoryn-data");
    const config = runtimeCli.buildWorkspaceAutoConfig({
      roots: [workspaceDir],
      autoDataDir: true,
      dataDir: baseDataDir,
    });
    const sharedPath = config.storage.dataDbPath as string;
    const dataDir = path.dirname(sharedPath);
    makeLegacyDb(path.join(dataDir, "graph-claude-code.sqlite"), "legacy/marker.ts", workspaceDir);

    const prepare = (runtimeCli as unknown as {
      prepareWorkspaceDatabase?: (
        cfg: typeof config,
        opts: { logger: (m: string) => void },
      ) => Promise<void>;
    }).prepareWorkspaceDatabase;
    expect(typeof prepare).toBe("function");
    const lines: string[] = [];
    await prepare!(config, { logger: (message) => lines.push(message) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /migrated legacy database graph-claude-code\.sqlite \(schema v4\) into .*graph\.sqlite; legacy files were left in place/,
    );
    expect(readdirSync(dataDir)).toContain("graph-claude-code.sqlite");

    const context = createCausorynContext(config, { logger: () => {}, deferAutoIndex: true });
    try {
      expect(context.repository.listFiles("project").map((f) => f.relativePath)).toContain(
        "legacy/marker.ts",
      );
    } finally {
      context.close();
    }
    const again: string[] = [];
    await prepare!(config, { logger: (message) => again.push(message) });
    expect(again).toEqual([]);
  });

  describe("a temp file that cannot be removed after the copy was published", () => {
    const busy = (filePath: string): Error =>
      Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${filePath}'`), { code: "EBUSY" });
    const isMigrationTemp = (filePath: string): boolean => path.basename(filePath).startsWith(".graph.sqlite.migrating-");
    const legacySetup = (): { workspaceDir: string; dataDir: string; target: string } => {
      const workspaceDir = makeWorkspace();
      const dataDir = path.join(tempRoot, "legacy-cleanup");
      mkdirSync(dataDir);
      makeLegacyDb(path.join(dataDir, "graph-codex.sqlite"), "legacy/cleanup.ts", workspaceDir);
      return { workspaceDir, dataDir, target: path.join(dataDir, "graph.sqlite") };
    };
    const temps = (dataDir: string): string[] =>
      readdirSync(dataDir).filter((name) => name.startsWith(".graph.sqlite.migrating-"));

    it("retries the removal and publishes graph.sqlite with a single link", async () => {
      const { dataDir, target } = legacySetup();
      let failures = 0;
      const result = await migrateFromSource(target, {
        retryDelayMs: 1,
        removeFile: (filePath) => {
          if (isMigrationTemp(filePath) && failures < 2) {
            failures += 1;
            throw busy(filePath);
          }
          rmSync(filePath, { force: true });
        },
      });
      expect(result.migrated).toBe(true);
      expect(failures).toBe(2);
      expect(lstatSync(target).nlink).toBe(1);
      expect(temps(dataDir)).toEqual([]);
    });

    it("withdraws graph.sqlite instead of leaving it with a second hard link, so the server is not trapped", async () => {
      const { dataDir, target } = legacySetup();
      await expect(
        migrateFromSource(target, {
          retryDelayMs: 1,
          removeFile: (filePath) => {
            if (isMigrationTemp(filePath)) throw busy(filePath);
            rmSync(filePath, { force: true });
          },
        }),
      ).rejects.toThrow(/migration temp file .*could not be removed/);
      expect(existsSync(target)).toBe(false);
      // The temp file was released later: the next start migrates again.
      for (const name of temps(dataDir)) rmSync(path.join(dataDir, name));
      const again = await migrateFromSource(target);
      expect(again.migrated).toBe(true);
      expect(lstatSync(target).nlink).toBe(1);
    });

    it("names the temp file when neither name can be removed, and the server's refusal names it too", async () => {
      const { workspaceDir, dataDir, target } = legacySetup();
      const error = await migrateFromSource(target, {
        retryDelayMs: 1,
        removeFile: (filePath) => {
          throw busy(filePath);
        },
      }).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      const [temp] = temps(dataDir);
      expect(temp).toBeDefined();
      expect(String(error)).toContain(path.join(dataDir, temp as string));
      expect(lstatSync(target).nlink).toBe(2);
      let refusal: unknown;
      try {
        createCausorynContext(
          { workspaceId: "project", allowRoots: [workspaceDir], autoIndex: false, storage: { dataDbPath: target } },
          { logger: () => {} },
        ).close();
      } catch (failure) {
        refusal = failure;
      }
      expect(String(refusal)).toContain("hard links");
      expect(String(refusal)).toContain(path.join(dataDir, temp as string));
    });
  });

  describe("a temp file left as a second hard link of graph.sqlite (a sharing lock held both names)", () => {
    const busy = (filePath: string): Error =>
      Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${filePath}'`), { code: "EBUSY" });
    const autoConfig = (workspaceDir: string, baseDataDir: string, logger?: (message: string) => void) =>
      runtimeCli.buildWorkspaceAutoConfig({
        roots: [workspaceDir],
        autoDataDir: true,
        dataDir: baseDataDir,
        ...(logger === undefined ? {} : { logger }),
      });

    it("logs what happened instead of a fresh start, and the next start removes the temp file and opens the migrated graph.sqlite", async () => {
      const workspaceDir = makeWorkspace();
      const baseDataDir = path.join(tempRoot, "causoryn-data");
      const config = autoConfig(workspaceDir, baseDataDir);
      const sharedPath = config.storage.dataDbPath as string;
      const dataDir = path.dirname(sharedPath);
      makeLegacyDb(path.join(dataDir, "graph-codex.sqlite"), "legacy/locked.ts", workspaceDir);
      const lines: string[] = [];
      await runtimeCli.prepareWorkspaceDatabase(config, {
        logger: (message) => lines.push(message),
        migration: {
          retryDelayMs: 1,
          removeFile: (filePath) => {
            throw busy(filePath);
          },
        },
      });
      expect(lstatSync(sharedPath).nlink).toBe(2);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("starting with a fresh");
      expect(lines[0]).toContain("graph.sqlite keeps a second hard link");
      expect(lines[0]).toContain("the next start removes");

      // The lock is gone: the next start removes the temp file (it is the same file) and continues.
      const next: string[] = [];
      const again = autoConfig(workspaceDir, baseDataDir, (message) => next.push(message));
      expect(lstatSync(sharedPath).nlink).toBe(1);
      expect(readdirSync(dataDir).filter((name) => name.startsWith(".graph.sqlite.migrating-"))).toEqual([]);
      expect(next.some((message) => message.includes("removed the leftover legacy-migration temp file"))).toBe(true);
      const context = createCausorynContext(again, { logger: () => {}, deferAutoIndex: true });
      try {
        expect(context.repository.listFiles("project").map((f) => f.relativePath)).toContain("legacy/locked.ts");
      } finally {
        context.close();
      }
    });

    it("removes only a temp file that is the same file as graph.sqlite, and reports one it cannot remove", () => {
      const dataDir = path.join(tempRoot, "cleanup");
      mkdirSync(dataDir);
      const target = path.join(dataDir, "graph.sqlite");
      writeFileSync(target, "");
      const sameFile = path.join(dataDir, ".graph.sqlite.migrating-1-same");
      const otherFile = path.join(dataDir, ".graph.sqlite.migrating-2-other");
      const unrelated = path.join(dataDir, "graph-copy.sqlite");
      linkSync(target, sameFile);
      linkSync(target, unrelated);
      writeFileSync(otherFile, "");
      const failed = legacyMigration.removeLeftoverMigrationTemps(target, {
        removeFile: (filePath) => {
          throw busy(filePath);
        },
      });
      expect(failed).toEqual({ removed: [], failed: [{ path: sameFile, code: "EBUSY" }] });
      expect(existsSync(sameFile)).toBe(true);
      const cleaned = legacyMigration.removeLeftoverMigrationTemps(target);
      expect(cleaned).toEqual({ removed: [sameFile], failed: [] });
      expect(existsSync(sameFile)).toBe(false);
      expect(existsSync(otherFile)).toBe(true);
      expect(existsSync(unrelated)).toBe(true);
      expect(legacyMigration.removeLeftoverMigrationTemps(path.join(dataDir, "absent.sqlite"))).toEqual({ removed: [], failed: [] });
    });
  });

  it("the stdio CLI migrates a legacy DB before opening graph.sqlite (end to end)", async () => {
    const workspaceDir = makeWorkspace();
    const baseDataDir = path.join(tempRoot, "causoryn-data");
    const config = runtimeCli.buildWorkspaceAutoConfig({
      roots: [workspaceDir],
      autoDataDir: true,
      dataDir: baseDataDir,
    });
    const sharedPath = config.storage.dataDbPath as string;
    const dataDir = path.dirname(sharedPath);
    makeLegacyDb(path.join(dataDir, "graph-codex.sqlite"), "legacy/from-codex.ts", workspaceDir);
    expect(existsSync(sharedPath)).toBe(false);

    const child = spawn(
      process.execPath,
      [
        "--experimental-transform-types",
        "--import",
        pathToFileURL(LOADER_ENTRY).href,
        STDIO_ENTRY,
        "mcp",
        "--root",
        workspaceDir,
        "--auto-data-dir",
        "--data-dir",
        baseDataDir,
        "--client",
        "zcode",
      ],
      { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    let stdout = "";
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ready marker; stderr=${stderr}`)), 60_000);
        const check = (): void => {
          if (stderr.includes(READY_MARKER)) {
            clearTimeout(timer);
            resolve();
          }
        };
        child.stderr.on("data", check);
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`CLI exited early (${String(code)}): ${stderr}`));
        });
      });
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((resolve) => child.once("close", resolve));
    }
    expect(stdout).toBe("");
    expect(stderr).toMatch(/migrated legacy database graph-codex\.sqlite \(schema v4\)/);
    expect(existsSync(sharedPath)).toBe(true);
    expect(existsSync(path.join(dataDir, "graph-codex.sqlite"))).toBe(true);
    const repo = new SqliteGraphRepository(sharedPath);
    try {
      expect(repo.listFiles("project").map((f) => f.relativePath)).toContain("legacy/from-codex.ts");
    } finally {
      repo.close();
    }
  });
});
