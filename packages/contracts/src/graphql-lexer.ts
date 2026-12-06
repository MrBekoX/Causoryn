import { ContractDiscoveryError } from "./errors.js";

/**
 * Hand-written, pull-based GraphQL lexer (GraphQL specification, October 2021,
 * section 2 "Language"). No dependency, no regular expressions: one forward
 * pass over UTF-16 code units, so the work is linear in the input and cannot
 * backtrack on hostile text.
 *
 * Ignored tokens: BOM, tab, space, line terminators (LF, CR LF, lone CR),
 * commas and `#` comments. Punctuators: `! $ & ( ) ... : = @ [ ] { | }`.
 *
 * Errors are `contracts/spec-invalid` with line/column and a fixed description
 * only: the message never echoes source text (no source leaks into logs or MCP
 * output), only a code point for an unexpected character.
 */

export type GraphqlTokenKind = "punct" | "name" | "int" | "float" | "string" | "blockString" | "eof";

export interface GraphqlToken {
  readonly kind: GraphqlTokenKind;
  /** Punctuator or name text; empty for numbers, strings and eof (never needed by the parser). */
  readonly value: string;
  /** 1-based line of the first character. */
  readonly line: number;
  /** 1-based line of the last character (differs for block strings). */
  readonly endLine: number;
  /** 1-based column of the first character. */
  readonly column: number;
}

const CH_TAB = 9;
const CH_LF = 10;
const CH_CR = 13;
const CH_SPACE = 32;
const CH_COMMA = 44;
const CH_BOM = 0xfeff;
const CH_QUOTE = 34;
const CH_BACKSLASH = 92;

const PUNCTUATORS = "!$&():=@[]{|}";

function isNameStart(code: number): boolean {
  return code === 95 || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isNameContinue(code: number): boolean {
  return isNameStart(code) || isDigit(code);
}

function isHexDigit(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

export class GraphqlLexer {
  readonly #text: string;
  #pos = 0;
  #line = 1;
  #lineStart = 0;

  constructor(text: string) {
    this.#text = text;
  }

  /** Throws a located `contracts/spec-invalid`; `description` must be a fixed string (no source text). */
  fail(description: string, line: number = this.#line, column: number = this.#pos - this.#lineStart + 1): never {
    throw new ContractDiscoveryError(
      "contracts/spec-invalid",
      `GraphQL syntax error at line ${String(line)}, column ${String(column)}: ${description}`,
    );
  }

  #code(offset = 0): number {
    return this.#text.charCodeAt(this.#pos + offset);
  }

  #newline(): void {
    // CR LF counts as one terminator.
    if (this.#code() === CH_CR && this.#code(1) === CH_LF) this.#pos += 1;
    this.#pos += 1;
    this.#line += 1;
    this.#lineStart = this.#pos;
  }

  #skipIgnored(): void {
    for (;;) {
      const code = this.#code();
      if (code === CH_SPACE || code === CH_TAB || code === CH_COMMA || code === CH_BOM) {
        this.#pos += 1;
      } else if (code === CH_LF || code === CH_CR) {
        this.#newline();
      } else if (code === 35 /* # */) {
        this.#pos += 1;
        for (;;) {
          const inner = this.#code();
          if (Number.isNaN(inner) || inner === CH_LF || inner === CH_CR) break;
          this.#pos += 1;
        }
      } else {
        return;
      }
    }
  }

  next(): GraphqlToken {
    this.#skipIgnored();
    const start = this.#pos;
    const line = this.#line;
    const column = start - this.#lineStart + 1;
    const code = this.#code();

    if (Number.isNaN(code)) return { kind: "eof", value: "", line, endLine: line, column };

    if (code === 46 /* . */) {
      if (this.#code(1) === 46 && this.#code(2) === 46) {
        this.#pos += 3;
        return { kind: "punct", value: "...", line, endLine: line, column };
      }
      return this.fail("unexpected character U+002E", line, column);
    }
    if (code < 128 && PUNCTUATORS.includes(String.fromCharCode(code))) {
      this.#pos += 1;
      return { kind: "punct", value: String.fromCharCode(code), line, endLine: line, column };
    }
    if (isNameStart(code)) {
      this.#pos += 1;
      while (isNameContinue(this.#code())) this.#pos += 1;
      return { kind: "name", value: this.#text.slice(start, this.#pos), line, endLine: line, column };
    }
    if (code === 45 /* - */ || isDigit(code)) return this.#number(line, column);
    if (code === CH_QUOTE) {
      return this.#code(1) === CH_QUOTE && this.#code(2) === CH_QUOTE
        ? this.#blockString(line, column)
        : this.#string(line, column);
    }
    return this.fail(`unexpected character U+${code.toString(16).toUpperCase().padStart(4, "0")}`, line, column);
  }

  #digits(): number {
    const begin = this.#pos;
    while (isDigit(this.#code())) this.#pos += 1;
    return this.#pos - begin;
  }

  #number(line: number, column: number): GraphqlToken {
    let float = false;
    if (this.#code() === 45) this.#pos += 1;
    if (this.#code() === 48 /* 0 */) {
      this.#pos += 1;
      if (isDigit(this.#code())) return this.fail("a number must not have a leading zero", line, column);
    } else if (this.#digits() === 0) {
      return this.fail("a number needs at least one digit", line, column);
    }
    if (this.#code() === 46 /* . */) {
      float = true;
      this.#pos += 1;
      if (this.#digits() === 0) return this.fail("a fraction needs at least one digit", line, column);
    }
    const exponent = this.#code();
    if (exponent === 69 /* E */ || exponent === 101 /* e */) {
      float = true;
      this.#pos += 1;
      const sign = this.#code();
      if (sign === 43 || sign === 45) this.#pos += 1;
      if (this.#digits() === 0) return this.fail("an exponent needs at least one digit", line, column);
    }
    const after = this.#code();
    if (after === 46 || isNameStart(after)) {
      return this.fail("a number must not be directly followed by a name or a dot", line, column);
    }
    return { kind: float ? "float" : "int", value: "", line, endLine: line, column };
  }

  #string(line: number, column: number): GraphqlToken {
    this.#pos += 1; // opening quote
    for (;;) {
      const code = this.#code();
      if (code === CH_QUOTE) {
        this.#pos += 1;
        return { kind: "string", value: "", line, endLine: line, column };
      }
      if (Number.isNaN(code) || code === CH_LF || code === CH_CR) {
        return this.fail("unterminated string", line, column);
      }
      if (code === CH_BACKSLASH) {
        this.#escape();
        continue;
      }
      if (code < 32 && code !== CH_TAB) return this.fail(`invalid character U+${code.toString(16).toUpperCase().padStart(4, "0")} in a string`);
      this.#pos += 1;
    }
  }

  #escape(): void {
    const kind = this.#code(1);
    // " \ / b f n r t
    if ([34, 92, 47, 98, 102, 110, 114, 116].includes(kind)) {
      this.#pos += 2;
      return;
    }
    if (kind !== 117 /* u */) return this.fail("invalid escape sequence in a string");
    if (this.#code(2) === 123 /* { */) {
      let cursor = 3;
      let value = 0;
      while (isHexDigit(this.#code(cursor))) {
        value = value * 16 + Number.parseInt(this.#text.charAt(this.#pos + cursor), 16);
        cursor += 1;
        if (cursor > 9) return this.fail("invalid unicode escape in a string");
      }
      const valid = cursor > 3 && this.#code(cursor) === 125 && value <= 0x10ffff && (value < 0xd800 || value > 0xdfff);
      if (!valid) return this.fail("invalid unicode escape in a string");
      this.#pos += cursor + 1;
      return;
    }
    for (let offset = 2; offset < 6; offset += 1) {
      if (!isHexDigit(this.#code(offset))) return this.fail("invalid unicode escape in a string");
    }
    this.#pos += 6;
  }

  #blockString(line: number, column: number): GraphqlToken {
    this.#pos += 3; // opening """
    for (;;) {
      const code = this.#code();
      if (Number.isNaN(code)) return this.fail("unterminated block string", line, column);
      if (code === CH_QUOTE && this.#code(1) === CH_QUOTE && this.#code(2) === CH_QUOTE) {
        this.#pos += 3;
        return { kind: "blockString", value: "", line, endLine: this.#line, column };
      }
      if (code === CH_BACKSLASH && this.#code(1) === CH_QUOTE && this.#code(2) === CH_QUOTE && this.#code(3) === CH_QUOTE) {
        this.#pos += 4; // \""" is an escaped triple quote
        continue;
      }
      if (code === CH_LF || code === CH_CR) {
        this.#newline();
        continue;
      }
      if (code < 32 && code !== CH_TAB) return this.fail(`invalid character U+${code.toString(16).toUpperCase().padStart(4, "0")} in a block string`);
      this.#pos += 1;
    }
  }
}
