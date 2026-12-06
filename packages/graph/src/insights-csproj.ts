/**
 * Linear-time `*.csproj` reader (PackageReference tags, `OutputType`, web/worker SDK). It uses
 * `indexOf` and one left-to-right attribute scan instead of regexes: a 1 MiB hostile project
 * file (thousands of unterminated tags, long letter or whitespace runs) costs a few
 * milliseconds, not minutes. Tags longer than MAX_TAG_LENGTH and tag counts above
 * MAX_TAGS_PER_FILE are skipped with a warning.
 */

/** Longest XML start tag the reader looks at; real PackageReference tags are far shorter. */
const MAX_TAG_LENGTH = 4096;
const MAX_TAGS_PER_FILE = 5000;
const PACKAGE_REFERENCE = "<PackageReference";
const PROJECT_TAG = "<Project";

/** Structurally a `DeclaredDependency` of the "dependencies" section (kept local: no import cycle with the parser). */
export interface CsprojDependency {
  readonly name: string;
  readonly section: "dependencies";
  readonly spec?: string;
}

export type CsprojOutputType = "exe" | "library" | "unknown";

export interface CsprojInfo {
  readonly dependencies: CsprojDependency[];
  readonly warnings: string[];
  readonly outputType: CsprojOutputType;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isXmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isWordCode(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 95;
}

/**
 * `name="value"` / `name='value'` attributes of one (already length-capped) tag. A single
 * left-to-right scan: every character is looked at a constant number of times, so there is no
 * regex backtracking to exploit. Names are lower-cased; the last duplicate wins.
 */
function readAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const length = tag.length;
  let index = 0;
  while (index < length) {
    if (!isAsciiLetter(tag.charCodeAt(index))) {
      index += 1;
      continue;
    }
    const start = index;
    while (index < length && isAsciiLetter(tag.charCodeAt(index))) index += 1;
    const key = tag.slice(start, index).toLowerCase();
    let cursor = index;
    while (cursor < length && isXmlSpace(tag.charCodeAt(cursor))) cursor += 1;
    if (tag.charAt(cursor) !== "=") continue;
    cursor += 1;
    while (cursor < length && isXmlSpace(tag.charCodeAt(cursor))) cursor += 1;
    const quote = tag.charAt(cursor);
    if (quote !== '"' && quote !== "'") {
      index = cursor;
      continue;
    }
    const close = tag.indexOf(quote, cursor + 1);
    if (close < 0) break;
    attrs.set(key, tag.slice(cursor + 1, close));
    index = close + 1;
  }
  return attrs;
}

/** True when `text` has a tag named exactly `tagStart` at `index` (the next character is not a name character). */
function hasTagBoundary(text: string, index: number, tagStart: string): boolean {
  const next = text.charCodeAt(index + tagStart.length);
  return Number.isNaN(next) || !isWordCode(next);
}

/**
 * Index of the `>` that ends the start tag beginning at `tagStart` (scanning from `from`),
 * ignoring a `>` inside a quoted attribute value. -1 when there is none within MAX_TAG_LENGTH
 * characters, so one tag costs a bounded number of steps whatever the file looks like.
 */
function findTagEnd(content: string, tagStart: number, from: number): number {
  const limit = Math.min(content.length, tagStart + MAX_TAG_LENGTH);
  let quote = 0;
  for (let index = from; index < limit; index += 1) {
    const code = content.charCodeAt(index);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 62) {
      return index;
    } else if (code === 34 || code === 39) {
      quote = code;
    }
  }
  return -1;
}

function readDependencies(content: string, warnings: string[], path: string): CsprojDependency[] {
  const dependencies: CsprojDependency[] = [];
  let position = 0;
  // Next XML comment opener; only ever moves forward, so comment skipping is linear overall.
  let commentStart = content.indexOf("<!--");
  let tags = 0;
  let oversize = 0;
  for (;;) {
    const start = content.indexOf(PACKAGE_REFERENCE, position);
    if (start < 0) break;
    let insideComment = false;
    let unterminatedComment = false;
    while (commentStart >= 0 && commentStart < start) {
      const commentEnd = content.indexOf("-->", commentStart + 4);
      if (commentEnd < 0) {
        unterminatedComment = true;
        break;
      }
      const afterComment = commentEnd + 3;
      commentStart = content.indexOf("<!--", afterComment);
      if (start < afterComment) {
        insideComment = true;
        position = afterComment;
        break;
      }
    }
    if (unterminatedComment) break;
    if (insideComment) continue;
    if (!hasTagBoundary(content, start, PACKAGE_REFERENCE)) {
      position = start + PACKAGE_REFERENCE.length;
      continue;
    }
    tags += 1;
    if (tags > MAX_TAGS_PER_FILE) {
      warnings.push(`${path}: more than ${String(MAX_TAGS_PER_FILE)} PackageReference tags; the rest were ignored`);
      break;
    }
    const close = findTagEnd(content, start, start + PACKAGE_REFERENCE.length);
    if (close < 0) {
      oversize += 1;
      position = start + PACKAGE_REFERENCE.length;
      continue;
    }
    const attrs = readAttributes(content.slice(start + PACKAGE_REFERENCE.length, close));
    position = close + 1;
    const name = attrs.get("include") ?? attrs.get("update");
    if (name === undefined || name.length === 0 || name.includes("$(")) continue;
    const spec = attrs.get("version");
    dependencies.push({ name, section: "dependencies", ...(spec === undefined ? {} : { spec }) });
  }
  if (oversize > 0) {
    warnings.push(`${path}: ${String(oversize)} PackageReference tag(s) unterminated or longer than ${String(MAX_TAG_LENGTH)} characters were ignored`);
  }
  return dependencies;
}

/** `<Project Sdk="Microsoft.NET.Sdk.Web|Worker">` start tag: a known executable project. */
function isWebOrWorkerSdk(content: string): boolean {
  let start = content.indexOf(PROJECT_TAG);
  while (start >= 0 && !hasTagBoundary(content, start, PROJECT_TAG)) {
    start = content.indexOf(PROJECT_TAG, start + PROJECT_TAG.length);
  }
  if (start < 0) return false;
  const end = findTagEnd(content, start, start + PROJECT_TAG.length);
  if (end < 0) return false;
  const sdk = readAttributes(content.slice(start + PROJECT_TAG.length, end)).get("sdk");
  return sdk !== undefined && /^Microsoft\.NET\.Sdk\.(Web|Worker)/i.test(sdk);
}

function readOutputType(content: string): string | undefined {
  const open = content.indexOf("<OutputType>");
  if (open < 0) return undefined;
  const close = content.indexOf("</OutputType>", open);
  if (close < 0 || close - open > 64) return undefined;
  const value = content.slice(open + "<OutputType>".length, close).trim().toLowerCase();
  return /^[a-z]+$/.test(value) ? value : undefined;
}

export function readCsproj(content: string, path: string): CsprojInfo {
  const warnings: string[] = [];
  const dependencies = readDependencies(content, warnings, path);
  const output = readOutputType(content);
  const outputType: CsprojOutputType =
    output === "exe" || output === "winexe" || isWebOrWorkerSdk(content)
      ? "exe"
      : output === "library"
        ? "library"
        : "unknown";
  return { dependencies, warnings, outputType };
}
