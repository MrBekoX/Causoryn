/**
 * Built-in language health for `causoryn doctor`: Java, Kotlin and PHP are
 * analyzed by a worker that ships inside the package (the tree-sitter worker
 * bundle, the runtime wasm and one grammar file per language), so they need no
 * toolchain on the machine. This check is read-only. It looks at the files
 * below `dist/` of the package root (and of the staged runtime copy when one
 * exists) and reports a missing or changed file by its file name, never by a
 * path.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
} from "node:fs";
import path from "node:path";

import {
  BUILT_IN_LANGUAGE_IDS,
  type BuiltInLanguageId,
  type DoctorBuiltInLanguageStatus,
} from "./types.js";

export interface TreeSitterAssetPin {
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Size and SHA-256 of the files the worker loads from `dist/tree-sitter/`.
 * These values are the pins of `native/tree-sitter-worker/grammars.lock.json`;
 * a test keeps the two in step.
 */
export const TREE_SITTER_ASSET_PINS = {
  "web-tree-sitter.wasm": {
    bytes: 210688,
    sha256: "488beeff7adb7fd7e21e97cc29a43dc6d031977755eda892d6d96c7f456cfdec",
  },
  "tree-sitter-java.wasm": {
    bytes: 414641,
    sha256: "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4",
  },
  "tree-sitter-kotlin.wasm": {
    bytes: 3441042,
    sha256: "7009d69453bc8735e438b2818a633efb21c88f99782769abba60dffedfab73f7",
  },
  "tree-sitter-php.wasm": {
    bytes: 1059543,
    sha256: "481279390e8643a5072d86662c393961102ee97f69feaedf34082a3a88f223ec",
  },
} as const satisfies Readonly<Record<string, TreeSitterAssetPin>>;

type TreeSitterAssetName = keyof typeof TREE_SITTER_ASSET_PINS;

const WORKER_BUNDLE_NAME = "tree-sitter-worker.mjs";
const BUNDLE_MANIFEST_NAME = "bundle-manifest.json";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_WORKER_BUNDLE_BYTES = 64 * 1024 * 1024;

const GRAMMAR_FILE: Readonly<Record<BuiltInLanguageId, TreeSitterAssetName>> = {
  java: "tree-sitter-java.wasm",
  kotlin: "tree-sitter-kotlin.wasm",
  php: "tree-sitter-php.wasm",
};

type FileProblem = "missing" | "not-regular" | "empty" | "size" | "hash";

const PROBLEM_TEXT: Readonly<Record<FileProblem, string>> = {
  missing: "is missing",
  "not-regular": "is not a regular file",
  empty: "was changed (its size is 0 bytes)",
  size: "was changed (its size differs from the pinned value)",
  hash: "was changed (its SHA-256 differs from the pinned value)",
};

const NO_FOLLOW_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * SHA-256 of the next `bytes` bytes of an open descriptor, or `null` when the file ends early or
 * has more bytes than that (it changed while it was read).
 */
function hashDescriptor(fd: number, bytes: number): string | null {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, bytes + 1));
  let total = 0;
  while (total <= bytes) {
    const read = readSync(fd, chunk, 0, Math.min(chunk.length, bytes + 1 - total), total);
    if (read === 0) break;
    hash.update(chunk.subarray(0, read));
    total += read;
  }
  return total === bytes ? hash.digest("hex") : null;
}

/**
 * What one listing of a directory says about an entry: a plain file, a link (also any Windows reparse
 * point), anything else (a directory...), or "unlisted" when the directory could not be listed.
 */
type EntryKind = "file" | "link" | "other" | "unlisted";

/** The listing of a directory: its entries, "denied" when it exists but may not be listed, or null when it cannot be read at all. */
type Listing = ReadonlyMap<string, EntryKind> | "denied" | null;

/**
 * The kind of every entry of `dir` from one directory listing. The kind comes from the listing
 * itself, so no path is looked at before it is opened. A directory that may be searched but not
 * listed (EACCES, EPERM) is "denied": its files are then opened directly, one by one.
 */
function listEntryKinds(dir: string): Listing {
  try {
    const kinds = new Map<string, EntryKind>();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      kinds.set(entry.name, entry.isSymbolicLink() ? "link" : entry.isFile() ? "file" : "other");
    }
    return kinds;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EACCES" || code === "EPERM" ? "denied" : null;
  }
}

function kindFromListing(listing: Listing, name: string): EntryKind | undefined {
  if (listing === null) return undefined;
  return listing === "denied" ? "unlisted" : listing.get(name);
}

/**
 * Settles an entry the listing calls a link. Windows lists every reparse point as a link: a symlink
 * or a junction, but also a data file that carries another tag (a deduplicated file, a cloud
 * placeholder). `readlink` succeeds for a symlink and for a junction to a drive-letter path, and fails
 * with EINVAL for the rest; it opens the entry itself, never its target, and returns the target as
 * text that is discarded. Such a link is never opened. An EINVAL entry goes on to the open and the
 * identity check after it, which decide what it is; that includes a mount-point junction to a volume
 * GUID path, which the open follows (to a local volume only) before the descriptor checks reject it.
 */
function settleListedLink(filePath: string): FileProblem | null {
  try {
    readlinkSync(filePath);
    return "not-regular";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EINVAL") return null;
    return code === "ENOENT" ? "missing" : "not-regular";
  }
}

/**
 * Names why a file could not be opened. The path is looked at only to choose the message; it is
 * never used afterwards. A wrong size is "changed" even though the file cannot be read.
 */
function classifyOpenFailure(filePath: string, pin: TreeSitterAssetPin, error: unknown): FileProblem {
  // A link swapped in after the listing is refused by the open (ELOOP) where the platform has O_NOFOLLOW.
  if ((error as NodeJS.ErrnoException).code === "ELOOP") return "not-regular";
  try {
    const atPath = lstatSync(filePath, { bigint: true });
    if (atPath.isSymbolicLink() || !atPath.isFile()) return "not-regular";
    return atPath.size === BigInt(pin.bytes) ? "missing" : "size";
  } catch {
    return "missing";
  }
}

/**
 * Checks one pinned file through a single descriptor. `kind` is the entry kind from the directory
 * listing: a missing entry is reported as missing, and a link that `readlink` confirms or another
 * non-file is rejected without being opened (an open would follow a link, on Windows also to a network share). A plain
 * file, a listed link that is no real link, and any file of a directory that could not be listed
 * are opened (a link is not followed where the platform allows). The descriptor must be a
 * regular file; the path is then looked at once, after the open, and must still be that same file
 * (same device and file ID, not a link), and the descriptor must have exactly the pinned size. The
 * bytes are hashed from the descriptor, so a file swapped in after the open is never the one that
 * is hashed, and a link swapped in before it is rejected before any read.
 */
function checkPinnedFile(filePath: string, pin: TreeSitterAssetPin, kind: EntryKind | undefined): FileProblem | null {
  if (kind === undefined) return "missing";
  if (kind === "other") return "not-regular";
  if (kind === "link") {
    const linkProblem = settleListedLink(filePath);
    if (linkProblem !== null) return linkProblem;
  }
  let fd: number;
  try {
    fd = openSync(filePath, NO_FOLLOW_READ_FLAGS);
  } catch (error) {
    return classifyOpenFailure(filePath, pin, error);
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return "not-regular";
    // bigint stats: a 64-bit NTFS file ID does not survive a double.
    const atPath = lstatSync(filePath, { bigint: true });
    if (atPath.isSymbolicLink() || !atPath.isFile()) return "not-regular";
    if (atPath.ino !== 0n && (atPath.dev !== opened.dev || atPath.ino !== opened.ino)) return "not-regular";
    if (opened.size !== BigInt(pin.bytes)) return "size";
    const digest = hashDescriptor(fd, pin.bytes);
    if (digest === null) return "size";
    return digest === pin.sha256 ? null : "hash";
  } catch {
    return "missing";
  } finally {
    closeSync(fd);
  }
}

interface WorkerManifestPin {
  readonly sha256: string;
  readonly bytes?: number;
}

type WorkerManifestPinResult =
  | { readonly kind: "absent" }
  | { readonly kind: "unpinned" }
  | { readonly kind: "invalid" }
  | ({ readonly kind: "pinned" } & WorkerManifestPin);

function readExactDescriptor(fd: number, bytes: number): Buffer | null {
  const out = Buffer.allocUnsafe(bytes);
  const probe = Buffer.allocUnsafe(1);
  let total = 0;
  while (total < bytes) {
    const read = readSync(fd, out, total, Math.min(READ_CHUNK_BYTES, bytes - total), total);
    if (read === 0) return null;
    total += read;
  }
  const extra = readSync(fd, probe, 0, 1, total);
  return extra === 0 ? out : null;
}

function parseWorkerManifestPin(raw: Buffer): WorkerManifestPinResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return { kind: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "invalid" };
  }
  const files = (parsed as Record<string, unknown>)["files"];
  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    return { kind: "invalid" };
  }
  const entry = (files as Record<string, unknown>)[WORKER_BUNDLE_NAME];
  if (entry === undefined) return { kind: "unpinned" };
  if (typeof entry === "string") {
    return SHA256_HEX_PATTERN.test(entry)
      ? { kind: "pinned", sha256: entry.toLowerCase() }
      : { kind: "invalid" };
  }
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    const sha256 = record["sha256"];
    const bytes = record["bytes"];
    if (typeof sha256 !== "string" || !SHA256_HEX_PATTERN.test(sha256)) {
      return { kind: "invalid" };
    }
    if (bytes !== undefined && (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0)) {
      return { kind: "invalid" };
    }
    return {
      kind: "pinned",
      sha256: sha256.toLowerCase(),
      ...(bytes === undefined ? {} : { bytes }),
    };
  }
  return { kind: "invalid" };
}

/**
 * Reads `dist/bundle-manifest.json` through one descriptor to obtain the pinned
 * SHA-256 (and optional byte size) for `tree-sitter-worker.mjs`. Missing manifest
 * returns `absent`; a present but corrupt/symlink/oversized manifest fails closed.
 */
function readWorkerManifestPin(distDir: string, distListing: Listing): WorkerManifestPinResult {
  const kind = kindFromListing(distListing, BUNDLE_MANIFEST_NAME);
  if (kind === undefined) return { kind: "absent" };
  if (kind === "other") return { kind: "invalid" };
  const manifestPath = path.join(distDir, BUNDLE_MANIFEST_NAME);
  if (kind === "link") {
    const linkProblem = settleListedLink(manifestPath);
    if (linkProblem !== null) return linkProblem === "missing" ? { kind: "absent" } : { kind: "invalid" };
  }
  let fd: number;
  try {
    fd = openSync(manifestPath, NO_FOLLOW_READ_FLAGS);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid" };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size === 0n || opened.size > BigInt(MAX_MANIFEST_BYTES)) {
      return { kind: "invalid" };
    }
    const atPath = lstatSync(manifestPath, { bigint: true });
    if (atPath.isSymbolicLink() || !atPath.isFile()) return { kind: "invalid" };
    if (atPath.ino !== 0n && (atPath.dev !== opened.dev || atPath.ino !== opened.ino)) {
      return { kind: "invalid" };
    }
    const raw = readExactDescriptor(fd, Number(opened.size));
    if (raw === null) return { kind: "invalid" };
    return parseWorkerManifestPin(raw);
  } catch {
    return { kind: "invalid" };
  } finally {
    closeSync(fd);
  }
}

function classifyWorkerOpenFailure(
  filePath: string,
  expectedBytes: number | undefined,
  error: unknown,
): FileProblem {
  if ((error as NodeJS.ErrnoException).code === "ELOOP") return "not-regular";
  try {
    const atPath = lstatSync(filePath, { bigint: true });
    if (atPath.isSymbolicLink() || !atPath.isFile()) return "not-regular";
    if (atPath.size === 0n) return "empty";
    if (expectedBytes !== undefined && atPath.size !== BigInt(expectedBytes)) return "size";
    return "missing";
  } catch {
    return "missing";
  }
}

/**
 * Checks `dist/tree-sitter-worker.mjs` through one descriptor: must be a regular
 * non-symlink file with non-zero size, and when `pin` is present from
 * `dist/bundle-manifest.json`, its size (if pinned) and SHA-256 must match.
 */
function checkWorkerBundle(
  filePath: string,
  kind: EntryKind | undefined,
  pin: WorkerManifestPin | undefined,
): FileProblem | null {
  if (kind === undefined) return "missing";
  if (kind === "other") return "not-regular";
  if (kind === "link") {
    const linkProblem = settleListedLink(filePath);
    if (linkProblem !== null) return linkProblem;
  }
  let fd: number;
  try {
    fd = openSync(filePath, NO_FOLLOW_READ_FLAGS);
  } catch (error) {
    return classifyWorkerOpenFailure(filePath, pin?.bytes, error);
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return "not-regular";
    const atPath = lstatSync(filePath, { bigint: true });
    if (atPath.isSymbolicLink() || !atPath.isFile()) return "not-regular";
    if (atPath.ino !== 0n && (atPath.dev !== opened.dev || atPath.ino !== opened.ino)) return "not-regular";
    if (opened.size === 0n) return "empty";
    if (opened.size > BigInt(MAX_WORKER_BUNDLE_BYTES)) return "size";
    if (pin !== undefined) {
      if (pin.bytes !== undefined && opened.size !== BigInt(pin.bytes)) return "size";
      const digest = hashDescriptor(fd, Number(opened.size));
      if (digest === null) return "size";
      return digest === pin.sha256 ? null : "hash";
    }
    return null;
  } catch {
    return "missing";
  } finally {
    closeSync(fd);
  }
}

interface RootProblems {
  readonly shared: readonly string[];
  readonly grammar: Readonly<Record<BuiltInLanguageId, string | null>>;
}

function describeProblem(name: string, problem: FileProblem, suffix: string): string {
  return `${name} ${PROBLEM_TEXT[problem]}${suffix}`;
}

function inspectRoot(rootDir: string, suffix: string): RootProblems {
  const distDir = path.join(rootDir, "dist");
  const assetsDir = path.join(distDir, "tree-sitter");
  const listing = listEntryKinds(assetsDir);
  const runtimeProblem = checkPinnedFile(
    path.join(assetsDir, "web-tree-sitter.wasm"),
    TREE_SITTER_ASSET_PINS["web-tree-sitter.wasm"],
    kindFromListing(listing, "web-tree-sitter.wasm"),
  );
  const grammar = {} as Record<BuiltInLanguageId, string | null>;
  for (const id of BUILT_IN_LANGUAGE_IDS) {
    const name = GRAMMAR_FILE[id];
    const problem = checkPinnedFile(path.join(assetsDir, name), TREE_SITTER_ASSET_PINS[name], kindFromListing(listing, name));
    grammar[id] = problem === null ? null : describeProblem(name, problem, suffix);
  }

  const distListing = listEntryKinds(distDir);
  const manifestPin = readWorkerManifestPin(distDir, distListing);
  const bundleProblem = checkWorkerBundle(
    path.join(distDir, WORKER_BUNDLE_NAME),
    kindFromListing(distListing, WORKER_BUNDLE_NAME),
    manifestPin.kind === "pinned" ? manifestPin : undefined,
  );

  const shared: string[] = [];
  if (bundleProblem !== null) shared.push(describeProblem(WORKER_BUNDLE_NAME, bundleProblem, suffix));
  if (manifestPin.kind === "invalid") {
    shared.push(`${BUNDLE_MANIFEST_NAME} is invalid or unreadable (cannot verify ${WORKER_BUNDLE_NAME})${suffix}`);
  }
  if (runtimeProblem !== null) shared.push(describeProblem("web-tree-sitter.wasm", runtimeProblem, suffix));
  return { shared, grammar };
}

/**
 * Inspects the shipped tree-sitter files of `packageRoot` and, when given, of the
 * staged runtime copy. Every language gets the shared problems (worker bundle,
 * runtime wasm) plus the problem of its own grammar file.
 */
export function inspectBuiltInLanguages(
  packageRoot: string,
  stagedRuntimeDir: string | null,
): Record<BuiltInLanguageId, DoctorBuiltInLanguageStatus> {
  const roots = [inspectRoot(packageRoot, "")];
  if (stagedRuntimeDir !== null) roots.push(inspectRoot(stagedRuntimeDir, " (staged runtime copy)"));
  const out = {} as Record<BuiltInLanguageId, DoctorBuiltInLanguageStatus>;
  for (const id of BUILT_IN_LANGUAGE_IDS) {
    const problems: string[] = [];
    for (const root of roots) {
      problems.push(...root.shared);
      const own = root.grammar[id];
      if (own !== null) problems.push(own);
    }
    out[id] =
      problems.length === 0
        ? {
            id,
            toolchainRequired: false,
            status: "ok",
            mode: "built-in",
            problems,
            detail: `${GRAMMAR_FILE[id]} and the worker files are present and unchanged`,
          }
        : {
            id,
            toolchainRequired: false,
            status: "warn",
            mode: "l0-l1-fallback",
            problems,
            detail: `${problems.join("; ")} — this language falls back to L0/L1 file-level analysis until the package is reinstalled`,
          };
  }
  return out;
}

export function hasBuiltInLanguageWarn(
  languages: Readonly<Record<BuiltInLanguageId, DoctorBuiltInLanguageStatus>>,
): boolean {
  return BUILT_IN_LANGUAGE_IDS.some((id) => languages[id].status === "warn");
}
