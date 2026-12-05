/**
 * Single source of truth for the `causoryn_wiki_annotate` input limits and
 * the plain-text rules (WP4, B9; TŞ v2.1 §16A.6). Both the advertised MCP
 * input schema (`schemas.ts`) and the handler (`wiki-annotate.ts`) import
 * these, so the published bounds can never drift from the enforced ones.
 */

export const WIKI_ANNOTATE_ACTIONS = [
  "add_note",
  "update_note",
  "remove_note",
  "add_alias",
  "remove_alias",
  "list_orphans",
] as const;
export type WikiAnnotateAction = (typeof WIKI_ANNOTATE_ACTIONS)[number];

export const WIKI_NOTE_BODY_MAX = 4000;
export const WIKI_NOTE_SECTION_KEY_MAX = 64;
export const WIKI_NOTE_SECTION_KEY_PATTERN = /^[a-z0-9-]{1,64}$/;
export const WIKI_ALIAS_MAX = 200;
export const WIKI_NOTES_PER_PAGE_MAX = 50;
export const WIKI_NOTES_PER_WORKSPACE_MAX = 2000;
export const WIKI_MANUAL_ALIASES_PER_PAGE_MAX = 20;
/** Orphaned notes returned by one `list_orphans` call (the true total is reported). */
export const WIKI_ORPHAN_LIST_LIMIT = 100;
/** Characters of an orphaned note's body shown in the listing. */
export const WIKI_ORPHAN_BODY_PREVIEW_MAX = 120;

/**
 * Format characters (Unicode Cf: zero-width, bidi marks and overrides, BOM,
 * soft hyphen, ...), the line (Zl) and paragraph (Zp) separators and the tag
 * block U+E0000-U+E007F. Written with property escapes so the source holds
 * no invisible characters.
 */
const FORMAT_OR_TAG_OR_SEPARATOR = /[\p{Cf}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]/u;
/** A surrogate half that is not part of a well-formed pair. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Characters that render as blank but are not format characters, so the
 * pattern above misses them: the Hangul choseong / jungseong fillers
 * (U+115F, U+1160), the Hangul filler (U+3164), the halfwidth Hangul filler
 * (U+FFA0) and the Braille blank (U+2800). Listed as numbers on purpose.
 */
const BLANK_LOOKING_CODES: ReadonlySet<number> = new Set([0x115f, 0x1160, 0x3164, 0xffa0, 0x2800]);
/** Spaces, separators, controls and format characters cannot carry a variation selector. */
const NOT_A_BASE_CHARACTER = /[\p{Z}\p{Cc}\p{Cf}]/u;

function isVariationSelector(code: number): boolean {
  return (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef);
}

/**
 * True when the text holds a blank-looking character, or a variation selector
 * that does not follow a base character (at the start, after a space, a line
 * break or another selector). A selector after a letter or an emoji is fine.
 */
function hasBlankLookingCharacter(text: string): boolean {
  let previous: string | undefined;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (BLANK_LOOKING_CODES.has(code)) return true;
    if (isVariationSelector(code)) {
      const followsBase =
        previous !== undefined &&
        !NOT_A_BASE_CHARACTER.test(previous) &&
        !isVariationSelector(previous.codePointAt(0) ?? 0);
      if (!followsBase) return true;
    }
    previous = character;
  }
  return false;
}

export type PlainTextViolation = "control" | "invisible" | "surrogate";

/**
 * Notes and aliases are plain text a person approves by reading it, so
 * nothing may hide from that reading: C0/C1 controls (NEL included) except
 * TAB and, for bodies, LF; Unicode format characters (zero-width, bidi
 * overrides and isolates, BOM, ...), the U+E0000 tag block, the line and
 * paragraph separators; blank-looking characters (Hangul fillers, Braille
 * blank, a variation selector without a base character); and lone
 * surrogates. Ordinary non-ASCII text (letters, symbols, emoji without
 * joiners, NBSP, the ideographic space) is accepted.
 */
export function plainTextViolation(text: string, allowNewline: boolean): PlainTextViolation | undefined {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 9) continue;
    if (code === 10 && allowNewline) continue;
    if (code < 32 || (code >= 127 && code <= 159)) return "control";
  }
  if (FORMAT_OR_TAG_OR_SEPARATOR.test(text)) return "invisible";
  if (hasBlankLookingCharacter(text)) return "invisible";
  if (LONE_SURROGATE.test(text)) return "surrogate";
  return undefined;
}

export const PLAIN_TEXT_RULE =
  "plain text without control, invisible (zero-width, direction-changing, tag, blank-looking filler) or unpaired-surrogate characters";
