import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { readWorkingTreeBlob } from "../src/git/git-working-tree.js";

/**
 * Descriptor location of `readWorkingTreeBlob` on Linux. The path is verified
 * (lstat, realpath), opened, and verified again (lstat, realpath) while the
 * handle is open. A directory that is toggled between a link and a real
 * directory around those calls defeats every path-based check: the open and the
 * second lstat see the outside file (the identity of both is the handle's), the
 * realpath calls see the inside one. Only the kernel's own path of the handle
 * tells them apart. `node:fs/promises` is wrapped so one-shot hooks toggle the
 * directory at fixed points, which makes the race deterministic on every OS. A
 * host that is not Linux is made to look like Linux with a procfs stand-in that
 * answers what the kernel would: the canonical path of the file the open really
 * resolved to.
 */
const io = vi.hoisted(() => ({
  /** The path the hooks and the stand-in apply to. */
  target: undefined as string | undefined,
  /** Runs once, right before the real open of `target`. */
  beforeOpen: undefined as (() => void) | undefined,
  /** Runs right before the n-th (1-based) realpath of `target`, once the latest lstat of it has finished. */
  beforeRealpath: new Map<number, () => void>(),
  realpathCalls: 0,
  /** The latest lstat of `target`, settled. */
  pendingLstat: undefined as Promise<void> | undefined,
  /** How many hooks have run. */
  completed: 0,
  /** Canonical path of the file the open of `target` resolved to (what the kernel reports for its handle). */
  openedReal: undefined as string | undefined,
  /**
   * Stand-in for Linux procfs. `mounted`: `/proc/self/fd` is a directory;
   * `link` answers readlink of `/proc/self/fd/<fd>` (an Error is thrown).
   */
  proc: undefined as
    | { readonly mounted: boolean; readonly link: (fd: number) => string | Error; readonly dir: string }
    | undefined,
  procReadlinks: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();

  const lstat = ((...args: Parameters<typeof actual.lstat>) => {
    const target = String(args[0]);
    if (io.proc !== undefined && target === "/proc/self/fd") {
      if (!io.proc.mounted) {
        return Promise.reject(Object.assign(new Error("ENOENT: /proc/self/fd"), { code: "ENOENT" }));
      }
      return actual.lstat(io.proc.dir, args[1]);
    }
    const pending = actual.lstat(...args);
    if (target === io.target) {
      io.pendingLstat = pending.then(
        () => undefined,
        () => undefined,
      );
    }
    return pending;
  }) as typeof actual.lstat;

  const realpath = (async (...args: Parameters<typeof actual.realpath>) => {
    if (String(args[0]) === io.target) {
      io.realpathCalls += 1;
      const hook = io.beforeRealpath.get(io.realpathCalls);
      if (hook !== undefined) {
        await io.pendingLstat;
        hook();
        io.completed += 1;
      }
    }
    return actual.realpath(...args);
  }) as typeof actual.realpath;

  const open = (async (...args: Parameters<typeof actual.open>) => {
    const isTarget = String(args[0]) === io.target;
    if (isTarget && io.beforeOpen !== undefined) {
      const hook = io.beforeOpen;
      io.beforeOpen = undefined;
      hook();
      io.completed += 1;
    }
    const handle = await actual.open(...args);
    if (isTarget) io.openedReal = await actual.realpath(String(args[0]));
    return handle;
  }) as typeof actual.open;

  const readlink = (async (...args: Parameters<typeof actual.readlink>) => {
    const target = String(args[0]);
    if (io.proc !== undefined && target.startsWith("/proc/self/fd/")) {
      io.procReadlinks.push(target);
      const answer = io.proc.link(Number(target.slice("/proc/self/fd/".length)));
      if (answer instanceof Error) throw answer;
      return answer;
    }
    return actual.readlink(...args);
  }) as typeof actual.readlink;

  const overrides = { lstat, realpath, open, readlink };
  return { ...actual, default: { ...actual, ...overrides }, ...overrides };
});

const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...REAL_PLATFORM, value: platform });
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `causoryn-wtblob-loc-${prefix}-`)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  Object.defineProperty(process, "platform", REAL_PLATFORM);
  io.target = undefined;
  io.beforeOpen = undefined;
  io.beforeRealpath.clear();
  io.realpathCalls = 0;
  io.pendingLstat = undefined;
  io.completed = 0;
  io.openedReal = undefined;
  io.proc = undefined;
  io.procReadlinks.length = 0;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const INSIDE = "inside\n";
const OUTSIDE = "outside\n";
const BLOB = "sub/a.txt";

interface Fixture {
  readonly root: string;
  readonly outsideDir: string;
}

function makeFixture(label: string): Fixture {
  const root = createTempDir(`${label}-repo`);
  const outsideDir = createTempDir(`${label}-out`);
  mkdirSync(path.join(root, "sub"));
  writeFileSync(path.join(root, "sub", "a.txt"), INSIDE, "utf8");
  writeFileSync(path.join(outsideDir, "a.txt"), OUTSIDE, "utf8");
  io.target = path.resolve(root, BLOB);
  return { root, outsideDir };
}

/**
 * `<root>/sub` as a directory that can be toggled between the real directory
 * and a link to the outside directory (a junction on Windows, which needs no
 * privilege).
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

/** The reader sees Linux; `/proc/self/fd/<fd>` answers what the kernel would. */
function presentLinux(link?: (fd: number) => string | Error, mounted = true): void {
  stubPlatform("linux");
  io.proc = {
    mounted,
    dir: createTempDir("fake-proc-fd"),
    link: link ?? (() => io.openedReal ?? new Error("nothing opened")),
  };
}

describe("working-tree blob descriptor location (Linux procfs)", () => {
  it("refuses a file reached through a directory toggled between a link and a real directory around the checks", async () => {
    const fixture = makeFixture("toggle");
    const toggle = makeToggle(fixture);
    presentLinux();
    // The pre-open checks see the real directory; the open and the post-open
    // lstat see the link (the outside file, same identity as the handle); the
    // post-open realpath sees the real directory again. Without the handle
    // location check the file is returned. With it, the handle is refused as
    // soon as it is located, so the post-open realpath (and its hook) is never
    // reached.
    io.beforeOpen = toggle.toLink;
    io.beforeRealpath.set(2, toggle.toReal);

    await expect(readWorkingTreeBlob(fixture.root, BLOB, 1024)).rejects.toMatchObject({
      code: "compare/invalid-blob-path",
      message: expect.stringContaining("not at the verified path") as unknown,
    });
    expect(io.completed).toBe(1);
    expect(io.procReadlinks).toHaveLength(1);
  });

  it("reads the file when the kernel reports the verified path for the handle (control)", async () => {
    const fixture = makeFixture("match");
    presentLinux();
    await expect(readWorkingTreeBlob(fixture.root, BLOB, 1024)).resolves.toBe(INSIDE);
    expect(io.procReadlinks).toHaveLength(1);
    expect(io.procReadlinks[0]).toMatch(/^\/proc\/self\/fd\/\d+$/);
  });

  it("refuses a file deleted after the open (the kernel appends a suffix to its path)", async () => {
    const fixture = makeFixture("deleted");
    presentLinux(() => `${realpathSync.native(path.join(fixture.root, "sub", "a.txt"))} (deleted)`);
    await expect(readWorkingTreeBlob(fixture.root, BLOB, 1024)).rejects.toMatchObject({
      code: "compare/invalid-blob-path",
    });
  });

  it("a readlink failure while procfs is mounted is a rejection, not a silent fallback", async () => {
    const fixture = makeFixture("proc-error");
    presentLinux(() => new Error("ENAMETOOLONG"));
    await expect(readWorkingTreeBlob(fixture.root, BLOB, 1024)).rejects.toMatchObject({
      code: "compare/invalid-blob-path",
    });
    expect(io.procReadlinks).toHaveLength(1);
  });

  it("falls back to the path checks when procfs is not mounted at all", async () => {
    const fixture = makeFixture("no-proc");
    presentLinux(() => new Error("ENOENT"), false);
    await expect(readWorkingTreeBlob(fixture.root, BLOB, 1024)).resolves.toBe(INSIDE);
  });

  it("does not consult procfs where there is no descriptor path to compare (not Linux)", async () => {
    const fixture = makeFixture("not-linux");
    presentLinux(() => "/somewhere/else");
    stubPlatform("darwin");
    await expect(readWorkingTreeBlob(fixture.root, BLOB, 1024)).resolves.toBe(INSIDE);
    expect(io.procReadlinks).toHaveLength(0);
  });

  it("reads an ordinary file on this host (the real kernel answers on Linux)", async () => {
    const fixture = makeFixture("host");
    await expect(readWorkingTreeBlob(fixture.root, BLOB, 1024)).resolves.toBe(INSIDE);
  });
});
