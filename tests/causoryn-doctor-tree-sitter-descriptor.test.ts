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
/** Runs right after the directory listing of the module under test (a stand-in for a racing process). */
const onListed = vi.hoisted(() => ({ fn: null as null | (() => void) }));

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
  const lstatSync = ((target: unknown, options?: unknown) => {
    calls.push(`lstat:${typeof target === "string" ? path.basename(target) : "fd"}`);
    return (actual.lstatSync as (...args: unknown[]) => unknown)(target, options);
  }) as typeof actual.lstatSync;
  const readdirSync = ((target: unknown, options?: unknown) => {
    calls.push(`readdir:${typeof target === "string" ? path.basename(target) : "fd"}`);
    const listing = (actual.readdirSync as (...args: unknown[]) => unknown)(target, options);
    onListed.fn?.();
    return listing;
  }) as typeof actual.readdirSync;
  const readSync = ((...args: unknown[]) => {
    calls.push(`readSync:${nameOfFd.get(args[0] as number) ?? "unknown"}`);
    return (actual.readSync as (...rest: unknown[]) => number)(...args);
  }) as typeof actual.readSync;
  const patched = { ...actual, openSync, readFileSync, readSync, lstatSync, readdirSync };
  return { ...patched, default: patched };
});

const { inspectBuiltInLanguages } = await import("../packages/causoryn/src/doctor-tree-sitter.js");

/**
 * The doctor reads each pinned file through one descriptor. The kind of each entry comes from one
 * listing of the grammar directory (no stat of a path before the open); the file is then opened
 * (without following a link where the platform allows), checked through that descriptor, and
 * hashed from it. The path is looked at again only after the open, to compare its identity with the
 * descriptor, so a file swapped in between can never be the one that is hashed.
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
  onListed.fn = null;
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

  it("takes the entry kind from one listing of the directory and looks at a path only after it was opened", () => {
    const root = makePackage();
    calls.length = 0;
    const result = inspectBuiltInLanguages(root, null);
    for (const language of ["java", "kotlin", "php"] as const) expect(result[language].status).toBe("ok");

    expect(calls.filter((call) => call === "readdir:tree-sitter")).toHaveLength(1);
    for (const name of ["tree-sitter-java.wasm", "tree-sitter-kotlin.wasm", "tree-sitter-php.wasm", "web-tree-sitter.wasm"]) {
      const opened = calls.findIndex((call) => call.startsWith(`open:${name}:`));
      const identity = calls.indexOf(`lstat:${name}`);
      expect(opened, name).toBeGreaterThan(calls.indexOf("readdir:tree-sitter"));
      expect(identity, name).toBeGreaterThan(opened);
      expect(calls.indexOf(`readSync:${name}`), name).toBeGreaterThan(identity); // rejected before any read
    }
  });

  it("rejects a link found in the listing without opening or looking at it", () => {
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
    expect(calls.filter((call) => call.includes("tree-sitter-php.wasm") || call.includes("elsewhere.wasm"))).toEqual([]);
  });

  it("names a missing file from the listing without opening it", () => {
    const root = makePackage();
    rmSync(path.join(root, "dist", "tree-sitter", "tree-sitter-kotlin.wasm"));
    calls.length = 0;
    const result = inspectBuiltInLanguages(root, null);
    expect(result.kotlin.problems).toEqual(["tree-sitter-kotlin.wasm is missing"]);
    expect(calls.filter((call) => call.includes("tree-sitter-kotlin.wasm"))).toEqual([]);
  });

  it("names every grammar file as missing when the directory cannot be listed", () => {
    const root = makePackage();
    rmSync(path.join(root, "dist", "tree-sitter"), { recursive: true, force: true });
    const result = inspectBuiltInLanguages(root, null);
    for (const language of ["java", "kotlin", "php"] as const) expect(result[language].status).toBe("warn");
    expect(result.java.problems).toContain("web-tree-sitter.wasm is missing");
    expect(result.java.problems).toContain("tree-sitter-java.wasm is missing");
  });

  it("rejects a path that became a link after the listing, before any read", () => {
    const root = makePackage();
    const target = path.join(root, "dist", "tree-sitter", "tree-sitter-php.wasm");
    const elsewhere = path.join(root, "elsewhere.wasm");
    // Swap the file for a link right after the listing, as a racing process would.
    let swapped = false;
    onListed.fn = () => {
      if (swapped) return;
      swapped = true;
      renameSync(target, elsewhere);
      symlinkSync(elsewhere, target, "file");
    };
    try {
      symlinkSync(elsewhere, path.join(root, "probe.wasm"), "file");
      rmSync(path.join(root, "probe.wasm"));
    } catch {
      return; // Creating a symbolic link is not permitted on this machine.
    }
    const result = inspectBuiltInLanguages(root, null);
    expect(swapped).toBe(true);
    expect(result.php.problems).toEqual(["tree-sitter-php.wasm is not a regular file"]);
    expect(calls).not.toContain("readSync:tree-sitter-php.wasm");
    expect(result.java.status).toBe("ok");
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
