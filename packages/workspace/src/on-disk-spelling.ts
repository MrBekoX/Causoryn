import { lstatSync, opendirSync } from "node:fs";
import path from "node:path";

import { lookAlikeFold } from "./ignore-matcher.js";

/**
 * On-disk spelling of a caller-supplied path (Claude Security F44, option B).
 *
 * A case-insensitive directory on a platform without a native canonical name
 * (Linux/BSD: WSL drvfs, ext4/f2fs casefold, vfat/exfat, SMB) opens
 * `CONFIG/SECRETS.json` for a file stored as `config/secrets.json`; neither
 * `fs.realpathSync` nor `realpathSync.native` reports the stored name there, so
 * an ignore rule written for the stored name would not see the path. This module
 * reads the stored spelling from the directory listings instead: for each
 * existing component, the parent's listing must hold it verbatim; otherwise the
 * entry with the same `(dev, ino)` is taken, searched among the entries with the
 * same look-alike fold first and then among all of them (vfat also resolves 8.3
 * short names). Every listed name and identity lookup is charged to a budget;
 * anything that cannot be verified within it is reported as unverified, and the
 * policy then denies the path (fail closed).
 */

/** `(dev, ino)` of a directory entry. */
export interface OnDiskIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Filesystem surface of the on-disk spelling check (injectable for tests). */
export interface OnDiskSpellingFs {
  /**
   * Names of the entries of `dir`, in any order; the check may stop iterating
   * early. Throws when the directory cannot be listed.
   */
  readonly listNames: (dir: string) => Iterable<string>;
  /**
   * Identity of `target` without following a final link, or undefined when
   * nothing exists there (ENOENT, ENOTDIR). Throws on other errors.
   */
  readonly identity: (target: string) => OnDiskIdentity | undefined;
}

/** Options of the on-disk spelling check (WorkspaceAccessPolicy environment). */
export interface OnDiskSpellingOptions {
  /**
   * Whether caller-supplied paths are checked. Defaults to the platforms without
   * a native canonical name (everything but Windows and macOS, where the policy
   * re-checks the `realpathSync.native` name instead).
   */
  readonly enabled?: boolean;
  /** Directory listing and identity lookups (default: node:fs). */
  readonly fs?: OnDiskSpellingFs;
  /** Listed names plus identity lookups one decision may spend (default {@link MAX_ON_DISK_SPELLING_STEPS}). */
  readonly maxEntries?: number;
}

/**
 * Listed names plus identity lookups of one decision. A path ten directories
 * deep below directories of a few thousand entries uses a small fraction; a path
 * whose verification would need more is denied.
 */
export const MAX_ON_DISK_SPELLING_STEPS = 200_000;

function* listDirectoryNames(dir: string): Generator<string> {
  const handle = opendirSync(dir);
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      yield entry.name;
    }
  } finally {
    try {
      handle.closeSync();
    } catch {
      // A close failure of a read-only directory handle is not actionable.
    }
  }
}

function isMissingEntry(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export const NODE_ON_DISK_SPELLING_FS: OnDiskSpellingFs = {
  listNames: listDirectoryNames,
  identity: (target) => {
    try {
      const st = lstatSync(target, { bigint: true });
      return { dev: st.dev, ino: st.ino };
    } catch (error) {
      if (isMissingEntry(error)) return undefined;
      throw error;
    }
  },
};

export type OnDiskSpelling =
  /** Every existing component is listed verbatim. */
  | { readonly kind: "verbatim" }
  /** The stored spelling differs; `posixRelative` is it (missing components kept as given). */
  | { readonly kind: "respelled"; readonly posixRelative: string }
  /** The stored spelling could not be verified; the caller denies the path. */
  | { readonly kind: "unverified"; readonly reason: string };

function sameIdentity(a: OnDiskIdentity, b: OnDiskIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * The stored spelling of `posixRelative` below the canonical `root` (see the
 * module header). The walk stops at the first component that does not exist in
 * any spelling; the rest is kept as given (nothing stored can alias it).
 */
export function resolveOnDiskSpelling(
  root: string,
  posixRelative: string,
  fs: OnDiskSpellingFs,
  maxSteps: number = MAX_ON_DISK_SPELLING_STEPS,
): OnDiskSpelling {
  let steps = maxSteps;
  const spend = (): boolean => {
    steps -= 1;
    return steps >= 0;
  };
  const unverified = (reason: string): OnDiskSpelling => ({ kind: "unverified", reason });
  const segments = posixRelative.split("/");
  const stored: string[] = [];
  let parent = root;
  let respelled = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    let wanted: OnDiskIdentity | undefined;
    if (!spend()) return unverified("the work budget ran out");
    try {
      wanted = fs.identity(path.join(parent, segment));
    } catch {
      return unverified(`a component could not be inspected (${segment})`);
    }
    if (wanted === undefined) {
      stored.push(...segments.slice(index));
      break;
    }
    let found: string | undefined;
    const lookAlikes: string[] = [];
    const folded = lookAlikeFold(segment);
    try {
      for (const name of fs.listNames(parent)) {
        if (!spend()) return unverified("the work budget ran out");
        if (name === segment) {
          found = name;
          break;
        }
        if (lookAlikeFold(name) === folded) lookAlikes.push(name);
      }
    } catch {
      return unverified(`a directory could not be listed (${stored.join("/") || "."})`);
    }
    if (found === undefined) {
      // Without inode numbers entries cannot be told apart.
      if (wanted.ino === 0n) return unverified(`the filesystem reports no inode numbers (${segment})`);
      const matchesWanted = (name: string): boolean => {
        const candidate = fs.identity(path.join(parent, name));
        return candidate !== undefined && sameIdentity(candidate, wanted);
      };
      try {
        for (const name of lookAlikes) {
          if (!spend()) return unverified("the work budget ran out");
          if (matchesWanted(name)) {
            found = name;
            break;
          }
        }
        if (found === undefined) {
          const tried = new Set(lookAlikes);
          for (const name of fs.listNames(parent)) {
            if (!spend()) return unverified("the work budget ran out");
            if (name === segment || tried.has(name)) continue;
            if (!spend()) return unverified("the work budget ran out");
            if (matchesWanted(name)) {
              found = name;
              break;
            }
          }
        }
      } catch {
        return unverified(`a directory could not be listed (${stored.join("/") || "."})`);
      }
      if (found === undefined) {
        return unverified(`no directory entry is the object the path names (${segment})`);
      }
      respelled = true;
    }
    stored.push(found);
    parent = path.join(parent, found);
  }
  return respelled ? { kind: "respelled", posixRelative: stored.join("/") } : { kind: "verbatim" };
}
