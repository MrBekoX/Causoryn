import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  BUILD_LOCK_OWNER_FILE,
  breakStaleLock,
  defaultBuildLockDir,
  BUILD_LOCK_OWNERLESS_GRACE_MS,
  BUILD_LOCK_STALE_MS,
  BUILD_LOCK_WAIT_MS,
  isProcessAlive,
} from "../scripts/lib/build-lock.mjs";

/** The sources of every rename the module under test asked for (the real rename still runs). */
const renamedSources = vi.hoisted((): string[] => []);
/** Targets of the renames that asked to replace a path that existed. */
const renamedOntoExisting = vi.hoisted((): string[] => []);
/** Runs right after a real rename (a test uses it to play the race that follows a move). */
const afterRename = vi.hoisted(() => ({ run: undefined as undefined | ((from: string, to: string) => void) }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof actual.renameSync = (from, to) => {
    renamedSources.push(String(from));
    if (actual.existsSync(String(to))) renamedOntoExisting.push(String(to));
    actual.renameSync(from, to);
    afterRename.run?.(String(from), String(to));
  };
  return { ...actual, default: { ...actual, renameSync }, renameSync };
});

/**
 * The single-writer lock of build-bundle.mjs: a lock left by a dead build does not make the next
 * build wait for minutes, only the build that owns a lock can release it, and a signal releases it.
 * Every case that takes the lock runs in a child process, so the exit and signal handlers belong to
 * a process that ends.
 */

const LOCK_MODULE = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "lib", "build-lock.mjs"),
).href;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-build-lock-")));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The pid of a process that has already ended. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { shell: false });
  if (child.pid === undefined) throw new Error("could not start a child process");
  return child.pid;
}

function writeLock(lockDir: string, owner: { pid: number; token: string } | undefined): void {
  mkdirSync(lockDir);
  if (owner !== undefined) writeFileSync(path.join(lockDir, BUILD_LOCK_OWNER_FILE), JSON.stringify(owner), "utf8");
}

/** Source of a child that takes the lock, reports `held` and runs `after`. */
function childSource(lockDir: string, options: string, after: string): string {
  return `
    import { acquireBuildLock } from ${JSON.stringify(LOCK_MODULE)};
    const lock = await acquireBuildLock({ lockDir: ${JSON.stringify(lockDir)}, ${options} });
    process.stdout.write("held\\n");
    ${after}
  `;
}

function runChild(source: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; ms: number }> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr, ms: Date.now() - startedAt }));
  });
}

describe("build lock: the limits are consistent", () => {
  it("makes the wait limit longer than every stale limit", () => {
    expect(BUILD_LOCK_WAIT_MS).toBeGreaterThan(BUILD_LOCK_STALE_MS);
    expect(BUILD_LOCK_WAIT_MS).toBeGreaterThan(BUILD_LOCK_OWNERLESS_GRACE_MS);
  });

  it("refuses a configuration whose wait limit is not longer than its stale limit", async () => {
    const lockDir = path.join(makeTempDir(), "x.lock");
    const result = await runChild(childSource(lockDir, "staleMs: 5000, waitMs: 5000", ""));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/wait limit must be longer/);
    expect(existsSync(lockDir)).toBe(false);
  });

  it("tells a living process from a dead one", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(deadPid())).toBe(false);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
  });
});

describe("build lock: a lock left by a dead build", () => {
  it("is broken at once; the next build does not wait for minutes (default limits)", async () => {
    const lockDir = path.join(makeTempDir(), "dead-owner.lock");
    writeLock(lockDir, { pid: deadPid(), token: "left-behind" });
    const result = await runChild(childSource(lockDir, "", ""));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("held");
    // The default limits are minutes; breaking a dead owner's lock takes well under one polling second.
    expect(result.ms).toBeLessThan(15_000);
    expect(existsSync(lockDir)).toBe(false);
  }, 30_000);

  it("is broken after the grace period when it has no owner record at all", async () => {
    const lockDir = path.join(makeTempDir(), "ownerless.lock");
    writeLock(lockDir, undefined);
    const result = await runChild(childSource(lockDir, "ownerlessGraceMs: 200, staleMs: 60000, waitMs: 120000", ""));
    expect(result.code, result.stderr).toBe(0);
    expect(result.ms).toBeLessThan(15_000);
    expect(existsSync(lockDir)).toBe(false);
  }, 30_000);

  it("is kept while its owner lives: the waiter keeps waiting and the lock is untouched", async () => {
    const lockDir = path.join(makeTempDir(), "live-owner.lock");
    writeLock(lockDir, { pid: process.pid, token: "live" });
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", childSource(lockDir, "staleMs: 60000, waitMs: 120000, pollMs: 50", "")],
      { shell: false, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    child.kill();
    await closed;
    expect(stdout).not.toContain("held");
    expect(readFileSync(path.join(lockDir, BUILD_LOCK_OWNER_FILE), "utf8")).toContain("live");
  }, 30_000);

  it("is broken when its living owner has held it longer than the stale limit", async () => {
    const lockDir = path.join(makeTempDir(), "hung-owner.lock");
    writeLock(lockDir, { pid: process.pid, token: "hung" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const result = await runChild(childSource(lockDir, "staleMs: 100, waitMs: 60000, pollMs: 50", ""));
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
  }, 30_000);
});

describe("build lock: only the owner releases it", () => {
  it("does not remove a lock that now holds another build's token when this build exits", async () => {
    const lockDir = path.join(makeTempDir(), "taken-over.lock");
    const replace = `
      import { rmSync, writeFileSync } from "node:fs";
      import path from "node:path";
      writeFileSync(path.join(${JSON.stringify(lockDir)}, "owner.json"), JSON.stringify({ pid: process.pid, token: "someone-else" }));
    `;
    const result = await runChild(childSource(lockDir, "", replace));
    expect(result.code, result.stderr).toBe(0);
    expect(readFileSync(path.join(lockDir, BUILD_LOCK_OWNER_FILE), "utf8")).toContain("someone-else");
  }, 30_000);

  it("removes its own lock when the process exits normally", async () => {
    const lockDir = path.join(makeTempDir(), "normal-exit.lock");
    const result = await runChild(childSource(lockDir, "", ""));
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
  }, 30_000);

  it("leaves no stale-copy or released-copy directory behind after a break and a release", async () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "clean.lock");
    writeLock(lockDir, { pid: deadPid(), token: "left-behind" });
    const result = await runChild(childSource(lockDir, "", ""));
    expect(result.code, result.stderr).toBe(0);
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);

  it("lets exactly one of several waiters win the break of a dead owner's lock, and runs them one after another", async () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "contended.lock");
    const log = path.join(root, "log.txt");
    writeLock(lockDir, { pid: deadPid(), token: "left-behind" });
    const body = `
      import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(log)}, "enter " + process.pid + "\\n");
      await new Promise((resolve) => setTimeout(resolve, 150));
      appendFileSync(${JSON.stringify(log)}, "leave " + process.pid + "\\n");
    `;
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => runChild(childSource(lockDir, "pollMs: 20", body))),
    );
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(8);
    // Never two builds inside the lock at once: every "enter" is followed by its own "leave".
    for (let i = 0; i < lines.length; i += 2) {
      const [enterKind, enterPid] = (lines[i] ?? "").split(" ");
      const [leaveKind, leavePid] = (lines[i + 1] ?? "").split(" ");
      expect([enterKind, leaveKind]).toEqual(["enter", "leave"]);
      expect(leavePid).toBe(enterPid);
    }
    expect(existsSync(lockDir)).toBe(false);
  }, 60_000);
});

describe("build lock: a signal releases it", () => {
  const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

  for (const signal of SIGNALS) {
    // process.emit runs the registered handler in the child on every platform, including Windows,
    // where a real signal cannot be delivered to a child process.
    it(`${signal} (handler run in the child): the lock is removed and the process exits with 128 plus the signal number`, async () => {
      const lockDir = path.join(makeTempDir(), `${signal}-emit.lock`);
      const result = await runChild(
        childSource(lockDir, "", `process.emit(${JSON.stringify(signal)}); await new Promise(() => setInterval(() => {}, 1000));`),
      );
      expect(existsSync(lockDir)).toBe(false);
      expect(result.code, result.stderr).toBe(128 + (os.constants.signals[signal] ?? 0));
    }, 30_000);
  }

  // A real signal is delivered to a child on POSIX only; on Windows kill() terminates the child
  // without running handlers, and the owner-liveness check recovers the lock instead.
  const posixOnly = process.platform === "win32" ? it.skip : it;
  for (const signal of SIGNALS) {
    posixOnly(`${signal} (real signal): the lock is removed and the process exits with 128 plus the signal number`, async () => {
      const lockDir = path.join(makeTempDir(), `${signal}.lock`);
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", childSource(lockDir, "", "await new Promise(() => setInterval(() => {}, 1000));")],
        { shell: false, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (stdout.includes("held")) {
            clearInterval(timer);
            resolve();
          }
        }, 20);
      });
      expect(existsSync(lockDir)).toBe(true);
      const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
      child.kill(signal);
      const code = await closed;
      expect(existsSync(lockDir)).toBe(false);
      expect(code).toBe(128 + (os.constants.signals[signal] ?? 0));
    }, 30_000);
  }

  it("a build killed without any handler (Windows kill, SIGKILL) leaves a lock that the next build recovers at once", async () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "killed.lock");
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", childSource(lockDir, "", "await new Promise(() => setInterval(() => {}, 1000));")],
      { shell: false, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (stdout.includes("held")) {
          clearInterval(timer);
          resolve();
        }
      }, 20);
    });
    const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
    child.kill("SIGKILL");
    await closed;
    expect(existsSync(lockDir)).toBe(true);
    const result = await runChild(childSource(lockDir, "", ""));
    expect(result.code, result.stderr).toBe(0);
    expect(result.ms).toBeLessThan(15_000);
  }, 60_000);
});

describe("build lock: a live lock is never moved by an out-of-date break", () => {
  it("leaves a live build's lock where it is when the judgement was about an older, dead lock", () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "replaced.lock");
    // W1 already broke the dead lock and took the path: the lock now belongs to a living build.
    writeLock(lockDir, { pid: process.pid, token: "fresh-live" });
    renamedSources.length = 0;

    const broke = breakStaleLock(
      lockDir,
      { reason: "owner is dead", owner: { pid: deadPid(), token: "old-dead" } },
      { staleMs: 60_000, ownerlessGraceMs: 60_000 },
    );

    // The live path is never vacated, not even for a moment: there was no rename of it at all.
    expect(renamedSources.filter((source) => source === lockDir)).toEqual([]);
    expect(broke).toBe(false);
    expect(readFileSync(path.join(lockDir, BUILD_LOCK_OWNER_FILE), "utf8")).toContain("fresh-live");
    expect(readdirSync(root)).toEqual(["replaced.lock"]);
  });

  it("still breaks the lock the judgement was about", () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "dead.lock");
    const dead = { pid: deadPid(), token: "dead-owner" };
    writeLock(lockDir, dead);

    const broke = breakStaleLock(lockDir, { reason: "owner is dead", owner: dead }, { staleMs: 60_000, ownerlessGraceMs: 60_000 });

    expect(broke).toBe(true);
    expect(readdirSync(root)).toEqual([]);
    // Positive control: the spy does see the rename of the lock this break performs, so the
    // "no rename of the live lock" assertions above cannot pass only because the spy is blind.
    expect(renamedSources).toContain(lockDir);
  });

  it("never deletes a live lock it moved by mistake, even when the path was taken meanwhile", () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "raced.lock");
    const stale = { pid: process.pid, token: "judged-stale" };
    writeLock(lockDir, stale);
    const old = new Date(Date.now() - 10_000);
    utimesSync(lockDir, old, old);
    // The race: the judged owner released and a new build took the path before the move; the move
    // takes that new lock, and yet another build takes the path right after.
    afterRename.run = (from, to) => {
      if (from !== lockDir) return;
      afterRename.run = undefined;
      writeFileSync(path.join(to, BUILD_LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, token: "fresh-live" }), "utf8");
      mkdirSync(lockDir);
      writeFileSync(path.join(lockDir, "taken"), "x", "utf8");
    };
    renamedSources.length = 0;

    let broke: boolean;
    try {
      broke = breakStaleLock(lockDir, { reason: "owner held the lock for too long", owner: stale }, { staleMs: 1_000, ownerlessGraceMs: 60_000 });
    } finally {
      afterRename.run = undefined;
    }

    expect(broke).toBe(false);
    const moved = readdirSync(root).filter((name) => name.startsWith("raced.lock.stale-"));
    expect(moved).toHaveLength(1);
    expect(readFileSync(path.join(root, moved[0] as string, BUILD_LOCK_OWNER_FILE), "utf8")).toContain("fresh-live");
    expect(existsSync(path.join(lockDir, "taken"))).toBe(true);
  });

  it("never replaces the empty lock directory of a build that has just taken the path", () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "claimed.lock");
    const stale = { pid: process.pid, token: "judged-stale" };
    writeLock(lockDir, stale);
    const old = new Date(Date.now() - 10_000);
    utimesSync(lockDir, old, old);
    // The race: the move took a live lock, and another build took the path right after with an
    // exclusive mkdir but has not written its owner record yet.
    afterRename.run = (from, to) => {
      if (from !== lockDir) return;
      afterRename.run = undefined;
      writeFileSync(path.join(to, BUILD_LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, token: "fresh-live" }), "utf8");
      mkdirSync(lockDir);
    };
    renamedSources.length = 0;
    renamedOntoExisting.length = 0;

    let broke: boolean;
    try {
      broke = breakStaleLock(lockDir, { reason: "owner held the lock for too long", owner: stale }, { staleMs: 1_000, ownerlessGraceMs: 60_000 });
    } finally {
      afterRename.run = undefined;
    }

    expect(broke).toBe(false);
    // No rename was asked to replace a path that existed (on POSIX it would have replaced the empty directory).
    expect(renamedOntoExisting).toEqual([]);
    // The path is still the other build's empty lock, and the copy of the live lock is a stray sibling.
    expect(existsSync(lockDir)).toBe(true);
    expect(readdirSync(lockDir)).toEqual([]);
    const moved = readdirSync(root).filter((name) => name.startsWith("claimed.lock.stale-"));
    expect(moved).toHaveLength(1);
    expect(readFileSync(path.join(root, moved[0] as string, BUILD_LOCK_OWNER_FILE), "utf8")).toContain("fresh-live");
  });

  it("puts a live lock it moved by mistake back when the path stayed free", () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "restored.lock");
    const stale = { pid: process.pid, token: "judged-stale" };
    writeLock(lockDir, stale);
    const old = new Date(Date.now() - 10_000);
    utimesSync(lockDir, old, old);
    afterRename.run = (from, to) => {
      if (from !== lockDir) return;
      afterRename.run = undefined;
      writeFileSync(path.join(to, BUILD_LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, token: "fresh-live" }), "utf8");
    };
    renamedOntoExisting.length = 0;

    let broke: boolean;
    try {
      broke = breakStaleLock(lockDir, { reason: "owner held the lock for too long", owner: stale }, { staleMs: 1_000, ownerlessGraceMs: 60_000 });
    } finally {
      afterRename.run = undefined;
    }

    expect(broke).toBe(false);
    expect(readFileSync(path.join(lockDir, BUILD_LOCK_OWNER_FILE), "utf8")).toContain("fresh-live");
    expect(readdirSync(root)).toEqual(["restored.lock"]);
  });

  it("does not let a second breaker of the same lock in while the first one works", () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "contended-break.lock");
    const dead = { pid: deadPid(), token: "dead-owner" };
    writeLock(lockDir, dead);
    // A break of this very lock is in progress: its marker is a young directory next to the lock.
    const marker = `${lockDir}.break-${createHash("sha256").update(dead.token).digest("hex").slice(0, 16)}`;
    mkdirSync(marker);
    renamedSources.length = 0;

    const broke = breakStaleLock(lockDir, { reason: "owner is dead", owner: dead }, { staleMs: 60_000, ownerlessGraceMs: 60_000 });

    expect(broke).toBe(false);
    expect(renamedSources.filter((source) => source === lockDir)).toEqual([]);
    expect(existsSync(lockDir)).toBe(true);
    expect(existsSync(marker)).toBe(true);
  });

  it("removes the marker of a break that crashed once it is older than the grace period", async () => {
    const root = makeTempDir();
    const lockDir = path.join(root, "crashed-break.lock");
    const dead = { pid: deadPid(), token: "dead-owner" };
    writeLock(lockDir, dead);
    const stand = `${lockDir}.break-${createHash("sha256").update(dead.token).digest("hex").slice(0, 16)}`;
    mkdirSync(stand);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const limits = { staleMs: 60_000, ownerlessGraceMs: 100 };

    // The first call only clears the leftover marker; the next one breaks the lock.
    expect(breakStaleLock(lockDir, { reason: "owner is dead", owner: dead }, limits)).toBe(false);
    expect(existsSync(stand)).toBe(false);
    expect(breakStaleLock(lockDir, { reason: "owner is dead", owner: dead }, limits)).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("build lock: the lock lives inside the repository, never in a shared temporary directory", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const distDir = path.join(repoRoot, "packages", "mcp-server", "dist");

  it("puts the lock under node_modules/.cache of the repository, one lock per dist directory", () => {
    const lockDir = defaultBuildLockDir(repoRoot, distDir);
    const cacheDir = path.join(repoRoot, "node_modules", ".cache", "causoryn");
    expect(path.dirname(lockDir)).toBe(cacheDir);
    expect(path.basename(lockDir)).toMatch(/^build-bundle-[0-9a-f]{12}\.lock$/);
    const fromTemp = path.relative(os.tmpdir(), lockDir);
    expect(fromTemp.startsWith("..") || path.isAbsolute(fromTemp)).toBe(true);
    expect(defaultBuildLockDir(repoRoot, path.join(repoRoot, "other", "dist"))).not.toBe(lockDir);
  });

  it("keeps the lock path out of git, so a stray lock can never be committed", () => {
    const lockDir = defaultBuildLockDir(repoRoot, distDir);
    const ignored = spawnSync("git", ["check-ignore", "-q", "--", lockDir], { cwd: repoRoot, shell: false });
    expect(ignored.status, String(ignored.stderr)).toBe(0);
  });

  it("creates the missing parent directories of the lock, then takes and releases the lock", async () => {
    const lockDir = path.join(makeTempDir(), "node_modules", ".cache", "causoryn", "fresh.lock");
    const result = await runChild(childSource(lockDir, "", "lock.release();"));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("held");
    expect(existsSync(lockDir)).toBe(false);
  });

  it("is used by the build script instead of a path in the operating system temporary directory", () => {
    const source = readFileSync(
      path.join(repoRoot, "packages", "mcp-server", "scripts", "build-bundle.mjs"),
      "utf8",
    );
    expect(source).toContain("defaultBuildLockDir(REPO_ROOT, DIST_DIR)");
    expect(source).not.toMatch(/os\.tmpdir\(\)/);
  });
});
