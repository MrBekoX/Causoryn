import { invalidReport } from "./coverage-builder.js";

/**
 * Minimal, safe XML scanner for coverage reports (Cobertura, JaCoCo) — WP8.
 *
 * Deliberately not a general XML parser. Safety properties:
 * - No DTD processing: an external DOCTYPE id (`SYSTEM`/`PUBLIC`, as Cobertura and JaCoCo
 *   write) is skipped and never loaded; an internal subset (`[`) is rejected, so `<!ENTITY>`
 *   declarations (entity bombs, XXE) cannot exist.
 * - Only the five predefined entities and valid numeric character references are decoded;
 *   any other `&name;` stays literal text. Nothing is ever expanded recursively.
 * - Linear time: one forward pass using `indexOf` and char codes; every `indexOf` that fails
 *   throws immediately, so no region is rescanned. No regular expressions.
 * - Bounded: nesting depth, element count, attributes per element, attribute/name/text length.
 */

export interface XmlHandler {
  start(name: string, attributes: ReadonlyMap<string, string>, depth: number): void;
  end(name: string): void;
  /** Character data of the current element (only the first MAX_TEXT chars of each run). */
  text?(text: string): void;
}

export interface XmlScanLimits {
  readonly maxXmlDepth: number;
  readonly maxXmlElements: number;
}

const MAX_NAME_CHARS = 128;
const MAX_ATTRIBUTES = 64;
const MAX_ATTRIBUTE_CHARS = 4096;
const MAX_TEXT_CHARS = 8192;
const MAX_ENTITY_CHARS = 10;

function fail(message: string): never {
  throw invalidReport(`malformed XML: ${message}`);
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isNameStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 58 || code > 127
  );
}

function isNameChar(code: number): boolean {
  return isNameStart(code) || (code >= 48 && code <= 57) || code === 45 || code === 46;
}

function isXmlCharacter(code: number): boolean {
  return (
    code === 9 ||
    code === 10 ||
    code === 13 ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

const PREDEFINED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Value of "#123" / "#x1F" (body without '&' and ';'), or -1 when it is not a valid reference. */
function parseCharacterReference(body: string): number {
  const hex = body.charCodeAt(1) === 120;
  const start = hex ? 2 : 1;
  if (body.length <= start) return -1;
  let value = 0;
  for (let i = start; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    let digit: number;
    if (code >= 48 && code <= 57) digit = code - 48;
    else if (hex && code >= 97 && code <= 102) digit = code - 87;
    else if (hex && code >= 65 && code <= 70) digit = code - 55;
    else return -1;
    value = value * (hex ? 16 : 10) + digit;
  }
  return value;
}

/** Index of the ';' closing the entity that starts at `amp`, searching at most MAX_ENTITY_CHARS ahead (bounded work per '&'). */
function findEntityEnd(value: string, amp: number): number {
  const limit = Math.min(value.length, amp + 1 + MAX_ENTITY_CHARS);
  for (let i = amp + 1; i < limit; i += 1) {
    if (value.charCodeAt(i) === 59) return i;
  }
  return -1;
}

/** Decodes the five predefined entities and numeric references; everything else stays literal. */
export function decodeXmlEntities(value: string): string {
  let amp = value.indexOf("&");
  if (amp === -1) return value;
  const parts: string[] = [];
  let copied = 0;
  while (amp !== -1) {
    const semi = findEntityEnd(value, amp);
    let replacement: string | undefined;
    if (semi !== -1) {
      const body = value.slice(amp + 1, semi);
      if (body.charCodeAt(0) === 35) {
        const code = parseCharacterReference(body);
        if (code !== -1 && isXmlCharacter(code)) replacement = String.fromCodePoint(code);
      } else if (Object.hasOwn(PREDEFINED, body)) {
        replacement = PREDEFINED[body];
      }
    }
    if (replacement === undefined) {
      amp = value.indexOf("&", amp + 1);
      continue;
    }
    parts.push(value.slice(copied, amp), replacement);
    copied = (semi as number) + 1;
    amp = value.indexOf("&", copied);
  }
  parts.push(value.slice(copied));
  return parts.join("");
}

/** Position after the DOCTYPE declaration starting at `start`; rejects an internal subset. */
function skipDoctype(text: string, start: number): number {
  let quote = 0;
  for (let i = start + 9; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 91) {
      throw invalidReport("malformed XML: DOCTYPE internal subset is not allowed (no DTD or entity declarations are processed)");
    } else if (code === 62) {
      return i + 1;
    }
  }
  return fail("unterminated DOCTYPE");
}

function readName(text: string, from: number): number {
  let i = from;
  if (i >= text.length || !isNameStart(text.charCodeAt(i))) fail("invalid name");
  while (i < text.length && isNameChar(text.charCodeAt(i))) {
    i += 1;
    if (i - from > MAX_NAME_CHARS) fail("name too long");
  }
  return i;
}

function skipSpaces(text: string, from: number): number {
  let i = from;
  while (i < text.length && isWhitespace(text.charCodeAt(i))) i += 1;
  return i;
}

interface StartTag {
  readonly name: string;
  readonly attributes: Map<string, string>;
  readonly selfClosing: boolean;
  readonly next: number;
}

function readStartTag(text: string, lt: number): StartTag {
  const nameEnd = readName(text, lt + 1);
  const name = text.slice(lt + 1, nameEnd);
  const attributes = new Map<string, string>();
  let i = nameEnd;
  for (;;) {
    const afterSpaces = skipSpaces(text, i);
    if (afterSpaces >= text.length) return fail("unterminated start tag");
    const code = text.charCodeAt(afterSpaces);
    if (code === 62) return { name, attributes, selfClosing: false, next: afterSpaces + 1 };
    if (code === 47) {
      if (text.charCodeAt(afterSpaces + 1) !== 62) return fail("invalid start tag");
      return { name, attributes, selfClosing: true, next: afterSpaces + 2 };
    }
    if (afterSpaces === i) return fail("missing whitespace between attributes");
    const attrEnd = readName(text, afterSpaces);
    const attrName = text.slice(afterSpaces, attrEnd);
    const eq = skipSpaces(text, attrEnd);
    if (text.charCodeAt(eq) !== 61) return fail("attribute without a value");
    const quotePos = skipSpaces(text, eq + 1);
    const quote = text.charCodeAt(quotePos);
    if (quote !== 34 && quote !== 39) return fail("unquoted attribute value");
    const close = text.indexOf(quote === 34 ? '"' : "'", quotePos + 1);
    if (close === -1) return fail("unterminated attribute value");
    if (close - quotePos - 1 > MAX_ATTRIBUTE_CHARS) return fail("attribute value too long");
    const raw = text.slice(quotePos + 1, close);
    if (raw.includes("<")) return fail("'<' inside an attribute value");
    if (attributes.has(attrName)) return fail("duplicate attribute");
    if (attributes.size >= MAX_ATTRIBUTES) return fail("too many attributes on one element");
    attributes.set(attrName, decodeXmlEntities(raw));
    i = close + 1;
  }
}

function hasNonWhitespace(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) {
    if (!isWhitespace(text.charCodeAt(i))) return true;
  }
  return false;
}

export function scanXml(input: string, handler: XmlHandler, limits: XmlScanLimits): void {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const stack: string[] = [];
  let elements = 0;
  let sawRoot = false;
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const chunkEnd = lt === -1 ? text.length : lt;
    if (chunkEnd > i) {
      if (stack.length === 0) {
        if (hasNonWhitespace(text, i, chunkEnd)) fail("text outside the root element");
      } else if (handler.text !== undefined) {
        handler.text(decodeXmlEntities(text.slice(i, Math.min(chunkEnd, i + MAX_TEXT_CHARS))));
      }
    }
    if (lt === -1) break;
    i = lt;
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) fail("unterminated comment");
      i = end + 3;
    } else if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end === -1) fail("unterminated CDATA section");
      if (stack.length === 0) fail("CDATA outside the root element");
      handler.text?.(text.slice(i + 9, Math.min(end, i + 9 + MAX_TEXT_CHARS)));
      i = end + 3;
    } else if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end === -1) fail("unterminated processing instruction");
      i = end + 2;
    } else if (text.startsWith("<!DOCTYPE", i)) {
      if (sawRoot) fail("DOCTYPE after the root element");
      i = skipDoctype(text, i);
    } else if (text.startsWith("<!", i)) {
      fail("unsupported markup declaration");
    } else if (text.charCodeAt(i + 1) === 47) {
      const gt = text.indexOf(">", i + 2);
      if (gt === -1) fail("unterminated end tag");
      const name = text.slice(i + 2, gt).trim();
      const open = stack.pop();
      if (open === undefined || open !== name) fail("mismatched end tag");
      handler.end(name);
      i = gt + 1;
    } else {
      const tag = readStartTag(text, i);
      elements += 1;
      if (elements > limits.maxXmlElements) {
        throw invalidReport(`XML contains more than ${String(limits.maxXmlElements)} elements`);
      }
      if (stack.length === 0 && sawRoot) fail("multiple root elements");
      if (stack.length + 1 > limits.maxXmlDepth) {
        throw invalidReport(`XML nesting depth exceeds ${String(limits.maxXmlDepth)}`);
      }
      sawRoot = true;
      handler.start(tag.name, tag.attributes, stack.length);
      if (tag.selfClosing) handler.end(tag.name);
      else stack.push(tag.name);
      i = tag.next;
    }
  }
  if (stack.length > 0) fail("unclosed element");
  if (!sawRoot) fail("no root element");
}
