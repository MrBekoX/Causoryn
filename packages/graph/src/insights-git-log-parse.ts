/**
 * Parser of `git log -z --numstat --format=<id>\x1f<parents>\x1f<time>[\x1f<author>]`
 * output (see `packages/workspace/src/git/git-log-validation.ts` for the exact
 * argv). Pure and total: hostile or truncated output yields counted, dropped
 * tokens, never an exception and never an unsafe path.
 *
 * Byte layout (measured with git 2.53, documented in git-log / diff-format):
 *
 *   <header> NUL                    one per commit
 *   ["\n"] <A> TAB <D> TAB <path> NUL           numstat entry (the "\n" glues to the
 *                                               first entry of a commit only)
 *   ["\n"] <A> TAB <D> TAB NUL <old> NUL <new> NUL   rename entry
 *
 * `<A>`/`<D>` are decimal counts or `-` for a binary file. The grammar is
 * self-delimiting without marker strings: a token is an entry iff it starts with
 * `(digits|-) TAB (digits|-) TAB`; a rename consumes exactly the next two tokens as
 * paths whatever they contain; a header starts with a full commit id followed by
 * the unit separator, which an entry prefix cannot be. So a file name that looks
 * like a header or an entry can never forge structure.
 *
 * A header always starts its own commit, whatever its time field holds: git prints
 * dates the reader cannot use (more than 12 digits), and such a commit keeps its files
 * with a clamped, marked time. A header-shaped token with missing fields ends the open
 * commit instead, so files are only ever attributed to the commit whose header they follow.
 *
 * The output is scanned in place: tokens are located with `indexOf("\0")` and only
 * the pieces that are kept (a path, an id, an author address) are ever sliced out,
 * so memory follows `maxRetainedEntries`, not the size of the output. Every scan is
 * bounded by its own token, so the total work is linear in the output.
 */
import { isSafeRepositoryPath } from "./insights-types.js";

const UNIT_SEPARATOR_CODE = 0x1f;
const MAX_COUNT_DIGITS = 12;
const MAX_TIME_DIGITS = 12;
/** The largest value `MAX_TIME_DIGITS` digits can hold; a longer committer time is clamped to it. */
const MAX_TIME_SECONDS = 999_999_999_999;

/** One parsed numstat entry; `from` is set for renames. */
export interface ParsedLogEntry {
  readonly path: string;
  readonly from?: string;
  /** `null` for a binary file. */
  readonly added: number | null;
  readonly removed: number | null;
}

/** One parsed commit. */
export interface ParsedLogCommit {
  readonly id: string;
  /**
   * Committer time, Unix seconds. Git prints (and accepts) dates this reader cannot use, such
   * as a 14-digit one; such a commit still opens its own commit here, with the time clamped
   * (digits beyond 12: `999999999999`; anything else: `0`) and `timeClamped` set.
   */
  readonly time: number;
  /** True when the printed committer time was not 1 to 12 digits and `time` is a clamp, not a date. */
  readonly timeClamped: boolean;
  /** Ordinal of the distinct author (`null` when authors were not requested). */
  readonly author: number | null;
  /** Safe entries in git order (fewer than `fileCount` when paths were dropped). */
  readonly entries: readonly ParsedLogEntry[];
  /** Entries git reported, including dropped and unsafe ones. */
  readonly fileCount: number;
}

export interface ParsedGitLog {
  readonly commits: readonly ParsedLogCommit[];
  /** Entries dropped because a path failed `isSafeRepositoryPath`. */
  readonly skippedPaths: number;
  /** Tokens that matched neither the header nor the entry grammar. */
  readonly malformedTokens: number;
  /**
   * Entries counted but not kept because `maxRetainedEntries` was reached. Their paths
   * are not inspected any more, so an unsafe path past the cap is counted here and not
   * in `skippedPaths`.
   */
  readonly droppedEntries: number;
}

export interface ParseGitLogOptions {
  /** Read the fourth header field as the author address and map it to an ordinal. */
  readonly withAuthors: boolean;
  /** Entries kept across the whole output (memory bound); later ones are only counted. */
  readonly maxRetainedEntries: number;
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isLowerHex(code: number): boolean {
  return isDigit(code) || (code >= 97 && code <= 102);
}

/** Index of the next unit separator in `[from, end)`, or -1. Bounded by the token. */
function findSeparator(text: string, from: number, end: number): number {
  for (let index = from; index < end; index += 1) {
    if (text.charCodeAt(index) === UNIT_SEPARATOR_CODE) return index;
  }
  return -1;
}

/**
 * Reads `(digits|-) TAB` inside `[start, end)`, stores the count (`null` for `-`) in
 * `into[slot]` and returns the index after the TAB, or -1 when the field is malformed.
 */
function readCountField(text: string, start: number, end: number, into: Array<number | null>, slot: number): number {
  if (start >= end) return -1;
  if (text.charCodeAt(start) === 45) {
    if (start + 1 < end && text.charCodeAt(start + 1) === 9) {
      into[slot] = null;
      return start + 2;
    }
    return -1;
  }
  const limit = Math.min(end, start + MAX_COUNT_DIGITS + 1);
  let index = start;
  while (index < limit && isDigit(text.charCodeAt(index))) index += 1;
  if (index === start || index >= end || text.charCodeAt(index) !== 9) return -1;
  into[slot] = Number(text.slice(start, index));
  return index + 1;
}

/**
 * Parses `A TAB D TAB` at the token start and returns the index of the path text, or
 * -1 when the token is not an entry. The two counts land in `counts`.
 */
function readEntryPrefix(text: string, start: number, end: number, counts: Array<number | null>): number {
  const afterAdded = readCountField(text, start, end, counts, 0);
  if (afterAdded < 0) return -1;
  return readCountField(text, afterAdded, end, counts, 1);
}

interface ParsedHeader {
  readonly id: string;
  readonly time: number;
  readonly timeClamped: boolean;
  readonly author: string | undefined;
}

/** A token that starts like a header (full commit id, unit separator) but has no usable structure. */
const UNUSABLE_HEADER = "unusable-header";

/**
 * Reads the committer time between `[start, end)`: 1 to 12 digits as is; a longer run of
 * digits clamps to the largest 12-digit value; anything else (empty, not a number) to 0.
 */
function readTime(text: string, start: number, end: number): { readonly time: number; readonly clamped: boolean } {
  const length = end - start;
  let digitsOnly = length > 0;
  for (let index = start; digitsOnly && index < end; index += 1) {
    if (!isDigit(text.charCodeAt(index))) digitsOnly = false;
  }
  if (digitsOnly && length <= MAX_TIME_DIGITS) return { time: Number(text.slice(start, end)), clamped: false };
  return { time: digitsOnly ? MAX_TIME_SECONDS : 0, clamped: true };
}

/**
 * `undefined` when the token is not header-shaped at all (it may be an entry or noise),
 * `UNUSABLE_HEADER` when it starts like a header but its fields are missing. A header-shaped
 * token always starts a commit's block, so the caller must not let the previous commit keep
 * the files that follow it.
 */
function readHeader(
  text: string,
  start: number,
  end: number,
  withAuthors: boolean,
): ParsedHeader | typeof UNUSABLE_HEADER | undefined {
  // A full commit id (40 or 64 lower-case hex digits) followed by the unit separator: O(1) rejection first.
  let idLength = 0;
  if (start + 40 < end && text.charCodeAt(start + 40) === UNIT_SEPARATOR_CODE) idLength = 40;
  else if (start + 64 < end && text.charCodeAt(start + 64) === UNIT_SEPARATOR_CODE) idLength = 64;
  if (idLength === 0) return undefined;
  const firstSeparator = start + idLength;
  for (let index = start; index < firstSeparator; index += 1) {
    if (!isLowerHex(text.charCodeAt(index))) return undefined;
  }
  const secondSeparator = findSeparator(text, firstSeparator + 1, end);
  if (secondSeparator < 0) return UNUSABLE_HEADER;
  const thirdSeparator = findSeparator(text, secondSeparator + 1, end);
  const time = readTime(text, secondSeparator + 1, thirdSeparator < 0 ? end : thirdSeparator);
  return {
    id: text.slice(start, firstSeparator),
    time: time.time,
    timeClamped: time.clamped,
    author: withAuthors && thirdSeparator >= 0 ? text.slice(thirdSeparator + 1, end) : undefined,
  };
}

/** Mutable commit under construction. */
interface OpenCommit {
  readonly id: string;
  readonly time: number;
  readonly timeClamped: boolean;
  readonly author: number | null;
  readonly entries: ParsedLogEntry[];
  fileCount: number;
}

/** Parses the full stdout of the validated `git log` form. Never throws. */
export function parseGitLogOutput(output: string, options: ParseGitLogOptions): ParsedGitLog {
  const commits: ParsedLogCommit[] = [];
  const authorOrdinals = new Map<string, number>();
  const counts: Array<number | null> = [0, 0];
  let skippedPaths = 0;
  let malformedTokens = 0;
  let retained = 0;
  let droppedEntries = 0;
  let open: OpenCommit | undefined;
  let afterHeader = false;

  // The token cursor: `tokenStart`/`tokenEnd` delimit the current token inside `output`.
  let cursor = 0;
  let tokenStart = 0;
  let tokenEnd = 0;
  const nextToken = (): boolean => {
    if (cursor >= output.length) return false;
    const nul = output.indexOf("\0", cursor);
    tokenStart = cursor;
    tokenEnd = nul < 0 ? output.length : nul;
    cursor = tokenEnd + 1;
    return true;
  };

  const closeCommit = (): void => {
    if (open !== undefined) {
      commits.push({
        id: open.id,
        time: open.time,
        timeClamped: open.timeClamped,
        author: open.author,
        entries: open.entries,
        fileCount: open.fileCount,
      });
      open = undefined;
    }
  };

  while (nextToken()) {
    let start = tokenStart;
    const end = tokenEnd;
    const gluedNewline = afterHeader && start < end && output.charCodeAt(start) === 10;
    if (gluedNewline) start += 1;
    afterHeader = false;

    if (open !== undefined) {
      const pathStart = readEntryPrefix(output, start, end, counts);
      if (pathStart >= 0) {
        const added = counts[0] ?? null;
        const removed = counts[1] ?? null;
        if (pathStart < end) {
          open.fileCount += 1;
          if (retained >= options.maxRetainedEntries) {
            droppedEntries += 1;
            continue;
          }
          const path = output.slice(pathStart, end);
          if (!isSafeRepositoryPath(path)) {
            skippedPaths += 1;
            continue;
          }
          open.entries.push({ path, added, removed });
          retained += 1;
          continue;
        }
        // A rename: the next two tokens are the old and the new path, whatever they contain.
        if (!nextToken()) {
          malformedTokens += 1;
          break;
        }
        const fromStart = tokenStart;
        const fromEnd = tokenEnd;
        if (!nextToken()) {
          malformedTokens += 1;
          break;
        }
        open.fileCount += 1;
        if (retained >= options.maxRetainedEntries) {
          droppedEntries += 1;
          continue;
        }
        const from = output.slice(fromStart, fromEnd);
        const to = output.slice(tokenStart, tokenEnd);
        if (!isSafeRepositoryPath(from) || !isSafeRepositoryPath(to)) {
          skippedPaths += 1;
          continue;
        }
        open.entries.push({ path: to, from, added, removed });
        retained += 1;
        continue;
      }
    }

    const header = readHeader(output, start, end, options.withAuthors);
    if (header === UNUSABLE_HEADER) {
      // A new commit's block starts here but cannot be read: end the open commit so that the
      // files behind this token are counted as malformed, never attributed to the wrong commit.
      closeCommit();
      malformedTokens += 1;
      continue;
    }
    if (header !== undefined) {
      closeCommit();
      let author: number | null = null;
      if (header.author !== undefined && header.author.length > 0) {
        let ordinal = authorOrdinals.get(header.author);
        if (ordinal === undefined) {
          ordinal = authorOrdinals.size;
          authorOrdinals.set(header.author, ordinal);
        }
        author = ordinal;
      }
      open = { id: header.id, time: header.time, timeClamped: header.timeClamped, author, entries: [], fileCount: 0 };
      afterHeader = true;
      continue;
    }

    // A lone newline between a header and the next header is git's blank separator.
    if (start === end && gluedNewline) continue;
    malformedTokens += 1;
  }
  closeCommit();
  return { commits, skippedPaths, malformedTokens, droppedEntries };
}

/**
 * Committer time (Unix seconds) of a raw commit object as `git cat-file commit` prints
 * it, or `undefined` when there is none to be trusted. Reads only the first `committer `
 * header line (headers end at the first blank line; a continued header line starts with
 * a space) and only its trailing `<seconds> <+|-hhmm>`: the name and the address on that
 * line are never looked at, copied or returned.
 */
export function parseCommitterTime(rawCommit: string): number | undefined {
  let lineStart = 0;
  while (lineStart < rawCommit.length) {
    const newline = rawCommit.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? rawCommit.length : newline;
    if (lineEnd === lineStart) return undefined;
    if (rawCommit.startsWith("committer ", lineStart)) {
      const zoneStart = rawCommit.lastIndexOf(" ", lineEnd - 1) + 1;
      if (zoneStart <= lineStart || lineEnd - zoneStart !== 5) return undefined;
      const sign = rawCommit.charCodeAt(zoneStart);
      if (sign !== 43 && sign !== 45) return undefined;
      for (let index = zoneStart + 1; index < lineEnd; index += 1) {
        if (!isDigit(rawCommit.charCodeAt(index))) return undefined;
      }
      const secondsStart = rawCommit.lastIndexOf(" ", zoneStart - 2) + 1;
      const secondsEnd = zoneStart - 1;
      const length = secondsEnd - secondsStart;
      if (secondsStart <= lineStart || length < 1 || length > MAX_TIME_DIGITS) return undefined;
      for (let index = secondsStart; index < secondsEnd; index += 1) {
        if (!isDigit(rawCommit.charCodeAt(index))) return undefined;
      }
      return Number(rawCommit.slice(secondsStart, secondsEnd));
    }
    lineStart = lineEnd + 1;
  }
  return undefined;
}
