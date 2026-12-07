import {
  appendFileSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { writeTreeSitterAssets } from "../packages/causoryn/test/helpers/tree-sitter-assets.js";

/** The `fs` calls of the module under test, in order (the real calls still run). */
const calls = vi.hoisted((): string[] => []);
/** The file name each opened descriptor belongs to. */
const nameOfFd = vi.hoisted(() => new Map<number, string>());
/** File names whose open fails (the real call is not made), as a file that exists but cannot be read. */
const failOpenFor = vi.hoisted(() => new Set<string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const openSync = ((target: unknown, flags?: unknown, mode?: unknown) => {
    calls.push(`open:${typeof target === "string" ? path.basename(target) : "fd"}:${String(flags)}`);
    if (typeof target === "string" && failOpenFor.has(path.basename(target))) {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    const fd = (actual.openSync as (...args: unknown[]) => number)(target, flags, mode);
    if (typeof target === "string") nameOfFd.set(fd, path.basename(target));
    return fd;
  }) as typeof actual.openSync;
  const readFileSync = ((target: unknown, options?: unknown) => {
    calls.push(`readFile:${typeof target === "string" ? "path" : "fd"}`);
    return (actual.readFileSync as (...args: unknown[]) => unknown)(target, options);
  }) as typeof actual.readFileSync;
  const readSync = ((...args: unknown[]) => {
    calls.push(`readSync:${nameOfFd.get(args[0] as number) ?? "unknown"}`);
    return (actual.readSync as (...rest: unknown[]) => number)(...args);
  }) as typeof actual.readSync;
  const patched = { ...actual, openSync, readFileSync, readSync };
  return { ...patched, default: patched };
});

const { inspectBuiltInLanguages } = await import("../packages/causoryn/src/doctor-tree-sitter.js");

/**
 * The doctor reads each pinned file through one descriptor: it opens the file first (without
 * following a link where the platform allows), checks that descriptor, and hashes from it. It
 * never reads a file by its path after a path-based check, so a file swapped in between can never
 * be the one that is hashed.
 */

const tempDirs: string[] = [];

function makePackage(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-doctor-ts-fd-")));
  tempDirs.push(dir);
  writeTreeSitterAssets(dir);
  return dir;
}

afterEach(() => {
  calls.length = 0;
  nameOfFd.clear();
  failOpenFor.clear();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("doctor: pinned tree-sitter files are read through one descriptor", () => {
  it("opens each pinned file before reading it, never follows a link where the platform allows, and never reads by path", () => {
    const root = makePackage();
    calls.length = 0;
    const result = inspectBuiltInLanguages(root, null);
    for (const language of ["java", "kotlin", "php"] as const) expect(result[language].status).toBe("ok");

    expect(calls).not.toContain("readFile:path");
    const wasm = calls.filter((call) => call.startsWith("open:") && call.includes(".wasm:"));
    expect(wasm.map((call) => call.split(":")[1]).sort()).toEqual([
      "tree-sitter-java.wasm",
      "tree-sitter-kotlin.wasm",
      "tree-sitter-php.wasm",
      "web-tree-sitter.wasm",
    ]);
    if (fsConstants.O_NOFOLLOW !== undefined) {
      for (const call of wasm) {
        expect(Number(call.split(":")[2]) & fsConstants.O_NOFOLLOW, call).toBe(fsConstants.O_NOFOLLOW);
      }
    }
    // Every file is read after it was opened.
    for (const name of ["tree-sitter-java.wasm", "tree-sitter-kotlin.wasm", "tree-sitter-php.wasm", "web-tree-sitter.wasm"]) {
      expect(calls, name).toContain(`readSync:${name}`);
    }
  });

  it("does not read a pinned file when its size already differs from the pin", () => {
    const root = makePackage();
    appendFileSync(path.join(root, "dist", "tree-sitter", "tree-sitter-java.wasm"), Buffer.from([0]));
    calls.length = 0;
    const result = inspectBuiltInLanguages(root, null);
    expect(result.java.problems).toEqual(["tree-sitter-java.wasm was changed (its size differs from the pinned value)"]);
    expect(calls).not.toContain("readSync:tree-sitter-java.wasm");
    expect(calls).toContain("readSync:tree-sitter-php.wasm"); // a file of the right size is still hashed
  });

  it("names a directory in place of a grammar file as not a regular file, by file name only", () => {
    const root = makePackage();
    const target = path.join(root, "dist", "tree-sitter", "tree-sitter-kotlin.wasm");
    rmSync(target);
    mkdirSync(target);
    const result = inspectBuiltInLanguages(root, null);
    expect(result.kotlin.status).toBe("warn");
    expect(result.kotlin.problems).toEqual(["tree-sitter-kotlin.wasm is not a regular file"]);
    expect(result.java.status).toBe("ok");
  });

  it("names a dangling link in place of a grammar file as not a regular file", () => {
    const root = makePackage();
    const target = path.join(root, "dist", "tree-sitter", "tree-sitter-php.wasm");
    rmSync(target);
    try {
      symlinkSync(path.join(root, "does-not-exist.wasm"), target, "file");
    } catch {
      return; // Creating a symbolic link is not permitted on this machine.
    }
    const result = inspectBuiltInLanguages(root, null);
    expect(result.php.problems).toEqual(["tree-sitter-php.wasm is not a regular file"]);
  });

  it("never opens a link in place of a grammar file, nor the file it points to", () => {
    const root = makePackage();
    const assets = path.join(root, "dist", "tree-sitter");
    const target = path.join(assets, "tree-sitter-php.wasm");
    const elsewhere = path.join(root, "elsewhere.wasm");
    renameSync(target, elsewhere);
    try {
      symlinkSync(elsewhere, target, "file");
    } catch {
      return; // Creating a symbolic link is not permitted on this machine.
    }
    calls.length = 0;
    const result = inspectBuiltInLanguages(root, null);
    expect(result.php.problems).toEqual(["tree-sitter-php.wasm is not a regular file"]);
    expect(result.java.status).toBe("ok");
    expect(calls.filter((call) => call.startsWith("open:tree-sitter-php.wasm:") || call.startsWith("open:elsewhere.wasm:"))).toEqual([]);
    expect(calls).not.toContain("readSync:tree-sitter-php.wasm");
  });

  it("reports a file of the wrong size that cannot be read as changed, not as missing", () => {
    const root = makePackage();
    appendFileSync(path.join(root, "dist", "tree-sitter", "tree-sitter-java.wasm"), Buffer.from([0]));
    failOpenFor.add("tree-sitter-java.wasm");
    const result = inspectBuiltInLanguages(root, null);
    expect(result.java.status).toBe("warn");
    expect(result.java.problems).toEqual(["tree-sitter-java.wasm was changed (its size differs from the pinned value)"]);
  });

  it("still reports a file of the right size that cannot be read as missing", () => {
    const root = makePackage();
    failOpenFor.add("tree-sitter-java.wasm");
    const result = inspectBuiltInLanguages(root, null);
    expect(result.java.problems).toEqual(["tree-sitter-java.wasm is missing"]);
    expect(result.kotlin.status).toBe("ok");
  });
});
