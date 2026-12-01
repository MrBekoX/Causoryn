function isIdentCharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Tokens after which `/` begins a JavaScript/TypeScript regular expression literal
 * rather than a division operator.
 */
const JS_REGEX_PREFIX_TOKENS = new Set([
  "(",
  "[",
  "{",
  "}",
  ";",
  ",",
  ":",
  "?",
  "=",
  "=>",
  "!",
  "~",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "<",
  ">",
  "->",
  "::",
  "return",
  "throw",
  "case",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "of",
  "else",
  "do",
  "export",
  "default",
]);

/**
 * Linear-time comment-stripping lexer for brace-delimited languages (TS/JS/Go/Rust/C#).
 * Zero backtracking regexes; handles single-line comments, block comments, string
 * literals, JS/TS regex literals (`/pattern/flags`), nested template literal
 * `${ ... }` expressions, and CRLF cleanly. Exported for its tests.
 *
 * Regex literal candidates stay linear on hostile input (security finding F8):
 * a candidate that does not close on its line yields a plain `/` token and the
 * lexer goes on right after it, so later candidates on the same line would walk
 * the same tail again (one line of `(/[` repeated cost about n^2/6 reads). A
 * scan's next step depends only on its position and whether it is inside a
 * character class, so every such (position, state) a scan passes is marked;
 * a later scan that reaches a marked state has the same future and ends
 * unclosed too. Marks of a scan that does close are never reached again: the
 * lexer continues after that literal. Each (position, state) is thus walked
 * at most once by unclosed scans, and the tokens are exactly those of the
 * previous rescanning lexer.
 */
export function tokenizeBraceSource(
  content: string,
  options: { readonly isJsTs?: boolean } = {},
): string[] {
  const isJsTs = options.isJsTs ?? false;
  const tokens: string[] = [];
  const len = content.length;
  const templateBraceDepthStack: number[] = [];
  let i = 0;
  /**
   * Regex scan states already walked, per position: bit 1 outside a character
   * class, bit 2 inside one (allocated on the first regex candidate).
   */
  let walkedRegexStates: Uint8Array | undefined;

  /**
   * Scans the JS/TS regex literal candidate whose `/` is at `start`: returns
   * the index after its closing `/` and flags, or -1 when it does not close on
   * its line (line break, backslash before a line break, or end of input).
   */
  const scanJsRegexLiteral = (start: number): number => {
    walkedRegexStates ??= new Uint8Array(len);
    const walked = walkedRegexStates;
    let cur = start + 1;
    let inCharClass = false;
    while (cur < len) {
      const state = inCharClass ? 2 : 1;
      const seen = walked[cur] ?? 0;
      if ((seen & state) !== 0) {
        // An earlier scan walked on from this very state and did not close.
        return -1;
      }
      walked[cur] = seen | state;
      const code = content.charCodeAt(cur);
      if (code === 10 || code === 13) {
        // Regex literals cannot span unescaped line breaks
        return -1;
      }
      if (code === 92) {
        if (
          cur + 1 < len &&
          content.charCodeAt(cur + 1) !== 10 &&
          content.charCodeAt(cur + 1) !== 13
        ) {
          cur += 2;
          continue;
        }
        return -1;
      }
      if (code === 91) {
        inCharClass = true;
        cur += 1;
        continue;
      }
      if (code === 93) {
        inCharClass = false;
        cur += 1;
        continue;
      }
      if (code === 47 && !inCharClass) {
        cur += 1;
        while (cur < len && isAsciiAlphaCode(content.charCodeAt(cur))) {
          cur += 1;
        }
        return cur;
      }
      cur += 1;
    }
    return -1;
  };

  const scanJsTemplateChunk = (startIndex: number): void => {
    let cur = startIndex + 1;
    while (cur < len) {
      const code = content.charCodeAt(cur);
      if (code === 92) {
        cur = Math.min(len, cur + 2);
        continue;
      }
      if (code === 96) {
        cur += 1;
        tokens.push(content.slice(startIndex, cur));
        i = cur;
        return;
      }
      if (code === 36 && cur + 1 < len && content.charCodeAt(cur + 1) === 123) {
        cur += 2;
        tokens.push(content.slice(startIndex, cur));
        templateBraceDepthStack.push(0);
        i = cur;
        return;
      }
      cur += 1;
    }
    tokens.push(content.slice(startIndex, len));
    i = len;
  };

  while (i < len) {
    const ch = content.charCodeAt(i);
    // Whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i += 1;
      continue;
    }
    // Single-line comment //
    if (ch === 47 && i + 1 < len && content.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < len && content.charCodeAt(i) !== 10) i += 1;
      continue;
    }
    // Multi-line comment /* ... */
    if (ch === 47 && i + 1 < len && content.charCodeAt(i + 1) === 42) {
      i += 2;
      while (
        i + 1 < len &&
        !(content.charCodeAt(i) === 42 && content.charCodeAt(i + 1) === 47)
      ) {
        i += 1;
      }
      i = Math.min(len, i + 2);
      continue;
    }
    // JS/TS regex literal `/pattern/flags` (distinguished from division `/`)
    if (isJsTs && ch === 47) {
      const prev = tokens[tokens.length - 1];
      if (prev === undefined || JS_REGEX_PREFIX_TOKENS.has(prev)) {
        const end = scanJsRegexLiteral(i);
        if (end >= 0) {
          tokens.push(content.slice(i, end));
          i = end;
          continue;
        }
      }
      tokens.push("/");
      i += 1;
      continue;
    }
    // Template literal (`...${...}...`)
    if (ch === 96) {
      if (isJsTs) {
        scanJsTemplateChunk(i);
        continue;
      }
      const start = i;
      i += 1;
      while (i < len && content.charCodeAt(i) !== 96) {
        i += 1;
      }
      if (i < len) i += 1;
      tokens.push(content.slice(start, i));
      continue;
    }
    // Nested `{` / `}` inside JS/TS template interpolation `${ ... }`
    if (isJsTs && templateBraceDepthStack.length > 0) {
      if (ch === 123) {
        templateBraceDepthStack[templateBraceDepthStack.length - 1] =
          (templateBraceDepthStack[templateBraceDepthStack.length - 1] ?? 0) + 1;
        tokens.push("{");
        i += 1;
        continue;
      }
      if (ch === 125) {
        const depth = templateBraceDepthStack[templateBraceDepthStack.length - 1] ?? 0;
        if (depth > 0) {
          templateBraceDepthStack[templateBraceDepthStack.length - 1] = depth - 1;
          tokens.push("}");
          i += 1;
          continue;
        }
        templateBraceDepthStack.pop();
        scanJsTemplateChunk(i);
        continue;
      }
    }
    // Single- or double-quoted string literal ('...', "...")
    if (ch === 34 || ch === 39) {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const cur = content.charCodeAt(i);
        if (cur === 92) {
          i = Math.min(len, i + 2);
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push(content.slice(start, i));
      continue;
    }
    // Identifier / keyword / number
    if (isIdentCharCode(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentCharCode(content.charCodeAt(i))) i += 1;
      tokens.push(content.slice(start, i));
      continue;
    }
    // Two-char punctuation (`=>`, `::`, `->`, `++`, `--`, JSX `</`)
    if (i + 1 < len) {
      const pair = content.slice(i, i + 2);
      if (
        pair === "=>" ||
        pair === "::" ||
        pair === "->" ||
        pair === "++" ||
        pair === "--" ||
        pair === "</"
      ) {
        tokens.push(pair);
        i += 2;
        continue;
      }
    }
    tokens.push(content[i]!);
    i += 1;
  }
  return tokens;
}
