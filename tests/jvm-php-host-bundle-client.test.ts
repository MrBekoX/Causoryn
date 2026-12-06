/**
 * The bundle client rebuilds `dist` when an artifact the clone needs is missing, or when the manifest
 * and a worker or wasm file on disk no longer agree (it does not compare the dist with the sources). The
 * Java, Kotlin and PHP worker and its four wasm files are part of that set: a `dist` built before
 * they existed has the old artifacts, so the clone used to fail with ENOENT five times instead of
 * rebuilding. The checks run on small synthetic `dist` directories.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { distNeedsBuild } from "./security-release/helpers/bundle-client.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const WASM = ["web-tree-sitter", "tree-sitter-java", "tree-sitter-kotlin", "tree-sitter-php"].map((name) => `tree-sitter/${name}.wasm`);
const FILES = [
  "mcp-server.mjs",
  "mcp-server.mjs.LEGAL.txt",
  "index-worker.mjs",
  "node_modules/better-sqlite3/package.json",
  "tree-sitter-worker.mjs",
  ...WASM,
];

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function write(dist: string, relative: string, content: string): void {
  const target = path.join(dist, ...relative.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

/** A complete synthetic dist; `skip` leaves files out, `manifestSkip` leaves manifest entries out. */
function makeDist(options: { skip?: readonly string[]; manifestSkip?: readonly string[]; stale?: string } = {}): string {
  const dist = path.join(realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-bundle-client-"))), "dist");
  roots.push(path.dirname(dist));
  mkdirSync(dist);
  const manifest: Record<string, string> = {};
  for (const relative of FILES) {
    const content = `content of ${relative}`;
    if (!(options.skip ?? []).includes(relative)) write(dist, relative, relative === options.stale ? "changed after the build" : content);
    if (!(options.manifestSkip ?? []).includes(relative)) manifest[relative] = sha256(content);
  }
  write(dist, "bundle-manifest.json", JSON.stringify({ files: manifest }));
  return dist;
}

describe("distNeedsBuild", () => {
  it("is false for a complete dist", () => {
    expect(distNeedsBuild(makeDist())).toBe(false);
  });

  it("is true when the dist directory does not exist", () => {
    expect(distNeedsBuild(path.join(os.tmpdir(), "causoryn-no-such-dist-directory"))).toBe(true);
  });

  for (const missing of ["mcp-server.mjs", "mcp-server.mjs.LEGAL.txt", "index-worker.mjs", "node_modules/better-sqlite3/package.json"]) {
    it(`is true when ${missing} is missing`, () => {
      expect(distNeedsBuild(makeDist({ skip: [missing] }))).toBe(true);
    });
  }

  it("is true when the tree-sitter worker is missing (a dist built before the worker existed)", () => {
    expect(distNeedsBuild(makeDist({ skip: ["tree-sitter-worker.mjs"] }))).toBe(true);
  });

  for (const wasm of WASM) {
    it(`is true when ${wasm} is missing`, () => {
      expect(distNeedsBuild(makeDist({ skip: [wasm] }))).toBe(true);
    });
  }

  it("is true when the manifest does not list the tree-sitter worker", () => {
    expect(distNeedsBuild(makeDist({ manifestSkip: ["tree-sitter-worker.mjs"] }))).toBe(true);
  });

  it("is true when the manifest does not list a wasm file", () => {
    expect(distNeedsBuild(makeDist({ manifestSkip: [WASM[2] as string] }))).toBe(true);
  });

  it("is true when the tree-sitter worker no longer matches the manifest (stale)", () => {
    expect(distNeedsBuild(makeDist({ stale: "tree-sitter-worker.mjs" }))).toBe(true);
  });

  it("is true when a wasm file no longer matches the manifest (stale)", () => {
    expect(distNeedsBuild(makeDist({ stale: WASM[0] as string }))).toBe(true);
  });

  it("is true when the manifest is missing or unreadable", () => {
    const dist = makeDist();
    writeFileSync(path.join(dist, "bundle-manifest.json"), "not json", "utf8");
    expect(distNeedsBuild(dist)).toBe(true);
  });
});
