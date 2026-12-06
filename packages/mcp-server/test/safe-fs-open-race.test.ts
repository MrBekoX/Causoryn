import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { readSafeRegularFileText } from "../src/ignore/safe-fs.js";

/**
 * Check-then-open races of `readSafeRegularFileText`: the path is verified
 * (lstat, realpath) and only then opened, so the filesystem can change in
 * between. `node:fs` is wrapped so a hook runs immediately before the real
 * realpath or open, which makes each race deterministic on every OS.
 *
 * - Open flags: a regular file replaced by a FIFO in that window must not make
 *   open(2) wait for a writer (O_NONBLOCK / O_NOCTTY). Windows has no such
 *   flags; they are stood in with unused bits that are removed again before the
 *   real open, so the flag assertion runs everywhere.
 * - Descriptor location (Linux): a directory toggled between a link and a real
 *   directory around realpath defeats every path-based check, because lstat and
 *   open both see the outside file while realpath sees the inside one and the
 *   (device, inode) pair of both is the outside file. Only the kernel's own
 *   path of the descriptor tells them apart. A host that is not Linux is made
 *   to look like Linux with a procfs stand-in that answers what the kernel
 *   would: the canonical path of the file the open really resolved to.
 */
const io = vi.hoisted(() => ({
  /** Runs once, right before the next realpath call. */
  beforeRealpath: undefined as (() => void) | undefined,
  /** Runs once, right before the real open of the next path. */
  beforeOpen: undefined as ((target: string) => void) | undefined,
  /** How many of the hooks above have run to completion. */
  completed: 0,
  /** Flags of every open, as the module under test passed them. */
  openFlags: [] as number[],
  /** Open flags this platform lacks, stood in with unused bits (removed before the real open). */
  stubbed: 0,
  nonBlock: 0,
  noCtty: 0,
  /** Canonical path of the file the latest open resolved to (what the kernel reports for its descriptor). */
  openedReal: undefined as string | undefined,
  /**
   * Stand-in for Linux procfs. `mounted`: `/proc/self/fd` is a directory;
   * `link` answers readlink of `/proc/self/fd/<fd>` (an Error is thrown).
   */
  proc: undefined as
    | { readonly mounted: boolean; readonly link: (fd: number) => string | Error; readonly dir: string }
    | undefined,
  /** Targets of every readlink of `/proc/self/fd/<fd>`. */
  procReadlinks: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();

  const constants: Record<string, number> = { ...actual.constants };
  const stand = (name: string, bit: number): number => {
    const real = constants[name];
    if (typeof real === "number") return real;
    constants[name] = bit;
    io.stubbed |= bit;
    return bit;
  };
  stand("O_NOFOLLOW", 0x10000000);
  io.nonBlock = stand("O_NONBLOCK", 0x20000000);
  io.noCtty = stand("O_NOCTTY", 0x40000000);

  const runOnce = <T>(hook: ((arg: T) => void) | undefined, arg: T): void => {
    if (hook === undefined) return;
    hook(arg);
    io.completed += 1;
  };

  const realpathSync = Object.assign(
    ((...args: Parameters<typeof actual.realpathSync>) => {
      const hook = io.beforeRealpath;
      io.beforeRealpath = undefined;
      runOnce(hook, undefined);
      return actual.realpathSync(...args);
    }) as typeof actual.realpathSync,
    { native: actual.realpathSync.native },
  );

  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    const [target, flags, mode] = args;
    io.openFlags.push(Number(flags));
    const hook = io.beforeOpen;
    io.beforeOpen = undefined;
    runOnce(hook, String(target));
    const fd = actual.openSync(target, Number(flags) & ~io.stubbed, mode);
    io.openedReal = actual.realpathSync(target);
    return fd;
  }) as typeof actual.openSync;

  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    if (io.proc !== undefined && String(args[0]) === "/proc/self/fd") {
      if (!io.proc.mounted) throw Object.assign(new Error("ENOENT: /proc/self/fd"), { code: "ENOENT" });
      return actual.lstatSync(io.proc.dir, args[1]);
    }
    return actual.lstatSync(...args);
  }) as typeof actual.lstatSync;

  const readlinkSync = ((...args: Parameters<typeof actual.readlinkSync>) => {
    const target = String(args[0]);
    if (io.proc !== undefined && target.startsWith("/proc/self/fd/")) {
      io.procReadlinks.push(target);
      const answer = io.proc.link(Number(target.slice("/proc/self/fd/".length)));
      if (answer instanceof Error) throw answer;
      return answer;
    }
    return actual.readlinkSync(...args);
  }) as typeof actual.readlinkSync;

  const overrides = { constants, realpathSync, openSync, lstatSync, readlinkSync };
  return { ...actual, default: { ...actual, ...overrides }, ...overrides };
});

const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...REAL_PLATFORM, value: platform });
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `causoryn-safefs-race-${prefix}-`)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  Object.defineProperty(process, "platform", REAL_PLATFORM);
  io.beforeRealpath = undefined;
  io.beforeOpen = undefined;
  io.completed = 0;
  io.openFlags.length = 0;
  io.openedReal = undefined;
  io.proc = undefined;
  io.procReadlinks.length = 0;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/** See the repository's other FIFO tests: opens the FIFO's write end after `delayMs`. */
function startFifoReleaser(fifoPath: string, delayMs: number): ChildProcess {
  const script = [
    "const fs = require('node:fs');",
    "const [fifo, delay] = process.argv.slice(1);",
    "setTimeout(() => setInterval(() => {",
    "  try { fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch {}",
    "}, 50), Number(delay));",
  ].join("\n");
  return spawn(process.execPath, ["-e", script, fifoPath, String(delayMs)], {
    stdio: "ignore",
    shell: false,
  });
}

const INSIDE = "inside\n";
const OUTSIDE = "outside\n";

interface Fixture {
  readonly root: string;
  readonly file: string;
  readonly outsideDir: string;
}

function makeFixture(label: string): Fixture {
  const root = createTempDir(`${label}-ws`);
  const outsideDir = createTempDir(`${label}-out`);
  mkdirSync(path.join(root, "sub"));
  writeFileSync(path.join(root, "sub", ".gitignore"), INSIDE, "utf8");
  writeFileSync(path.join(outsideDir, ".gitignore"), OUTSIDE, "utf8");
  return { root, file: path.join(root, "sub", ".gitignore"), outsideDir };
}

/**
 * `<root>/sub` as a directory that can be toggled between the real directory
 * and a link to `outsideDir` (a junction on Windows, which needs no privilege).
 */
function makeToggle(fixture: Fixture): { readonly toLink: () => void; readonly toReal: () => void } {
  const sub = path.join(fixture.root, "sub");
  const realDir = path.join(fixture.root, "sub-real");
  const linkDir = path.join(fixture.root, "sub-link");
  symlinkSync(fixture.outsideDir, linkDir, "junction");
  return {
    toLink: () => {
      renameSync(sub, realDir);
      renameSync(linkDir, sub);
    },
    toReal: () => {
      renameSync(sub, linkDir);
      renameSync(realDir, sub);
    },
  };
}

describe("readSafeRegularFileText open flags", () => {
  it("opens without waiting for a writer: O_NONBLOCK and O_NOCTTY are set", () => {
    const { root, file } = makeFixture("flags");
    expect(readSafeRegularFileText(file, root, 1024)).toBe(INSIDE);
    expect(io.openFlags).toHaveLength(1);
    const flags = io.openFlags[0] as number;
    expect(flags & io.nonBlock).toBe(io.nonBlock);
    expect(flags & io.noCtty).toBe(io.noCtty);
  });

  it.skipIf(process.platform === "win32")(
    "a regular file replaced by a FIFO between the check and the open neither blocks nor is read",
    () => {
      const { root, file } = makeFixture("fifo");
      let releaser: ChildProcess | undefined;
      io.beforeOpen = () => {
        unlinkSync(file);
        const made = spawnSync("mkfifo", [file], { shell: false });
        if (made.status !== 0) throw new Error("mkfifo failed");
        // Releases a reader stuck in a blocking open(2), so a regression fails
        // the timing assertion instead of hanging the worker.
        releaser = startFifoReleaser(file, 2_500);
      };
      try {
        const start = performance.now();
        expect(readSafeRegularFileText(file, root, 1024)).toBeNull();
        expect(performance.now() - start).toBeLessThan(1_500);
        expect(io.completed).toBe(1);
      } finally {
        releaser?.kill();
      }
    },
    10_000,
  );
});

describe("readSafeRegularFileText descriptor location (Linux procfs)", () => {
  /** The reader sees Linux; `/proc/self/fd/<fd>` answers what the kernel would. */
  function presentLinux(link?: (fd: number) => string | Error, mounted = true): void {
    stubPlatform("linux");
    io.proc = {
      mounted,
      dir: createTempDir("fake-proc-fd"),
      link: link ?? (() => io.openedReal ?? new Error("nothing opened")),
    };
  }

  it("refuses a file reached through a directory toggled between a link and a real directory around realpath", () => {
    const fixture = makeFixture("toggle");
    const toggle = makeToggle(fixture);
    presentLinux();
    // lstat and open see the link (the outside file, same identity), realpath
    // sees the real directory: every path-based check passes.
    toggle.toLink();
    io.beforeRealpath = toggle.toReal;
    io.beforeOpen = toggle.toLink;

    expect(readSafeRegularFileText(fixture.file, fixture.root, 1024)).toBeNull();
    expect(io.completed).toBe(2);
    expect(io.procReadlinks).toHaveLength(1);
  });

  it("reads the file when the kernel reports the verified path for the descriptor (control)", () => {
    const fixture = makeFixture("match");
    presentLinux();
    expect(readSafeRegularFileText(fixture.file, fixture.root, 1024)).toBe(INSIDE);
    expect(io.procReadlinks).toHaveLength(1);
    expect(io.procReadlinks[0]).toMatch(/^\/proc\/self\/fd\/\d+$/);
  });

  it("refuses a file deleted after the open (the kernel appends a suffix to its path)", () => {
    const fixture = makeFixture("deleted");
    presentLinux(() => `${realpathSync.native(fixture.file)} (deleted)`);
    expect(readSafeRegularFileText(fixture.file, fixture.root, 1024)).toBeNull();
  });

  it("a readlink failure while procfs is mounted is a rejection, not a silent fallback", () => {
    const fixture = makeFixture("proc-error");
    presentLinux(() => new Error("ENAMETOOLONG"));
    expect(readSafeRegularFileText(fixture.file, fixture.root, 1024)).toBeNull();
    expect(io.procReadlinks).toHaveLength(1);
  });

  it("falls back to the path checks when procfs is not mounted at all", () => {
    const fixture = makeFixture("no-proc");
    presentLinux(() => new Error("ENOENT"), false);
    expect(readSafeRegularFileText(fixture.file, fixture.root, 1024)).toBe(INSIDE);
  });

  it("does not consult procfs where there is no descriptor path to compare (not Linux)", () => {
    const fixture = makeFixture("not-linux");
    presentLinux(() => "/somewhere/else");
    stubPlatform("darwin");
    expect(readSafeRegularFileText(fixture.file, fixture.root, 1024)).toBe(INSIDE);
    expect(io.procReadlinks).toHaveLength(0);
  });

  it("reads an ordinary file on this host (the real kernel answers on Linux)", () => {
    const fixture = makeFixture("host");
    expect(readSafeRegularFileText(fixture.file, fixture.root, 1024)).toBe(INSIDE);
  });
});
