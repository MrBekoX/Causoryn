/**
 * Vendored tree-sitter assets: the grammar files under native/tree-sitter-worker/grammars are pinned
 * by sha256 in grammars.lock.json, and the lock, package-lock.json and the installed web-tree-sitter
 * runtime must describe the same version.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WORKER_DIR = path.join(REPO_ROOT, "native", "tree-sitter-worker");

interface GrammarLock {
  readonly file: string;
  readonly repository: string;
  readonly version: string;
  readonly tag: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly abiVersion: number;
  readonly license: string;
}

interface RuntimeLock {
  readonly name: string;
  readonly version: string;
  readonly languageVersion: number;
  readonly minCompatibleLanguageVersion: number;
  readonly files: Readonly<Record<string, { readonly bytes: number; readonly sha256: string }>>;
}

interface LockFile {
  readonly schema: number;
  readonly runtime: RuntimeLock;
  readonly grammars: Readonly<Record<string, GrammarLock>>;
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Reads one unsigned LEB128 value; returns the value and the offset after it. */
function readLeb128(bytes: Uint8Array, start: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let offset = start;
  for (;;) {
    const byte = bytes[offset];
    if (byte === undefined) throw new Error("truncated LEB128 in wasm file");
    offset += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: offset };
    shift += 7;
  }
}

/** Names of the custom sections of a wasm module, from a static scan of the section headers. */
function customSectionNames(bytes: Uint8Array): string[] {
  const magic = Buffer.from(bytes.subarray(0, 4)).toString("latin1");
  if (magic !== "\0asm") throw new Error("not a wasm module");
  const names: string[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    const id = bytes[offset];
    const size = readLeb128(bytes, offset + 1);
    if (id === 0) {
      const nameLength = readLeb128(bytes, size.next);
      names.push(Buffer.from(bytes.subarray(nameLength.next, nameLength.next + nameLength.value)).toString("utf8"));
    }
    offset = size.next + size.value;
  }
  return names;
}

const lock = readJson<LockFile>(path.join(WORKER_DIR, "grammars.lock.json"));
const grammarEntries = Object.entries(lock.grammars);

describe("tree-sitter grammar lock", () => {
  it("pins java, kotlin and php", () => {
    expect(lock.schema).toBe(1);
    expect(grammarEntries.map(([name]) => name).sort()).toEqual(["java", "kotlin", "php"]);
  });

  describe.each(grammarEntries)("grammar %s", (name, grammar) => {
    const file = path.join(WORKER_DIR, ...grammar.file.split("/"));

    it("matches the pinned sha256 and byte size", () => {
      const bytes = readFileSync(file);
      expect(statSync(file).size).toBe(grammar.bytes);
      expect(bytes.length).toBe(grammar.bytes);
      expect(sha256(bytes)).toBe(grammar.sha256);
    });

    it("is a dynamically linked wasm module (dylink.0 custom section)", () => {
      expect(customSectionNames(readFileSync(file))).toContain("dylink.0");
    });

    it("has a language ABI inside the runtime window", () => {
      expect(grammar.abiVersion).toBeGreaterThanOrEqual(lock.runtime.minCompatibleLanguageVersion);
      expect(grammar.abiVersion).toBeLessThanOrEqual(lock.runtime.languageVersion);
    });

    it("downloads from the pinned GitHub release asset", () => {
      expect(grammar.license).toBe("MIT");
      expect(grammar.repository.startsWith("https://github.com/")).toBe(true);
      expect(grammar.url).toBe(`${grammar.repository}/releases/download/${grammar.tag}/tree-sitter-${name}.wasm`);
      expect(grammar.tag).toBe(`v${grammar.version}`);
    });
  });

  it("keeps the runtime window at 13..15", () => {
    expect(lock.runtime.minCompatibleLanguageVersion).toBe(13);
    expect(lock.runtime.languageVersion).toBe(15);
  });
});

describe("web-tree-sitter runtime pin", () => {
  const packageLock = readJson<{ packages: Record<string, { version?: string; integrity?: string }> }>(
    path.join(REPO_ROOT, "package-lock.json"),
  );
  const installedDir = path.join(REPO_ROOT, "node_modules", "web-tree-sitter");

  it("is declared with an exact version by the adapter package", () => {
    const adapterManifest = readJson<{ dependencies?: Record<string, string> }>(
      path.join(REPO_ROOT, "adapters", "jvm-php", "package.json"),
    );
    expect(adapterManifest.dependencies?.["web-tree-sitter"]).toBe(lock.runtime.version);
    expect(lock.runtime.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("appears in package-lock.json with the locked version", () => {
    const entry = packageLock.packages["node_modules/web-tree-sitter"];
    expect(entry?.version).toBe(lock.runtime.version);
  });

  it("is installed at the locked version", () => {
    const installed = readJson<{ name: string; version: string; license: string }>(
      path.join(installedDir, "package.json"),
    );
    expect(installed.name).toBe(lock.runtime.name);
    expect(installed.version).toBe(lock.runtime.version);
    expect(installed.license).toBe("MIT");
  });

  it("ships the runtime files that the lock hashes", () => {
    for (const [fileName, expected] of Object.entries(lock.runtime.files)) {
      const bytes = readFileSync(path.join(installedDir, fileName));
      expect(bytes.length, fileName).toBe(expected.bytes);
      expect(sha256(bytes), fileName).toBe(expected.sha256);
    }
  });

  it("reports a language version window that matches the lock", async () => {
    const runtime = await import("web-tree-sitter");
    await runtime.Parser.init({ wasmBinary: readFileSync(path.join(installedDir, "web-tree-sitter.wasm")) });
    expect(runtime.LANGUAGE_VERSION).toBe(lock.runtime.languageVersion);
    expect(runtime.MIN_COMPATIBLE_VERSION).toBe(lock.runtime.minCompatibleLanguageVersion);
  });
});
