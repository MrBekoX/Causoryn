/**
 * Grammar and runtime integrity. The build embeds the SHA-256 and the size of the runtime wasm and of
 * each grammar (from `grammars.lock.json`) into the bundle. Before anything is handed to the
 * WebAssembly engine, its bytes are hashed and compared with the embedded lock; a mismatch, a missing
 * file or a bundle without a lock is an integrity failure and nothing is loaded.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { TreeSitterLanguage } from "./types.js";

/** Name of the runtime wasm inside the assets directory. */
export const RUNTIME_WASM_FILE = "web-tree-sitter.wasm";

/** What the lock records about one file. */
export interface LockedFile {
  readonly sha256: string;
  readonly bytes: number;
}

/** The part of `grammars.lock.json` the worker needs, as embedded at build time. */
export interface EmbeddedLock {
  readonly runtime: Readonly<Record<string, LockedFile>>;
  readonly grammars: Readonly<Record<string, LockedFile & { readonly file: string }>>;
}

/** Replaced by the build with the embedded lock; absent when the source runs without a bundle. */
declare const __TREE_SITTER_LOCK__: EmbeddedLock | undefined;

/** The lock embedded in this bundle, or `undefined` when the code runs unbundled. */
export function embeddedLock(): EmbeddedLock | undefined {
  return typeof __TREE_SITTER_LOCK__ === "undefined" ? undefined : __TREE_SITTER_LOCK__;
}

/** Raised when an asset does not match the lock. The message names no path. */
export class IntegrityError extends Error {
  readonly code = "GRAMMAR_INTEGRITY_FAILED";
}

/** SHA-256 of `bytes` as 64 lowercase hex digits. */
export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Reads `fileName` from `assetsDir` and returns its bytes only when size and SHA-256 equal `expected`.
 * The error messages carry the file name from the lock, never an install path.
 */
export function loadVerifiedAsset(assetsDir: string, fileName: string, expected: LockedFile): Buffer {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path.join(assetsDir, fileName));
  } catch {
    throw new IntegrityError(`asset ${fileName} is missing or cannot be read`);
  }
  if (bytes.length !== expected.bytes || sha256Hex(bytes) !== expected.sha256) {
    throw new IntegrityError(`asset ${fileName} does not match the locked SHA-256`);
  }
  return bytes;
}

/** The runtime and grammar bytes of one language, both verified against `lock`. */
export interface VerifiedAssets {
  readonly runtime: Buffer;
  readonly grammar: Buffer;
}

/** Verifies the runtime wasm and the grammar of `language`; throws `IntegrityError` on any mismatch. */
export function loadVerifiedAssets(
  assetsDir: string,
  language: TreeSitterLanguage,
  grammarFile: string,
  lock: EmbeddedLock | undefined,
): VerifiedAssets {
  if (lock === undefined) throw new IntegrityError("the worker has no embedded grammar lock");
  const runtimeLock = lock.runtime[RUNTIME_WASM_FILE];
  const grammarLock = lock.grammars[language];
  if (runtimeLock === undefined || grammarLock === undefined) {
    throw new IntegrityError(`the embedded lock does not cover ${language}`);
  }
  if (grammarLock.file !== grammarFile) {
    throw new IntegrityError(`the embedded lock names ${grammarLock.file} for ${language}, not ${grammarFile}`);
  }
  // Both files are checked before either is returned, so a failure never leaves a half-loaded state.
  const runtime = loadVerifiedAsset(assetsDir, RUNTIME_WASM_FILE, runtimeLock);
  const grammar = loadVerifiedAsset(assetsDir, grammarFile, grammarLock);
  return { runtime, grammar };
}
