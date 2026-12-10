/**
 * Small readers over the PHP parse tree that several modules share. Lists of children of unknown
 * length (arguments, parameters, members) are read with the cursor, which is linear; the node API
 * `namedChild(i)` is only used for children that are bounded by the grammar or by an explicit cap.
 */
import { boundedName, boundedQualifiedName, withoutComments } from "../names.js";
import type { SourceSpan, TreeCursorLike, TreeNodeLike } from "../types.js";

/** Longest list read through the node API (`namedChild(i)` costs `i`). */
export const SMALL_LIST = 32;

export function spanOf(node: TreeNodeLike): SourceSpan {
  return { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 };
}

/** The text of a name node without whitespace or comments in between (`A \ B` is `A\B`; a comment is an extra that may stand between any two tokens). */
export function compact(text: string): string {
  return withoutComments(text, "php").replace(/\s+/gu, "");
}

/** A qualified name as written, without whitespace; a leading backslash is kept (it marks an absolute name). */
export function nameOf(node: TreeNodeLike): string {
  return boundedQualifiedName(compact(node.text));
}

/**
 * A class-like name as written, whitespace removed. A name relative to the namespace
 * (`namespace\Foo`) becomes absolute (`\Ns\Foo`) so the resolver does not read it twice.
 */
export function writtenName(node: TreeNodeLike, namespace: string): string {
  const text = compact(node.text);
  if (node.type !== "relative_name") return boundedQualifiedName(text);
  const rest = text.replace(/^namespace\\/iu, "");
  return boundedQualifiedName(namespace === "" ? `\\${rest}` : `\\${namespace}\\${rest}`);
}

/** ASCII-only lower case: PHP folds the case of class, function and method names byte by byte (`zend_str_tolower`), never by Unicode rules or the locale. */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/gu, (letters) => letters.toLowerCase());
}

/** ASCII-only upper case, as PHP's `strtoupper` (PHP 8: locale-insensitive): `ß` stays `ß`. */
export function asciiUpper(text: string): string {
  return text.replace(/[a-z]+/gu, (letters) => letters.toUpperCase());
}

/** The name without a leading backslash. */
export function stripLeading(name: string): string {
  return name.startsWith("\\") ? name.slice(1) : name;
}

/** The last segment of a qualified name. */
export function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf("\\") + 1);
}

/** A simple name for graph nodes. */
export function simpleName(node: TreeNodeLike): string {
  return boundedName(node.text);
}

/**
 * Runs `visit` for every direct child of the node the cursor is on, in order, and leaves the cursor
 * on that node again. `visit` returns `false` to stop early.
 */
export function eachChild(cursor: TreeCursorLike, visit: (cursor: TreeCursorLike) => boolean | void): void {
  if (!cursor.gotoFirstChild()) return;
  try {
    do {
      if (visit(cursor) === false) return;
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.gotoParent();
  }
}

/** The escape sequences of a double-quoted string that stand for one fixed character (PHP manual, Language reference, Types, Strings, Double quoted). */
const DOUBLE_QUOTED_ESCAPES: Readonly<Record<string, string>> = {
  "\\n": "\n",
  "\\r": "\r",
  "\\t": "\t",
  "\\v": "\u000b",
  "\\e": "\u001b",
  "\\f": "\u000c",
  "\\\\": "\\",
  "\\$": "$",
  '\\"': '"',
};

/** The largest code point that `\u{...}` accepts (PHP manual: a larger one is a parse error). */
const MAX_CODE_POINT = 0x10ffff;

/**
 * The value of one escape sequence of a double-quoted string, or `undefined` when its value is not one character of the text: a byte of 0x80 or more (`\xE9`, `\351`) is a part of a
 * UTF-8 sequence that only the neighbouring bytes complete, a NUL byte ends no path, and a code point that is no scalar value (a surrogate, or past U+10FFFF) is no text.
 */
function doubleQuotedEscape(text: string): string | undefined {
  const fixed = DOUBLE_QUOTED_ESCAPES[text];
  if (fixed !== undefined) return fixed;
  const octal = /^\\([0-7]{1,3})$/u.exec(text);
  const hex = /^\\x([0-9A-Fa-f]{1,2})$/u.exec(text);
  if (octal !== null || hex !== null) {
    // An octal escape that is larger than \377 wraps to one byte (PHP manual: `"\400" === "\000"`).
    const byte = octal !== null ? Number.parseInt(octal[1] as string, 8) & 0xff : Number.parseInt((hex as RegExpExecArray)[1] as string, 16);
    return byte === 0 || byte >= 0x80 ? undefined : String.fromCharCode(byte);
  }
  const unicode = /^\\u\{([0-9A-Fa-f]{1,8})\}$/u.exec(text);
  if (unicode !== null) {
    const point = Number.parseInt(unicode[1] as string, 16);
    return point === 0 || point > MAX_CODE_POINT || (point >= 0xd800 && point <= 0xdfff) ? undefined : String.fromCodePoint(point);
  }
  return undefined;
}

/** The value of one escape sequence of a single-quoted string: only `\'` and `\\` are escapes there (PHP manual, Strings, Single quoted); any other backslash is itself. */
function singleQuotedEscape(text: string): string | undefined {
  return text === "\\'" ? "'" : text === "\\\\" ? "\\" : undefined;
}

/** A C0 control character or DEL. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/** Longest literal read from source (a route path or an include path). */
const MAX_LITERAL_PARTS = 64;

/**
 * The value of a string literal without interpolation, or `undefined` for anything else (a variable, a concatenation, a string with `$name` or `{$expr}` parts, a very long literal,
 * an escape sequence that is not decoded). Every escape of the PHP manual is decoded (`\n \r \t \v \e \f \\ \$ \"`, octal `\[0-7]{1,3}`, `\xH{1,2}`, `\u{H+}`); one whose value is
 * not a character of the text (a byte of 0x80 or more, NUL) makes the value unknown, never the written text: `"pre\x66ix"` is `prefix`. A backslash that starts no escape stays
 * (`"\{"`, `'\n'`): the parser leaves it in the text of the literal.
 */
export function literalString(node: TreeNodeLike | null | undefined): string | undefined {
  if (node === null || node === undefined) return undefined;
  if (node.type !== "string" && node.type !== "encapsed_string") return undefined;
  if (node.namedChildCount > MAX_LITERAL_PARTS) return undefined;
  // `'...'` (and `b'...'`) has the escapes of a single-quoted string, anything else the ones of a double-quoted string.
  const single = /^[bB]?'/u.test(node.text);
  let value = "";
  for (let index = 0; index < node.namedChildCount; index += 1) {
    const part = node.namedChild(index);
    if (part === null) continue;
    if (part.type === "string_content") value += part.text;
    else if (part.type === "escape_sequence") {
      const decoded = single ? singleQuotedEscape(part.text) : doubleQuotedEscape(part.text);
      if (decoded === undefined) return undefined;
      value += decoded;
    } else return undefined;
  }
  // A control character is no character of a name or a path (the graph drops it, which would make two different literals one name): the value is unknown.
  return CONTROL_CHARACTER.test(value) ? undefined : value;
}

/** True for the PHP names that stand for the class itself or its parent in type and call positions. */
export function isRelativeScopeName(text: string): boolean {
  return text === "self" || text === "static" || text === "parent";
}

/** The first named child of `node` whose type is one of `types`, among the first `SMALL_LIST` children. */
export function firstNamedChild(node: TreeNodeLike, types: ReadonlySet<string>): TreeNodeLike | undefined {
  const count = Math.min(node.namedChildCount, SMALL_LIST);
  for (let index = 0; index < count; index += 1) {
    const child = node.namedChild(index);
    if (child !== null && types.has(child.type)) return child;
  }
  return undefined;
}

export const NAME_TYPES: ReadonlySet<string> = new Set(["name", "qualified_name", "relative_name"]);

/** In front of a path that `base_path()` gives: the project root, which is known from the layout of the request only. */
export const ROOT_MARK = "\u0000root/";
