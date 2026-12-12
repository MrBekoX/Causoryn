import { readdirSync, statSync, type Dirent } from "node:fs";
import path from "node:path";

import { sha256Hex, utf8Encode } from "@causoryn/domain";
import {
  IGNORE_MATCH_WORK_BUDGET,
  readBoundedTextFileSync,
  type IgnoreWorkMeter,
  type WorkspaceAccessPolicy,
} from "@causoryn/workspace";

import { IndexingError } from "./errors.js";

/**
 * Dosya envanteri (TŞ v2.1 §9 "Discover → allowlist/ignore → fingerprint";
 * sprint-1 görev 6 indexing dilimi).
 *
 * Yürüme sırası deterministiktir: dizin girdileri ada göre sıralanır,
 * sonuç envanteri göreli POSIX yola göre sıralanır (TŞ §8 invariant vi).
 *
 * Güvenlik sözleşmesi (TŞ §19, SEC-07, WorkspaceAccessPolicy TOCTOU sözleşmesi;
 * CAU-02): her dosya için (1) açılıştan ÖNCE `checkFile` kararı, (2) paylaşılan
 * `readBoundedTextFileSync` ile okuma: kökten aşağı (top-down) lstat yürüyüşü
 * (ara bileşen symlink/junction ise reddedilir), `O_RDONLY | O_NOFOLLOW |
 * O_NONBLOCK | O_NOCTTY` ile tek fd, fstat kimliği (dev, ino) ön-lstat ile aynı,
 * `maxFileBytes + 1` ile sınırlı okuma, (3) fd AÇIKKEN, fd ile doğrulanmış
 * boyutla YENİDEN `checkFile` kararı, (4) yolun açma sonrası yeniden
 * doğrulanması (kimlik yine fd ile aynı olmalı). Herhangi bir uyuşmazlıkta
 * içerik kullanılmaz; dosya envantere girmez.
 */

/** Envanter girdisi: politika-izinli, okunmuş tek kaynak dosya. */
export interface InventoryEntry {
  /** Kök-göreceli POSIX yol ("src/app.ts"). */
  readonly relativePath: string;
  readonly sizeBytes: number;
  /** sha256(utf8(content)); FileRecord.contentHash ve evidence span kaynağı. */
  readonly contentHash: string;
  readonly content: string;
}

/**
 * Maximum directory nesting below the workspace root the inventory descends into.
 * Real source trees stay far below it (ignored trees such as node_modules are
 * pruned before descending); a deeper tree fails with `indexing/limit-exceeded`
 * instead of being truncated silently.
 */
export const MAX_INVENTORY_DEPTH = 256;

/**
 * Total ignore-matching work (matcher steps, summed over every policy decision)
 * one inventory run may spend (Claude Security F32). The policy bounds each ignore
 * pass by itself; this bounds the run, so a crafted .gitignore against many
 * paths cannot keep indexing busy for hours. An ordinary repository spends a
 * small fraction of it (the default rules cost a few thousand steps per
 * decision); reaching it stops the run with `indexing/limit-exceeded`.
 */
export const MAX_INVENTORY_IGNORE_WORK = 10_000_000_000;

/**
 * Paths the policy may fail to decide within its per-pass budget before the run
 * stops early. Such a path is never left out silently: the run always ends with
 * `indexing/limit-exceeded` naming how many there were; this cap only keeps a
 * crafted tree from spending the whole total budget first.
 */
const MAX_UNDECIDED_PATHS = 16;

/** Ignore-work accounting of one inventory run. */
class IgnoreWorkTally {
  readonly meter: IgnoreWorkMeter = { steps: 0, budgetDenials: 0 };
  private firstUndecided: string | undefined;

  constructor(private readonly maxWork: number) {}

  /** Called after each policy decision about `childPosix`; throws when the run must stop. */
  afterDecision(childPosix: string, deniedByBudget: boolean): void {
    if (deniedByBudget && this.firstUndecided === undefined) {
      this.firstUndecided = childPosix;
    }
    if (this.meter.steps > this.maxWork) {
      throw new IndexingError(
        "indexing/limit-exceeded",
        `ignore rule matching exceeded the total ignore matching work budget (${String(this.maxWork)} steps) of this inventory at ${childPosix}${this.undecidedNote()}; simplify the ignore patterns (.gitignore, extraIgnore) or the directory nesting`,
      );
    }
    if (this.meter.budgetDenials >= MAX_UNDECIDED_PATHS) {
      throw this.undecidedError();
    }
  }

  /** Called when the walk is complete. */
  finish(): void {
    if (this.meter.budgetDenials > 0) {
      throw this.undecidedError();
    }
  }

  private undecidedNote(): string {
    return this.meter.budgetDenials === 0
      ? ""
      : `; ${String(this.meter.budgetDenials)} path(s) could not be decided within the per-pass work budget`;
  }

  private undecidedError(): IndexingError {
    const stopped = this.meter.budgetDenials >= MAX_UNDECIDED_PATHS ? " (the walk stopped there)" : "";
    return new IndexingError(
      "indexing/limit-exceeded",
      `ignore rule matching could not decide ${String(this.meter.budgetDenials)} path(s)${stopped} within its per-pass work budget (${String(IGNORE_MATCH_WORK_BUDGET)} steps), first ${String(this.firstUndecided)}; the inventory stops instead of leaving them out silently; simplify the ignore patterns (.gitignore, extraIgnore) or the directory nesting`,
    );
  }
}

/** Whether a policy decision was a denial for running out of ignore work budget. */
function deniedByIgnoreBudget(decision: { readonly allowed: boolean; readonly rule?: string }): boolean {
  return !decision.allowed && decision.rule === "ignore-match-budget";
}

function assertWithinDepth(depth: number, maxDepth: number, childPosix: string): void {
  if (depth > maxDepth) {
    throw new IndexingError(
      "indexing/limit-exceeded",
      `directory nesting exceeded the inventory depth limit (${String(maxDepth)}) at ${childPosix}`,
    );
  }
}

function toPosixRelative(nativeRelative: string): string {
  return nativeRelative.split(path.sep).join("/");
}

function assertCanonicalRootIsDirectory(canonicalRoot: string): void {
  const rootStat = statSync(canonicalRoot);
  if (!rootStat.isDirectory()) {
    throw new IndexingError(
      "indexing/internal",
      "inventory root is not a directory (contradicts the authorizeRoot decision)",
    );
  }
}

/** Optional hooks for directory-walk diagnostics and deterministic unit testing. */
export interface CollectInventoryOptions {
  /** Receives sanitized warnings using workspace-relative POSIX paths only (never raw absolute machine paths). */
  readonly onWarning?: (warning: string) => void;
  /** Injectable directory listing function (defaults to `fs.readdirSync`). */
  readonly readDirSync?: (absolutePath: string) => readonly Dirent[];
}

const SKIPPABLE_READDIR_CODES = new Set(["EPERM", "EACCES", "ENOENT"]);

function sanitizeRelativeDirPath(nativeRelative: string): string {
  if (nativeRelative === "") return ".";
  const posix = toPosixRelative(nativeRelative);
  let out = "";
  for (let i = 0; i < posix.length; i += 1) {
    const code = posix.charCodeAt(i);
    const isCtrl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isBidi =
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (!isCtrl && !isBidi) out += posix[i];
    if (out.length > 256) break;
  }
  return out.length <= 256 ? out : `${out.slice(0, 253)}...`;
}

function readDirectoryEntries(
  absolute: string,
  nativeRelative: string,
  options: CollectInventoryOptions | undefined,
): readonly Dirent[] | undefined {
  const reader =
    options?.readDirSync ?? ((dir: string) => readdirSync(dir, { withFileTypes: true }));
  try {
    return [...reader(absolute)].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== undefined && SKIPPABLE_READDIR_CODES.has(code)) {
      const rel = sanitizeRelativeDirPath(nativeRelative);
      options?.onWarning?.(`inventory skipped unreadable directory '${rel}' (${code})`);
      return undefined;
    }
    throw error;
  }
}

function isSafeRelativePosixPath(posixPath: string): boolean {
  if (posixPath.length === 0 || posixPath.startsWith("/") || posixPath.includes("\\") || posixPath.includes("\0")) {
    return false;
  }
  for (const segment of posixPath.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

/**
 * Tek dosyayı fd'ye bağlı sınırlı okumayla envanter girdisine dönüştürür;
 * politika reddederse, dosya okunamaz/sınırı aşarsa veya açılan fd doğrulanan
 * dosya değilse undefined döner.
 */
function readAllowedFileEntry(
  policy: WorkspaceAccessPolicy,
  canonicalRoot: string,
  childRelative: string,
  childPosix: string,
  tally: IgnoreWorkTally,
  namesFromDirectoryListing = true,
): InventoryEntry | undefined {
  // 1) Açılıştan önce: checkFile kendi içinde checkPath (ignore + symlink) + uzantı + boyut uygular.
  const ignoreWork = tally.meter;
  const checkOptions = namesFromDirectoryListing
    ? { ignoreWork, namesFromDirectoryListing: true }
    : { ignoreWork };
  const preDecision = policy.checkFile(canonicalRoot, childPosix, undefined, checkOptions);
  tally.afterDecision(childPosix, deniedByIgnoreBudget(preDecision));
  if (!preDecision.allowed) {
    return undefined;
  }

  // 2) fd'ye bağlı okuma; yeniden denetim fd açıkken, fd ile doğrulanmış boyutla
  //    yapılır ve aynı kanonik yolu vermelidir (TOCTOU sözleşmesi; TŞ §19, CAU-02).
  let postDeniedByBudget = false;
  const read = readBoundedTextFileSync(path.join(canonicalRoot, childRelative), policy.config.maxFileBytes, {
    root: canonicalRoot,
    authorize: (opened) => {
      const postDecision = policy.checkFile(canonicalRoot, childPosix, opened.bytes, checkOptions);
      postDeniedByBudget = deniedByIgnoreBudget(postDecision);
      return postDecision.allowed && postDecision.relativePath === preDecision.relativePath;
    },
  });
  // Accounted after the read returns: the reader owns the descriptor while it
  // runs the callback, so nothing is thrown from inside it.
  tally.afterDecision(childPosix, postDeniedByBudget);
  if (read.status !== "ok") {
    return undefined;
  }
  return {
    relativePath: childPosix,
    sizeBytes: read.bytes,
    contentHash: sha256Hex(utf8Encode(read.text)),
    content: read.text,
  };
}

/** Node.js event loop'una tek tur nefes verir (non-blocking async pipeline). */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Politika izinli dosyaları kök altında toplar. Dizin, ignore kuralına
 * takılırsa alt ağacı budanır (checkPath ataları da değerlendirir).
 *
 * Only regular files and real directories are visited: link entries (symbolic
 * links, junctions) and special files are skipped without a policy call, so
 * nothing stats or resolves a link target. Directory nesting deeper than
 * `maxDepth` fails with `indexing/limit-exceeded`, and so does ignore matching
 * that passes `maxIgnoreWork` in total or cannot decide a path within its
 * per-pass budget (see {@link MAX_INVENTORY_IGNORE_WORK}).
 */
export function collectInventory(
  policy: WorkspaceAccessPolicy,
  canonicalRoot: string,
  maxFiles: number,
  maxDepth = MAX_INVENTORY_DEPTH,
  maxIgnoreWork = MAX_INVENTORY_IGNORE_WORK,
  options?: CollectInventoryOptions,
): InventoryEntry[] {
  assertCanonicalRootIsDirectory(canonicalRoot);
  const entries: InventoryEntry[] = [];
  const tally = new IgnoreWorkTally(maxIgnoreWork);

  const walk = (nativeRelative: string, depth: number): void => {
    const absolute =
      nativeRelative === "" ? canonicalRoot : path.join(canonicalRoot, nativeRelative);
    const dirents = readDirectoryEntries(absolute, nativeRelative, options);
    if (dirents === undefined) return;
    for (const dirent of dirents) {
      const childRelative =
        nativeRelative === "" ? dirent.name : `${nativeRelative}${path.sep}${dirent.name}`;
      const childPosix = toPosixRelative(childRelative);
      if (dirent.isDirectory()) {
        const dirDecision = policy.checkPath(canonicalRoot, childPosix, {
          ignoreWork: tally.meter,
          namesFromDirectoryListing: true,
        });
        tally.afterDecision(childPosix, deniedByIgnoreBudget(dirDecision));
        if (!dirDecision.allowed) {
          continue;
        }
        assertWithinDepth(depth + 1, maxDepth, childPosix);
        walk(childRelative, depth + 1);
        continue;
      }
      if (!dirent.isFile()) {
        // Links (symbolic links, junctions) and special files are never followed:
        // skipped before any policy call stats or resolves them.
        continue;
      }
      const entry = readAllowedFileEntry(policy, canonicalRoot, childRelative, childPosix, tally);
      if (entry === undefined) continue;
      entries.push(entry);
      if (entries.length > maxFiles) {
        throw new IndexingError(
          "indexing/limit-exceeded",
          `file count exceeded the index.maxFiles limit (${String(maxFiles)})`,
        );
      }
    }
  };

  walk("", 0);
  tally.finish();
  entries.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  return entries;
}

/**
 * `collectInventory` ile bit-bit aynı sıralı `InventoryEntry[]` çıktısını
 * üreten, ancak her `yieldEvery` (varsayılan 64) işlenen dosya/dizinde
 * Node.js event loop'una (`setImmediate`) nefes veren non-blocking envanter
 * tarayıcısı (v0.2.3).
 */
export async function collectInventoryAsync(
  policy: WorkspaceAccessPolicy,
  canonicalRoot: string,
  maxFiles: number,
  yieldEvery = 64,
  maxDepth = MAX_INVENTORY_DEPTH,
  maxIgnoreWork = MAX_INVENTORY_IGNORE_WORK,
  options?: CollectInventoryOptions,
): Promise<InventoryEntry[]> {
  assertCanonicalRootIsDirectory(canonicalRoot);

  const stride = Math.max(1, Math.floor(Number.isFinite(yieldEvery) ? yieldEvery : 64));
  const entries: InventoryEntry[] = [];
  const tally = new IgnoreWorkTally(maxIgnoreWork);
  let processed = 0;

  const maybeYield = async (): Promise<void> => {
    processed += 1;
    if (processed % stride === 0) {
      await yieldToEventLoop();
    }
  };

  const walk = async (nativeRelative: string, depth: number): Promise<void> => {
    const absolute =
      nativeRelative === "" ? canonicalRoot : path.join(canonicalRoot, nativeRelative);
    const dirents = readDirectoryEntries(absolute, nativeRelative, options);
    if (dirents === undefined) return;
    for (const dirent of dirents) {
      await maybeYield();
      const childRelative =
        nativeRelative === "" ? dirent.name : `${nativeRelative}${path.sep}${dirent.name}`;
      const childPosix = toPosixRelative(childRelative);
      if (dirent.isDirectory()) {
        const dirDecision = policy.checkPath(canonicalRoot, childPosix, {
          ignoreWork: tally.meter,
          namesFromDirectoryListing: true,
        });
        tally.afterDecision(childPosix, deniedByIgnoreBudget(dirDecision));
        if (!dirDecision.allowed) {
          continue;
        }
        assertWithinDepth(depth + 1, maxDepth, childPosix);
        await walk(childRelative, depth + 1);
        continue;
      }
      if (!dirent.isFile()) {
        // Links (symbolic links, junctions) and special files are never followed:
        // skipped before any policy call stats or resolves them.
        continue;
      }
      const entry = readAllowedFileEntry(policy, canonicalRoot, childRelative, childPosix, tally);
      if (entry === undefined) continue;
      entries.push(entry);
      if (entries.length > maxFiles) {
        throw new IndexingError(
          "indexing/limit-exceeded",
          `file count exceeded the index.maxFiles limit (${String(maxFiles)})`,
        );
      }
    }
  };

  await walk("", 0);
  tally.finish();
  entries.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  return entries;
}

/**
 * Reads an explicit set of workspace-relative POSIX paths (such as the committed
 * `HEAD` file list in `causoryn check`) without walking the rest of the working
 * tree. Preserves every security invariant of `collectInventoryAsync`: top-down
 * ancestor directory policy checks, `maxDepth`, `maxFiles`, `maxIgnoreWork`,
 * on-disk spelling / symlink rejection, and fd-bound TOCTOU-checked reads.
 */
export async function collectInventoryForPathsAsync(
  policy: WorkspaceAccessPolicy,
  canonicalRoot: string,
  relativePaths: readonly string[],
  maxFiles: number,
  yieldEvery = 64,
  maxDepth = MAX_INVENTORY_DEPTH,
  maxIgnoreWork = MAX_INVENTORY_IGNORE_WORK,
): Promise<InventoryEntry[]> {
  assertCanonicalRootIsDirectory(canonicalRoot);

  const stride = Math.max(1, Math.floor(Number.isFinite(yieldEvery) ? yieldEvery : 64));
  const entries: InventoryEntry[] = [];
  const tally = new IgnoreWorkTally(maxIgnoreWork);
  const dirAllowed = new Map<string, boolean>();
  const seen = new Set<string>();
  let processed = 0;

  const isAncestorChainAllowed = (segments: readonly string[]): boolean => {
    let dirPosix = "";
    for (let depth = 1; depth < segments.length; depth += 1) {
      const seg = segments[depth - 1] as string;
      dirPosix = dirPosix === "" ? seg : `${dirPosix}/${seg}`;
      let allowed = dirAllowed.get(dirPosix);
      if (allowed === undefined) {
        const decision = policy.checkPath(canonicalRoot, dirPosix, { ignoreWork: tally.meter });
        tally.afterDecision(dirPosix, deniedByIgnoreBudget(decision));
        allowed = decision.allowed;
        dirAllowed.set(dirPosix, allowed);
      }
      if (!allowed) return false;
      assertWithinDepth(depth, maxDepth, dirPosix);
    }
    return true;
  };

  for (const rawPath of relativePaths) {
    processed += 1;
    if (processed % stride === 0) await yieldToEventLoop();
    if (!isSafeRelativePosixPath(rawPath) || seen.has(rawPath)) continue;
    seen.add(rawPath);
    const segments = rawPath.split("/");
    if (!isAncestorChainAllowed(segments)) continue;
    const childRelative = segments.join(path.sep);
    const entry = readAllowedFileEntry(policy, canonicalRoot, childRelative, rawPath, tally, false);
    if (entry === undefined) continue;
    entries.push(entry);
    if (entries.length > maxFiles) {
      throw new IndexingError(
        "indexing/limit-exceeded",
        `file count exceeded the index.maxFiles limit (${String(maxFiles)})`,
      );
    }
  }

  tally.finish();
  entries.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  return entries;
}
