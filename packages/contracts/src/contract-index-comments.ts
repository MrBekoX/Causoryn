import { extensionOf } from "./contract-spec-select.js";

/**
 * Comment masking for the index-time anchor scan (WP7b).
 *
 * The request-time anchor scanner only strips `//` and `--` line comments. Over a whole
 * repository that is not enough: a Python `# TODO: bus.publish("topic")`, a JSDoc line
 * ` * app.get("/orders")` or an HTML comment would become a `verified` edge for code that never
 * runs. `maskComments` blanks the whole-line comments of a source file by its extension and keeps
 * the line count, so the scanner's line numbers still match the file.
 *
 * Which comment styles matter: the layer only scans the language sources of the index (TypeScript,
 * C#, Python, Go, Rust). TypeScript, C#, Go and Rust use `//` (handled by the anchor scanner) and
 * block comments (handled here); only Python (`.py`, `.pyi`) uses `#`.
 *
 * Deliberately line-oriented (no tokenizer): a block comment is recognised when a line STARTS
 * with `/*` (or `<!--`); a `/*` inside a string literal or in the middle of a code line never
 * opens one, so real code is not dropped. A `*` continuation line counts as a comment only inside
 * an open block, never on its own. A `#` trailing comment is cut only outside quotes.
 *
 * Masking must never hide real code (review R2-C4): a block opener that is not closed before the
 * end of the file is NOT a comment (a template literal or a glob that happens to start a line with
 * `/*`), so the opener and everything after it stay code.
 *
 * Not recognised (accepted residuals, pinned by tests):
 * - Python triple-quoted docstrings and block comments that open mid-line are code.
 * - A stray line-start `/*` inside a multi-line string or template literal that a LATER,
 *   unrelated block-comment closer (star-slash; a JSDoc further down the file) happens to close
 *   is read as a block: the lines between them are blanked, so a producer or consumer call there
 *   is missed, with no diagnostic (review R3-C1). Telling the two apart needs a tokenizer; this
 *   masker deliberately has none.
 */

/** Python only: the other `#` languages are never passed to the masker (no source scan covers them). */
const HASH_COMMENT_EXTENSIONS: ReadonlySet<string> = new Set([".py", ".pyi"]);

/** Index of a `#` that starts a trailing comment (outside quotes), or -1. */
function trailingHashIndex(line: string): number {
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quote !== undefined) {
      if (ch === "\\") index += 1;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return index;
    }
  }
  return -1;
}

type BlockKind = "c" | "html";

interface OpenBlock {
  readonly kind: BlockKind;
  /** Index of the line that opened the block. */
  readonly line: number;
}

/** Masks one line of a block comment that is already open; `closed` when the block ends on it. */
function maskOpenBlock(line: string, kind: BlockKind): { text: string; closed: boolean } {
  const close = kind === "c" ? "*/" : "-->";
  const at = line.indexOf(close);
  if (at === -1) return { text: "", closed: false };
  return { text: " ".repeat(at + close.length) + line.slice(at + close.length), closed: true };
}

/**
 * Masks a comment that STARTS the line (after indentation); undefined when the line is code or the
 * opener's kind is `disabled` (it was found unclosed earlier in the file).
 */
function maskLeadingBlock(
  line: string,
  disabled: ReadonlySet<BlockKind>,
): { text: string; kind: BlockKind; closed: boolean } | undefined {
  const indent = line.length - line.trimStart().length;
  const rest = line.slice(indent);
  const kind: BlockKind | undefined =
    rest.startsWith("/*") && !disabled.has("c")
      ? "c"
      : rest.startsWith("<!--") && !disabled.has("html")
        ? "html"
        : undefined;
  if (kind === undefined) return undefined;
  const opener = kind === "c" ? "/*" : "<!--";
  const closing = kind === "c" ? "*/" : "-->";
  const close = rest.indexOf(closing, opener.length);
  if (close === -1) return { text: "", kind, closed: false };
  const end = indent + close + closing.length;
  return { text: " ".repeat(end) + line.slice(end), kind, closed: true };
}

/**
 * One pass over `original` from line `start` into `output`. Returns the block that is still open at
 * the end of the file, if any.
 */
function maskPass(
  original: readonly string[],
  output: string[],
  start: number,
  hashStyle: boolean,
  disabled: ReadonlySet<BlockKind>,
): OpenBlock | undefined {
  let open: OpenBlock | undefined;
  for (let index = start; index < original.length; index += 1) {
    const line = original[index] ?? "";
    output[index] = line;
    if (open !== undefined) {
      const masked = maskOpenBlock(line, open.kind);
      output[index] = masked.text;
      if (masked.closed) open = undefined;
      continue;
    }
    const leading = maskLeadingBlock(line, disabled);
    if (leading !== undefined) {
      output[index] = leading.text;
      if (!leading.closed) open = { kind: leading.kind, line: index };
      continue;
    }
    if (!hashStyle) continue;
    if (line.trimStart().startsWith("#")) {
      output[index] = "";
      continue;
    }
    const hash = trailingHashIndex(line);
    if (hash > 0) output[index] = line.slice(0, hash);
  }
  return open;
}

/** Replaces whole-line comments (and trailing `#` comments of Python files) by blanks. */
export function maskComments(relativePath: string, text: string): string {
  const hashStyle = HASH_COMMENT_EXTENSIONS.has(extensionOf(relativePath));
  const original = text.split(/\r?\n/u);
  const output = [...original];
  const disabled = new Set<BlockKind>();
  let start = 0;
  for (;;) {
    const unclosed = maskPass(original, output, start, hashStyle, disabled);
    if (unclosed === undefined) break;
    // Not a comment after all: re-read from the opener with that opener kind switched off. At most
    // one more pass per kind, so the work stays linear.
    disabled.add(unclosed.kind);
    start = unclosed.line;
  }
  return output.join("\n");
}
