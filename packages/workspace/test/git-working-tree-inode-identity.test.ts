import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { readWorkingTreeBlob } from "../src/git/git-working-tree.js";

/**
 * The working-tree blob reader binds the handle it opened to the path it
 * re-checked after the open by (device, inode). On Windows a 64-bit NTFS file
 * ID does not survive a plain (number) stat: two adjacent IDs round to one
 * double, so a file swapped in around the open looked like the opened one.
 * `node:fs/promises` is wrapped to report exact IDs only to a bigint stat and
 * the rounded double to a number stat, which makes that failure deterministic
 * on every platform.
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

const dirs: string[] = [];
afterEach(() => {
  io.lstatIno = undefined;
  io.openedIno = undefined;
  io.target = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeRepository(): { readonly root: string; readonly file: string } {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-wtblob-ino-")));
  dirs.push(root);
  const file = path.resolve(root, "a.txt");
  writeFileSync(file, "hello\n", "utf8");
  return { root, file };
}

describe("working-tree blob identity of 64-bit inode numbers", () => {
  it("refuses a file whose opened inode differs from the re-checked path only below double precision", async () => {
    const { root, file } = makeRepository();
    io.target = file;
    io.lstatIno = INO_A;
    io.openedIno = INO_B;
    await expect(readWorkingTreeBlob(root, "a.txt", 1024)).rejects.toMatchObject({
      code: "compare/invalid-blob-path",
    });
  });

  it("reads a file whose opened inode equals the re-checked path (control)", async () => {
    const { root, file } = makeRepository();
    io.target = file;
    io.lstatIno = INO_A;
    io.openedIno = INO_A;
    await expect(readWorkingTreeBlob(root, "a.txt", 1024)).resolves.toBe("hello\n");
  });

  it("keeps reading where the filesystem reports no inode numbers (zero)", async () => {
    const { root, file } = makeRepository();
    io.target = file;
    io.lstatIno = 0n;
    io.openedIno = INO_B;
    await expect(readWorkingTreeBlob(root, "a.txt", 1024)).resolves.toBe("hello\n");
  });
});
