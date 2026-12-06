import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { readSafeRegularFileText } from "../src/ignore/safe-fs.js";

/**
 * `readSafeRegularFileText` binds the descriptor it read to the path it
 * checked by (device, inode). On Windows a 64-bit NTFS file ID does not
 * survive a plain (number) stat: two adjacent IDs round to one double, so a
 * file swapped in around the open looked like the checked one. `node:fs` is
 * wrapped to report exact IDs only to a bigint stat and the rounded double to
 * a number stat, which makes that failure deterministic on every platform.
 */
const io = vi.hoisted(() => ({
  /** Exact inode reported by lstat of `lstatTarget`. */
  lstatIno: undefined as bigint | undefined,
  lstatTarget: undefined as string | undefined,
  /** Exact inode reported by fstat of any descriptor. */
  fstatIno: undefined as bigint | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const withIno = <T>(stats: T, exact: bigint | undefined): T => {
    if (exact === undefined || typeof stats !== "object" || stats === null) return stats;
    const copy = Object.create(Object.getPrototypeOf(stats) as object) as Record<string, unknown>;
    Object.assign(copy, stats);
    copy["ino"] = typeof copy["ino"] === "bigint" ? exact : Number(exact);
    return copy as T;
  };
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    const stats = actual.lstatSync(...args);
    return String(args[0]) === io.lstatTarget ? withIno(stats, io.lstatIno) : stats;
  }) as typeof actual.lstatSync;
  const fstatSync = ((...args: Parameters<typeof actual.fstatSync>) =>
    withIno(actual.fstatSync(...args), io.fstatIno)) as typeof actual.fstatSync;
  return { ...actual, default: { ...actual, lstatSync, fstatSync }, lstatSync, fstatSync };
});

/** Two inode numbers that are equal as doubles (2^60 + 1 and 2^60 + 2 both round to 2^60). */
const INO_A = 2n ** 60n + 1n;
const INO_B = 2n ** 60n + 2n;

const dirs: string[] = [];
afterEach(() => {
  io.lstatIno = undefined;
  io.lstatTarget = undefined;
  io.fstatIno = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeFile(): { readonly root: string; readonly file: string } {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-safefs-ino-")));
  dirs.push(root);
  const file = path.join(root, "rules.txt");
  writeFileSync(file, "inside\n", "utf8");
  return { root, file };
}

describe("readSafeRegularFileText identity of 64-bit inode numbers", () => {
  it("refuses a descriptor whose inode differs from the checked file only below double precision", () => {
    const { root, file } = makeFile();
    io.lstatTarget = file;
    io.lstatIno = INO_A;
    io.fstatIno = INO_B;
    expect(readSafeRegularFileText(file, root, 1024)).toBeNull();
  });

  it("reads a descriptor that has the checked inode (control)", () => {
    const { root, file } = makeFile();
    io.lstatTarget = file;
    io.lstatIno = INO_A;
    io.fstatIno = INO_A;
    expect(readSafeRegularFileText(file, root, 1024)).toBe("inside\n");
  });

  it("keeps reading where the filesystem reports no inode numbers (zero)", () => {
    const { root, file } = makeFile();
    io.lstatTarget = file;
    io.lstatIno = 0n;
    io.fstatIno = INO_B;
    expect(readSafeRegularFileText(file, root, 1024)).toBe("inside\n");
  });
});
