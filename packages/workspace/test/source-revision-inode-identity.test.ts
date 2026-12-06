import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveSourceRevision } from "../src/io/source-revision.js";

/**
 * The git metadata reader binds the handle it opened to the path it checked by
 * (device, inode). On Windows a 64-bit NTFS file ID does not survive a plain
 * (number) stat: two adjacent IDs round to one double, so a file swapped in
 * between the check and the open looked like the checked one. `node:fs/promises`
 * is wrapped to report exact IDs only to a bigint stat and the rounded double
 * to a number stat, which makes that failure deterministic on every platform.
 */
const io = vi.hoisted(() => ({
  /** Exact inode reported by lstat of `target`. */
  lstatIno: undefined as bigint | undefined,
  /** Exact inode reported by the stat of a handle opened on `target`. */
  openedIno: undefined as bigint | undefined,
  target: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const withIno = <T>(stats: T, exact: bigint | undefined): T => {
    if (exact === undefined) return stats;
    const copy = Object.create(Object.getPrototypeOf(stats) as object) as Record<string, unknown>;
    Object.assign(copy, stats);
    copy["ino"] = typeof copy["ino"] === "bigint" ? exact : Number(exact);
    return copy as T;
  };
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    const stats = await actual.lstat(...args);
    return String(args[0]) === io.target ? withIno(stats, io.lstatIno) : stats;
  }) as typeof actual.lstat;
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (String(args[0]) !== io.target) return handle;
    return new Proxy(handle, {
      get(target, property) {
        if (property === "stat") {
          return async (...statArgs: Parameters<typeof handle.stat>) =>
            withIno(await target.stat(...statArgs), io.openedIno);
        }
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }) as typeof actual.open;
  return { ...actual, default: { ...actual, lstat, open }, lstat, open };
});

/** Two inode numbers that are equal as doubles (2^60 + 1 and 2^60 + 2 both round to 2^60). */
const INO_A = 2n ** 60n + 1n;
const INO_B = 2n ** 60n + 2n;
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

const dirs: string[] = [];
afterEach(() => {
  io.lstatIno = undefined;
  io.openedIno = undefined;
  io.target = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A repository whose `.git/HEAD` holds a detached commit SHA. */
function makeRepository(): { readonly root: string; readonly head: string } {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-srcrev-ino-")));
  dirs.push(root);
  mkdirSync(path.join(root, ".git"));
  const head = path.join(root, ".git", "HEAD");
  writeFileSync(head, `${HEAD_SHA}\n`, "utf8");
  return { root, head };
}

describe("source revision identity of 64-bit inode numbers", () => {
  it("does not read a HEAD whose opened inode differs from the checked one only below double precision", async () => {
    const { root, head } = makeRepository();
    io.target = head;
    io.lstatIno = INO_A;
    io.openedIno = INO_B;
    const resolution = await resolveSourceRevision(root);
    expect(resolution.sourceRevision).toBeUndefined();
  });

  it("reads a HEAD whose opened inode equals the checked one (control)", async () => {
    const { root, head } = makeRepository();
    io.target = head;
    io.lstatIno = INO_A;
    io.openedIno = INO_A;
    const resolution = await resolveSourceRevision(root);
    expect(resolution.sourceRevision).toEqual({ kind: "working-tree", head: HEAD_SHA });
  });

  it("keeps reading where the filesystem reports no inode numbers (zero)", async () => {
    const { root, head } = makeRepository();
    io.target = head;
    io.lstatIno = 0n;
    io.openedIno = INO_B;
    const resolution = await resolveSourceRevision(root);
    expect(resolution.sourceRevision).toEqual({ kind: "working-tree", head: HEAD_SHA });
  });
});
