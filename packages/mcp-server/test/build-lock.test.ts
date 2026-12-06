import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import {
  BUILD_LOCK_OWNER_FILE,
  BUILD_LOCK_OWNERLESS_GRACE_MS,
  BUILD_LOCK_STALE_MS,
  BUILD_LOCK_WAIT_MS,
  isProcessAlive,
} from "../scripts/lib/build-lock.mjs";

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
