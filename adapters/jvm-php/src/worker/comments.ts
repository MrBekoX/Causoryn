/**
 * The text of a node without the comments written inside it. A comment is a tree-sitter extra: it may stand between any two tokens, so the text of a node that holds several tokens
 * (a qualified name, a type, an expression) holds it too, and a name read from that text would carry the comment.
 *
 * One left-to-right pass, linear in the length of the text for every input: each character is lexed once, and the closer of a block comment is searched for once (a regular expression
 * with a lazy `[\s\S]*?` retries at each opener and costs `openers x length`). The nesting of strings and templates is an explicit stack of frames, never the JS call stack, so a flood of
 * openers costs memory in proportion to its length and cannot overflow.
 * - A block comment that is never closed runs to the end of the text, as tree-sitter reads it. A Kotlin block comment nests; a Java and a PHP one do not.
 * - A line comment (`//`, and `#` in PHP unless it opens an attribute, `#[`) ends before the first line terminator of the language: LF or CR in Java (JLS 3.4, 3.7) and Kotlin (the
 *   grammar's `NL` is `'\n' | '\r' '\n'?`), and in PHP LF, CR or the closing tag `?>` (zend_language_scanner: a single-line comment ends at `\r`, `\n` or `?>`). The grammars of Java and Kotlin
 *   read a lone CR as comment text (`lonely`): the text after it is code to the language and a comment to the parser, so the file is unreadable (`common/unreadable.ts`).
 * - A string is kept whole, so a comment marker inside it is text: `"..."` and `'...'`, the Kotlin raw string and the Java text block (`"""..."""`, many lines), and the PHP heredoc and
 *   nowdoc (`<<<ID` ... `ID`).
 * - A Kotlin string template is code inside a string: `${` in `"..."` and in `"""..."""` opens an expression that runs to its matching `}`, and that expression holds strings (with their
 *   own templates), comments, characters and braces to any depth (`"${"/*"}"` is one string). `$name` has no braces and is text. PHP reads `{$` and `${` in a double-quoted string and in
 *   a heredoc the same way (`"{$a["/*"]}"`); a single-quoted string and a nowdoc hold no code. Java has no template.
 * - What is never closed ends where the language ends it, and is kept as a string: a regular string or a character, at the line break (in PHP, which allows a line break in a string,
 *   at the end of the text); a raw string, a text block, a heredoc and a template at the end of the text. A comment inside a template belongs to the string that holds it, not to the node.
 * - A backtick string of PHP (shell execution) is not read: a name node cannot hold one.
 */

export type CommentLanguage = "java" | "kotlin" | "php";

/** A part of the text: code, a string (kept whole, with the templates in it) or a comment. */
export interface Piece {
  readonly kind: "code" | "string" | "comment";
  readonly from: number;
  readonly to: number;
}

/** What the scan is inside: a string of one quote, a `"""` string, a heredoc, or the code of a template. */
interface Frame {
  readonly kind: "quote" | "triple" | "heredoc" | "code";
  /** The quote of a `quote`, the label of a `heredoc`. */
  readonly mark: string;
  /** Whether `${` (and, in PHP, `{$`) opens code inside it. */
  readonly templates: boolean;
  /** For `code`: the braces opened in it and not yet closed. For `heredoc`: where its body starts. */
  depth: number;
}

const WORD = /\w/u;
// A PHP label is `[a-zA-Z_\x80-\xff][a-zA-Z0-9_\x80-\xff]*` (zend_language_scanner.l, LABEL): every byte of a non-ASCII character is in 0x80-0xff, so every non-ASCII character is a label character.
const LABEL_START = "[A-Za-z_\\u{80}-\\u{10ffff}]";
const LABEL_REST = "[A-Za-z0-9_\\u{80}-\\u{10ffff}]*";
const LABEL = `${LABEL_START}${LABEL_REST}`;
const LABEL_CHARACTER = /[A-Za-z0-9_\u{80}-\u{10ffff}]/u;
const LINE_END = /[\r\n]/gu;
const PHP_LINE_END = /[\r\n]|\?>/gu;
const HEREDOC_OPEN = new RegExp(`<<<[ \\t]*(?:'(${LABEL})'|"(${LABEL})"|(${LABEL}))\\r?\\n`, "uy");

/** The end (exclusive) of the block comment that opens at `from`: the text's end when it is never closed. A Kotlin block comment nests: a comment opened inside one is closed before the outer one ends. */
function blockEnd(text: string, from: number, nests: boolean): number {
  let depth = 1;
  let at = from + 2;
  let open = nests ? text.indexOf("/*", at) : -1;
  let close = text.indexOf("*/", at);
  while (depth > 0) {
    // The next closer and opener are searched again only when the scan has passed the one found, so each part of the text is searched once for each.
    if (close >= 0 && close < at) close = text.indexOf("*/", at);
    if (close < 0) return text.length;
    if (open >= 0 && open < at) open = text.indexOf("/*", at);
    if (open >= 0 && open < close) {
      depth += 1;
      at = open + 2;
    } else {
      depth -= 1;
      at = close + 2;
    }
  }
  return at;
}

/** The frame of the heredoc or nowdoc that opens at `at` (`<<<ID`, `<<<"ID"`, `<<<'ID'` and its line break), with the length of the opener; `undefined` when `at` opens none. */
function heredocAt(text: string, at: number): (Frame & { readonly length: number }) | undefined {
  HEREDOC_OPEN.lastIndex = at;
  const open = HEREDOC_OPEN.exec(text);
  if (open === null) return undefined;
  return { kind: "heredoc", mark: open[1] ?? open[2] ?? open[3] ?? "", templates: open[1] === undefined, depth: at + open[0].length, length: open[0].length };
}

/** What `${` or `{$` at `at` opens: the number of characters to skip into code, or `0` when it opens nothing. */
function templateAt(text: string, at: number, language: CommentLanguage): number {
  const next = text[at + 1];
  if (text[at] === "$" && next === "{") return 2;
  return language === "php" && text[at] === "{" && next === "$" ? 1 : 0;
}

/** The end of the line comment that opens at `at`: the first line terminator of the language (see the header), or the end of the text. */
function lineCommentEnd(text: string, at: number, php: boolean): number {
  const end = php ? PHP_LINE_END : LINE_END;
  end.lastIndex = at;
  const found = end.exec(text);
  return found === null ? text.length : found.index;
}

/** The parts of `text`, in order. */
export function piecesOf(text: string, language: CommentLanguage): Piece[] {
  return lexText(text, language).pieces;
}

/**
 * True when a line comment of the text ends at a CR that is not followed by LF, and something other than white space follows on the same line: the parsers of Java and Kotlin
 * read a lone CR as comment text, so what stands after it is a comment to them and code to the language (JLS 3.4; Kotlin `NL`). The text is not read the way the language reads it.
 */
export function hidesAfterLoneCarriageReturn(text: string, language: CommentLanguage): boolean {
  return language !== "php" && /\r(?!\n)/u.test(text) && lexText(text, language).lonely;
}

/** What the lexer made of a text: its pieces, and whether a line comment ends at a lone CR that has more than white space after it on the line. */
interface Lexed {
  readonly pieces: Piece[];
  readonly lonely: boolean;
}

function lexText(text: string, language: CommentLanguage): Lexed {
  let lonely = false;
  const pieces: Piece[] = [];
  const php = language === "php";
  const kotlin = language === "kotlin";
  const stack: Frame[] = [];
  let codeFrom = 0;
  let stringFrom = 0;
  let at = 0;
  const emit = (kind: Piece["kind"], from: number, to: number): void => {
    if (codeFrom < from) pieces.push({ kind: "code", from: codeFrom, to: from });
    pieces.push({ kind, from, to });
    codeFrom = to;
  };
  const enter = (frame: Frame): void => {
    if (stack.length === 0) stringFrom = at;
    stack.push(frame);
  };
  const leave = (end: number): void => {
    stack.pop();
    if (stack.length === 0) emit("string", stringFrom, end);
  };
  while (at < text.length) {
    const top = stack[stack.length - 1];
    const character = text[at] as string;
    const next = text[at + 1];
    if (top === undefined || top.kind === "code") {
      if ((character === "/" && next === "*") || (character === "/" && next === "/") || (php && character === "#" && next !== "[")) {
        let end: number;
        if (next === "*") {
          end = blockEnd(text, at, kotlin);
        } else {
          end = lineCommentEnd(text, at, php);
          if (text[end] === "\r" && text[end + 1] !== "\n" && /[^ \t\f\r\n]/u.test(text.slice(end + 1, lineCommentEnd(text, end + 1, false)))) lonely = true;
        }
        if (top === undefined) emit("comment", at, end);
        at = end;
      } else if (php && character === "<" && heredocAt(text, at) !== undefined) {
        const open = heredocAt(text, at) as Frame & { readonly length: number };
        enter(open);
        at += open.length;
      } else if (character === '"' && !php && next === '"' && text[at + 2] === '"') {
        enter({ kind: "triple", mark: '"""', templates: kotlin, depth: 0 });
        at += 3;
      } else if (character === '"' || character === "'") {
        enter({ kind: "quote", mark: character, templates: character === '"' && (kotlin || php), depth: 0 });
        at += 1;
      } else {
        if (top !== undefined && character === "{") top.depth += 1;
        else if (top !== undefined && character === "}") {
          if (top.depth === 0) stack.pop();
          else top.depth -= 1;
        }
        at += 1;
      }
      continue;
    }
    if (top.kind === "heredoc" && (at === top.depth || text[at - 1] === "\n")) {
      let from = at;
      while (text[from] === " " || text[from] === "\t") from += 1;
      if (text.startsWith(top.mark, from) && !LABEL_CHARACTER.test(text[from + top.mark.length] ?? "")) {
        at = from + top.mark.length;
        leave(at);
        continue;
      }
    }
    if (character === "\\" && (top.kind === "quote" || (top.kind === "triple" && !kotlin) || (top.kind === "heredoc" && top.templates))) {
      at += next === "\n" ? 1 : 2;
      continue;
    }
    if (top.kind === "quote") {
      if (character === top.mark) {
        at += 1;
        leave(at);
        continue;
      }
      if (character === "\n" && !php) {
        leave(at);
        continue;
      }
    } else if (top.kind === "triple" && character === '"' && next === '"' && text[at + 2] === '"') {
      at += 3;
      // The closing quotes of a Kotlin raw string are the last of a run of quotes: `""""` ends it after the first quote of content.
      if (kotlin) while (text[at] === '"') at += 1;
      leave(at);
      continue;
    }
    const skip = top.templates ? templateAt(text, at, language) : 0;
    if (skip > 0) enter({ kind: "code", mark: "", templates: false, depth: 0 });
    at += skip > 0 ? skip : 1;
  }
  if (stack.length > 0) emit("string", stringFrom, text.length);
  else if (codeFrom < text.length) pieces.push({ kind: "code", from: codeFrom, to: text.length });
  return { pieces, lonely };
}

/** The text of a node without the comments written inside it; each comment becomes one space. Strings are kept whole. */
export function withoutComments(text: string, language: CommentLanguage): string {
  if (!(language === "php" ? /[/#]/u.test(text) : text.includes("/"))) return text;
  let out = "";
  for (const piece of piecesOf(text, language)) out += piece.kind === "comment" ? " " : text.slice(piece.from, piece.to);
  return out;
}

/**
 * The text of a node without its comments and with the white space between tokens removed (one space stays between two words, so `a is B` is not `aisB`); strings are kept whole.
 * Two spellings of the same tokens, with or without comments between them, give the same text.
 */
export function compactCode(text: string, language: CommentLanguage): string {
  const out: string[] = [];
  let last = "";
  let gap = false;
  for (const piece of piecesOf(text, language)) {
    if (piece.kind === "string") {
      if (gap && WORD.test(last) && WORD.test(text[piece.from] ?? "")) out.push(" ");
      gap = false;
      out.push(text.slice(piece.from, piece.to));
      last = text[piece.to - 1] ?? "";
      continue;
    }
    const code = piece.kind === "comment" ? " " : text.slice(piece.from, piece.to);
    for (const character of code) {
      if (/\s/u.test(character)) {
        gap = true;
        continue;
      }
      if (gap && WORD.test(last) && WORD.test(character)) out.push(" ");
      gap = false;
      out.push(character);
      last = character;
    }
  }
  return out.join("");
}
