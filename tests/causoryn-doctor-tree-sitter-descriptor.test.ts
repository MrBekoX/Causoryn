import {
  appendFileSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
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
/** File names the listing reports as links although they are plain files (a Windows reparse point such as a dedup file). */
const listedAsLink = vi.hoisted(() => new Set<string>());
/** What `readlinkSync` does for a file name: an error code, or "link" for a real link. Other names run the real call. */
const readlinkOutcome = vi.hoisted(() => new Map<string, string>());
/** The file names `readlinkSync` was asked about. */
const readlinks = vi.hoisted((): string[] => []);
/** When set, the directory listing fails with this error code (the directory exists but cannot be listed). */
const listingFailure = vi.hoisted(() => ({ code: null as string | null }));
/** A file name whose path, once it was opened, resolves to another file (a stand-in for a swap after the open). */
const swapAfterOpen = vi.hoisted(() => ({ name: null as string | null, replacement: "" }));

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
    const name = typeof target === "string" ? path.basename(target) : "fd";
    calls.push(`lstat:${name}`);
    const opened = [...nameOfFd.values()].includes(name);
    const where = opened && name === swapAfterOpen.name ? swapAfterOpen.replacement : target;
    return (actual.lstatSync as (...args: unknown[]) => unknown)(where, options);
  }) as typeof actual.lstatSync;
  // Path checks other than lstat: none may come before an open.
  const recordedPathCheck = (member: "stat" | "exists" | "access") =>
    ((target: unknown, ...rest: unknown[]) => {
      calls.push(`${member}:${typeof target === "string" ? path.basename(target) : "fd"}`);
      return (actual[`${member}Sync` as "statSync"] as (...args: unknown[]) => unknown)(target, ...rest);
    }) as never;
  const readlinkSync = ((target: unknown, options?: unknown) => {
    const name = typeof target === "string" ? path.basename(target) : "fd";
    readlinks.push(name);
    const outcome = readlinkOutcome.get(name);
    if (outcome === "link") return "somewhere";
    if (outcome !== undefined) throw Object.assign(new Error(`${outcome}: readlink`), { code: outcome });
    return (actual.readlinkSync as (...args: unknown[]) => unknown)(target, options);
  }) as typeof actual.readlinkSync;
  const readdirSync = ((target: unknown, options?: unknown) => {
    calls.push(`readdir:${typeof target === "string" ? path.basename(target) : "fd"}`);
    if (listingFailure.code !== null) {
      throw Object.assign(new Error(`${listingFailure.code}: scandir`), { code: listingFailure.code });
    }
    const listing = (actual.readdirSync as (...args: unknown[]) => unknown)(target, options) as unknown[];
    onListed.fn?.();
    return listing.map((entry) => {
      const name = (entry as { name?: unknown }).name;
      if (typeof name !== "string" || !listedAsLink.has(name)) return entry;
      return Object.assign(Object.create(entry as object) as object, {
        isFile: () => false,
        isSymbolicLink: () => true,
      });
    });
  }) as typeof actual.readdirSync;
  const readSync = ((...args: unknown[]) => {
    calls.push(`readSync:${nameOfFd.get(args[0] as number) ?? "unknown"}`);
    return (actual.readSync as (...rest: unknown[]) => number)(...args);
  }) as typeof actual.readSync;
  const patched = {
    ...actual,
    openSync,
    readFileSync,
    readSync,
    lstatSync,
    readdirSync,
    readlinkSync,
    statSync: recordedPathCheck("stat"),
    existsSync: recordedPathCheck("exists"),
    accessSync: recordedPathCheck("access"),
  };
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
  listedAsLink.clear();
  readlinkOutcome.clear();
  readlinks.length = 0;
  listingFailure.code = null;
  swapAfterOpen.name = null;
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

  describe("a link in the listing that is not a link (a Windows reparse point such as a dedup file)", () => {
    const WASM = "tree-sitter-php.wasm";

    it("treats a listed link whose readlink reports it is no link as a file: it is opened, checked and hashed", () => {
      const root = makePackage();
      listedAsLink.add(WASM);
      readlinkOutcome.set(WASM, "EINVAL");
      const result = inspectBuiltInLanguages(root, null);
      expect(result.php.problems).toEqual([]);
      expect(result.php.status).toBe("ok");
      expect(readlinks).toEqual([WASM]);
      const opened = calls.findIndex((call) => call.startsWith(`open:${WASM}:`));
      expect(opened).toBeGreaterThan(-1);
      expect(calls.indexOf(`lstat:${WASM}`)).toBeGreaterThan(opened); // identity is still checked after the open
      expect(calls).toContain(`readSync:${WASM}`);
    });

    it("still rejects a listed link that readlink confirms, without opening it", () => {
      const root = makePackage();
      listedAsLink.add(WASM);
      readlinkOutcome.set(WASM, "link");
      const result = inspectBuiltInLanguages(root, null);
      expect(result.php.problems).toEqual([`${WASM} is not a regular file`]);
      expect(readlinks).toEqual([WASM]);
      expect(calls.filter((call) => call.includes(WASM))).toEqual([]); // no open, no lstat, no read
      expect(result.java.status).toBe("ok");
    });

    it("names a listed link that vanished as missing and one whose readlink fails otherwise as not a regular file, without opening either", () => {
      const root = makePackage();
      listedAsLink.add(WASM);
      listedAsLink.add("tree-sitter-java.wasm");
      readlinkOutcome.set(WASM, "ENOENT");
      readlinkOutcome.set("tree-sitter-java.wasm", "EACCES");
      const result = inspectBuiltInLanguages(root, null);
      expect(result.php.problems).toEqual([`${WASM} is missing`]);
      expect(result.java.problems).toEqual(["tree-sitter-java.wasm is not a regular file"]);
      expect(calls.filter((call) => call.startsWith("open:") && (call.includes(WASM) || call.includes("-java.")))).toEqual([]);
    });

    it("still rejects a listed link that is no link but is not a file either (a mount point to a directory)", () => {
      const root = makePackage();
      const target = path.join(root, "dist", "tree-sitter", WASM);
      rmSync(target);
      mkdirSync(target);
      listedAsLink.add(WASM);
      readlinkOutcome.set(WASM, "EINVAL");
      const result = inspectBuiltInLanguages(root, null);
      expect(result.php.problems).toEqual([`${WASM} is not a regular file`]);
    });

    it("still compares the identity of a file that came from a listed link, and never reads a changed one", () => {
      const root = makePackage();
      listedAsLink.add(WASM);
      readlinkOutcome.set(WASM, "EINVAL");
      appendFileSync(path.join(root, "dist", "tree-sitter", WASM), Buffer.from([0]));
      const result = inspectBuiltInLanguages(root, null);
      expect(result.php.problems).toEqual([`${WASM} was changed (its size differs from the pinned value)`]);
      expect(calls).not.toContain(`readSync:${WASM}`);
    });

    it("asks readlink about no entry that the listing reports as a file", () => {
      const root = makePackage();
      inspectBuiltInLanguages(root, null);
      expect(readlinks).toEqual([]);
    });
  });

  describe("a directory that cannot be listed but can be searched", () => {
    for (const code of ["EACCES", "EPERM"]) {
      it(`opens each pinned file directly when the listing fails with ${code}, and reports a healthy tree as ok`, () => {
        const root = makePackage();
        listingFailure.code = code;
        const result = inspectBuiltInLanguages(root, null);
        for (const language of ["java", "kotlin", "php"] as const) {
          expect(result[language].problems, language).toEqual([]);
          expect(result[language].status, language).toBe("ok");
        }
        const wasm = calls.filter((call) => call.startsWith("open:") && call.includes(".wasm:"));
        expect(wasm).toHaveLength(4);
        if (fsConstants.O_NOFOLLOW !== undefined) {
          for (const call of wasm) expect(Number(call.split(":")[2]) & fsConstants.O_NOFOLLOW, call).toBe(fsConstants.O_NOFOLLOW);
        }
        // Each file still gets the identity check after its open, before any read.
        for (const name of ["tree-sitter-java.wasm", "tree-sitter-kotlin.wasm", "tree-sitter-php.wasm", "web-tree-sitter.wasm"]) {
          const opened = calls.findIndex((call) => call.startsWith(`open:${name}:`));
          expect(calls.indexOf(`lstat:${name}`), name).toBeGreaterThan(opened);
          expect(calls.indexOf(`readSync:${name}`), name).toBeGreaterThan(calls.indexOf(`lstat:${name}`));
        }
        expect(readlinks).toEqual([]);
      });
    }

    it("still names a missing, resized or changed file by its kind when the directory cannot be listed", () => {
      const root = makePackage();
      const assets = path.join(root, "dist", "tree-sitter");
      rmSync(path.join(assets, "tree-sitter-kotlin.wasm"));
      appendFileSync(path.join(assets, "tree-sitter-java.wasm"), Buffer.from([0]));
      listingFailure.code = "EACCES";
      const result = inspectBuiltInLanguages(root, null);
      expect(result.kotlin.problems).toEqual(["tree-sitter-kotlin.wasm is missing"]);
      expect(result.java.problems).toEqual(["tree-sitter-java.wasm was changed (its size differs from the pinned value)"]);
      expect(result.php.status).toBe("ok");
    });

    it("still refuses a link in place of a grammar file when the directory cannot be listed", () => {
      const root = makePackage();
      const target = path.join(root, "dist", "tree-sitter", "tree-sitter-php.wasm");
      const elsewhere = path.join(root, "elsewhere.wasm");
      renameSync(target, elsewhere);
      try {
        symlinkSync(elsewhere, target, "file");
      } catch {
        return; // Creating a symbolic link is not permitted on this machine.
      }
      listingFailure.code = "EACCES";
      const result = inspectBuiltInLanguages(root, null);
      expect(result.php.problems).toEqual(["tree-sitter-php.wasm is not a regular file"]);
      expect(calls).not.toContain("readSync:tree-sitter-php.wasm");
      expect(result.java.status).toBe("ok");
    });

    it("keeps naming every file as missing when the directory does not exist", () => {
      const root = makePackage();
      rmSync(path.join(root, "dist", "tree-sitter"), { recursive: true, force: true });
      const result = inspectBuiltInLanguages(root, null);
      expect(result.java.problems).toContain("tree-sitter-java.wasm is missing");
      expect(calls.filter((call) => call.startsWith("open:") && call.includes(".wasm:"))).toEqual([]);
    });
  });

  describe("the identity check after the open and the absence of any path check before it", () => {
    it("rejects a path that resolves to another regular file after the open, before any read", () => {
      const root = makePackage();
      const name = "tree-sitter-php.wasm";
      const other = path.join(root, "other-regular.wasm");
      writeFileSync(other, "not the file that was opened");
      swapAfterOpen.name = name;
      swapAfterOpen.replacement = other;
      const result = inspectBuiltInLanguages(root, null);
      // The replacement is a regular file and not a link, so only the device and file ID comparison can reject it.
      expect(result.php.problems).toEqual([`${name} is not a regular file`]);
      expect(calls).toContain(`lstat:${name}`);
      expect(calls).not.toContain(`readSync:${name}`);
      expect(result.java.status).toBe("ok");
      expect(result.kotlin.status).toBe("ok");
    });

    it("looks at no path (stat, exists, access, lstat, readFile) before the file was opened", () => {
      const root = makePackage();
      calls.length = 0;
      inspectBuiltInLanguages(root, null);
      for (const name of ["tree-sitter-java.wasm", "tree-sitter-kotlin.wasm", "tree-sitter-php.wasm", "web-tree-sitter.wasm"]) {
        const opened = calls.findIndex((call) => call.startsWith(`open:${name}:`));
        expect(opened, name).toBeGreaterThan(-1);
        const before = calls.slice(0, opened).filter((call) => call.endsWith(`:${name}`));
        expect(before, name).toEqual([]);
      }
      expect(calls.filter((call) => /^(stat|exists|access):/.test(call) && call.endsWith(".wasm"))).toEqual([]);
    });

    it("looks at no path before the open when the directory cannot be listed either", () => {
      const root = makePackage();
      listingFailure.code = "EACCES";
      calls.length = 0;
      inspectBuiltInLanguages(root, null);
      for (const name of ["tree-sitter-java.wasm", "tree-sitter-kotlin.wasm", "tree-sitter-php.wasm", "web-tree-sitter.wasm"]) {
        const opened = calls.findIndex((call) => call.startsWith(`open:${name}:`));
        expect(opened, name).toBeGreaterThan(-1);
        expect(calls.slice(0, opened).filter((call) => call.endsWith(`:${name}`)), name).toEqual([]);
      }
    });
  });
});
