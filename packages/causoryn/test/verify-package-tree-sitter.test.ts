import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/**
 * The release readiness gate (`scripts/verify-package-ready.mjs`, run by `npm pack` as `prepack`)
 * refuses a package whose tree-sitter worker is incomplete: the worker bundle or one of the four
 * wasm files missing, a manifest entry missing or stale, or a wasm that is not the one the lock
 * embedded in the worker bundle names. The source files are the build outputs of
 * `scripts/build-tree-sitter-worker.mjs`, which the test run builds first.
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(path.dirname(PKG_DIR));
const WORKER_BUILD_DIR = path.join(REPO_ROOT, "native", "tree-sitter-worker", "dist");
const VERIFY_PATH = path.join(PKG_DIR, "scripts", "verify-package-ready.mjs");

const ASSET_KEYS = [
  "tree-sitter/web-tree-sitter.wasm",
  "tree-sitter/tree-sitter-java.wasm",
  "tree-sitter/tree-sitter-kotlin.wasm",
  "tree-sitter/tree-sitter-php.wasm",
] as const;
const WORKER_KEY = "tree-sitter-worker.mjs";

interface VerifyModule {
  readonly TREE_SITTER_DIST_FILES: readonly string[];
  readonly verifyTreeSitterWorkerArtifacts: (distDir: string, manifestFiles: Record<string, string>) => void;
}

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function toPath(root: string, key: string): string {
  return path.join(root, ...key.split("/"));
}

async function loadVerify(): Promise<VerifyModule> {
  return (await import(pathToFileURL(VERIFY_PATH).href)) as VerifyModule;
}

let distDir = "";

/** A dist directory holding the real worker bundle and assets, as the package stages them. */
function stageDist(): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-verify-ts-")));
  tempDirs.push(root);
  mkdirSync(path.join(root, "tree-sitter"), { recursive: true });
  copyFileSync(path.join(WORKER_BUILD_DIR, "worker.mjs"), path.join(root, WORKER_KEY));
  for (const key of ASSET_KEYS) copyFileSync(toPath(WORKER_BUILD_DIR, key), toPath(root, key));
  return root;
}

function manifestOf(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const key of [WORKER_KEY, ...ASSET_KEYS]) files[key] = sha256(toPath(root, key));
  return files;
}

beforeEach(() => {
  distDir = stageDist();
});

describe("verify-package-ready: tree-sitter worker artifacts", () => {
  it("names the five files the package must carry", async () => {
    const mod = await loadVerify();
    expect([...mod.TREE_SITTER_DIST_FILES].sort()).toEqual([WORKER_KEY, ...ASSET_KEYS].sort());
  });

  it("accepts the worker bundle and the four assets when the manifest and the embedded lock agree", async () => {
    const mod = await loadVerify();
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifestOf(distDir))).not.toThrow();
  });

  it("fails when the worker bundle is missing", async () => {
    const mod = await loadVerify();
    const manifest = manifestOf(distDir);
    rmSync(toPath(distDir, WORKER_KEY));
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifest)).toThrow(/tree-sitter-worker\.mjs/);
  });

  for (const key of ASSET_KEYS) {
    it(`fails when ${key} is missing`, async () => {
      const mod = await loadVerify();
      const manifest = manifestOf(distDir);
      rmSync(toPath(distDir, key));
      expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifest)).toThrow(new RegExp(key.replace(".", "\\.")));
    });

    it(`fails when the manifest does not list ${key}`, async () => {
      const mod = await loadVerify();
      const manifest = manifestOf(distDir);
      delete manifest[key];
      expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifest)).toThrow(new RegExp(key.replace(".", "\\.")));
    });
  }

  it("fails when a wasm differs from the manifest hash", async () => {
    const mod = await loadVerify();
    const manifest = manifestOf(distDir);
    const target = toPath(distDir, "tree-sitter/tree-sitter-java.wasm");
    const bytes = readFileSync(target);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(target, bytes);
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifest)).toThrow(/SHA-256.*tree-sitter-java\.wasm/);
  });

  it("fails when a wasm was swapped and the manifest recomputed, because the lock embedded in the worker bundle names the original", async () => {
    const mod = await loadVerify();
    const target = toPath(distDir, "tree-sitter/tree-sitter-php.wasm");
    const bytes = readFileSync(target);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(target, bytes);
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifestOf(distDir))).toThrow(
      /tree-sitter-php\.wasm.*embedded in tree-sitter-worker\.mjs/,
    );
  });

  it("fails when a wasm holds another pinned file's bytes and the manifest is recomputed, because each wasm is checked against its OWN pin", async () => {
    const mod = await loadVerify();
    // The Kotlin hash is in the embedded lock, but it pins the Kotlin file, not the Java one.
    copyFileSync(toPath(distDir, "tree-sitter/tree-sitter-kotlin.wasm"), toPath(distDir, "tree-sitter/tree-sitter-java.wasm"));
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifestOf(distDir))).toThrow(
      /tree-sitter-java\.wasm.*embedded in tree-sitter-worker\.mjs/,
    );
  });

  it("fails when the worker bundle carries no readable lock", async () => {
    const mod = await loadVerify();
    writeFileSync(toPath(distDir, WORKER_KEY), "// a bundle that embeds no lock\n");
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifestOf(distDir))).toThrow(/lock/);
  });

  it("fails on a leftover temporary file in dist/tree-sitter/ that no hash covers", async () => {
    const mod = await loadVerify();
    writeFileSync(toPath(distDir, "tree-sitter/tree-sitter-kotlin.wasm.tmp-1234-1-abcdef"), "partial");
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifestOf(distDir))).toThrow(
      /tree-sitter-kotlin\.wasm\.tmp-1234-1-abcdef/,
    );
  });

  it("fails on an obsolete grammar file or a nested directory in dist/tree-sitter/", async () => {
    const mod = await loadVerify();
    writeFileSync(toPath(distDir, "tree-sitter/tree-sitter-ruby.wasm"), "old grammar");
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifestOf(distDir))).toThrow(/tree-sitter-ruby\.wasm/);
    rmSync(toPath(distDir, "tree-sitter/tree-sitter-ruby.wasm"));
    mkdirSync(toPath(distDir, "tree-sitter/extra"));
    expect(() => mod.verifyTreeSitterWorkerArtifacts(distDir, manifestOf(distDir))).toThrow(/extra/);
  });
});
