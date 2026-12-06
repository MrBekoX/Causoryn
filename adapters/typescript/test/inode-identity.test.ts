import * as nodeFs from "node:fs";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createNodeConfinedFsProbe } from "../src/confined-fs.js";
import { createDiskConfigReader } from "../src/tsconfig-disk.js";

/**
 * Both disk readers bind the descriptor they read to the path they checked by
 * (device, inode). On Windows a 64-bit NTFS file ID does not survive a plain
 * (number) stat: two adjacent IDs round to one double, so a file swapped in
 * around the open looked like the checked one. The adapter reaches `node:fs`
 * through `process.getBuiltinModule`, so that is what is wrapped here: it
 * reports exact IDs only to a bigint stat and the rounded double to a number
 * stat, which makes the failure deterministic on every platform.
 */

/** Two inode numbers that are equal as doubles (2^60 + 1 and 2^60 + 2 both round to 2^60). */
const INO_A = 2n ** 60n + 1n;
const INO_B = 2n ** 60n + 2n;

const io: {
  /** Exact inode reported by lstat of `lstatTarget`. */
  lstatIno: bigint | undefined;
  lstatTarget: string | undefined;
  /** Exact inode reported by fstat of any descriptor. */
  fstatIno: bigint | undefined;
} = { lstatIno: undefined, lstatTarget: undefined, fstatIno: undefined };

function withIno<T>(stats: T, exact: bigint | undefined): T {
  if (exact === undefined || typeof stats !== "object" || stats === null) return stats;
  const copy = Object.create(Object.getPrototypeOf(stats) as object) as Record<string, unknown>;
  Object.assign(copy, stats);
  copy["ino"] = typeof copy["ino"] === "bigint" ? exact : Number(exact);
  return copy as T;
}

const sameFile = (a: unknown, b: string | undefined): boolean =>
  b !== undefined && path.resolve(String(a)) === path.resolve(b);

beforeEach(() => {
  const real = process.getBuiltinModule.bind(process);
  vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) => {
    if (id !== "node:fs") return real(id as never);
    const lstatSync = ((...args: Parameters<typeof nodeFs.lstatSync>) => {
      const stats = nodeFs.lstatSync(...args);
      return sameFile(args[0], io.lstatTarget) ? withIno(stats, io.lstatIno) : stats;
    }) as typeof nodeFs.lstatSync;
    const fstatSync = ((...args: Parameters<typeof nodeFs.fstatSync>) =>
      withIno(nodeFs.fstatSync(...args), io.fstatIno)) as typeof nodeFs.fstatSync;
    return { ...nodeFs, lstatSync, fstatSync };
  }) as typeof process.getBuiltinModule);
});

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  io.lstatIno = undefined;
  io.lstatTarget = undefined;
  io.fstatIno = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeFile(name: string, content: string): { readonly root: string; readonly file: string } {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-ts-ino-")));
  dirs.push(root);
  const file = path.join(root, name);
  writeFileSync(file, content, "utf8");
  return { root, file };
}

describe("confined reader identity of 64-bit inode numbers", () => {
  const read = (file: string): ReturnType<NonNullable<ReturnType<typeof createNodeConfinedFsProbe>>["readText"]> => {
    const probe = createNodeConfinedFsProbe();
    const expected = probe?.lstat(file);
    if (probe === undefined || expected === undefined) throw new Error("probe or lstat unavailable");
    return probe.readText(file, expected, 1024);
  };

  it("refuses a descriptor whose inode differs from the checked file only below double precision", () => {
    const { file } = makeFile("a.d.ts", "export {};\n");
    io.lstatTarget = file;
    io.lstatIno = INO_A;
    io.fstatIno = INO_B;
    expect(read(file)).toEqual({ status: "unreadable" });
  });

  it("reads a descriptor that has the checked inode (control)", () => {
    const { file } = makeFile("a.d.ts", "export {};\n");
    io.lstatTarget = file;
    io.lstatIno = INO_A;
    io.fstatIno = INO_A;
    expect(read(file)).toMatchObject({ status: "ok", text: "export {};\n" });
  });

  it("keeps reading where the filesystem reports no inode numbers (zero)", () => {
    const { file } = makeFile("a.d.ts", "export {};\n");
    io.lstatTarget = file;
    io.lstatIno = 0n;
    io.fstatIno = INO_B;
    expect(read(file)).toMatchObject({ status: "ok", text: "export {};\n" });
  });
});

describe("tsconfig disk reader identity of 64-bit inode numbers", () => {
  const readConfig = (root: string): string | undefined => {
    const warnings: string[] = [];
    const reader = createDiskConfigReader(root, (message) => warnings.push(message));
    return reader?.("tsconfig.json");
  };

  it("refuses a descriptor whose inode differs from the checked file only below double precision", () => {
    const { root, file } = makeFile("tsconfig.json", "{}\n");
    io.lstatTarget = file;
    io.lstatIno = INO_A;
    io.fstatIno = INO_B;
    expect(readConfig(root)).toBeUndefined();
  });

  it("reads a descriptor that has the checked inode (control)", () => {
    const { root, file } = makeFile("tsconfig.json", "{}\n");
    io.lstatTarget = file;
    io.lstatIno = INO_A;
    io.fstatIno = INO_A;
    expect(readConfig(root)).toBe("{}\n");
  });

  it("keeps reading where the filesystem reports no inode numbers (zero)", () => {
    const { root, file } = makeFile("tsconfig.json", "{}\n");
    io.lstatTarget = file;
    io.lstatIno = 0n;
    io.fstatIno = INO_B;
    expect(readConfig(root)).toBe("{}\n");
  });
});
