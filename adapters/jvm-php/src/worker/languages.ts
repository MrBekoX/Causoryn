/**
 * The registry of language supports of this worker build. It is empty in the core: each language
 * support (Java, Kotlin, PHP) adds its entry here when it is implemented. A worker started for a
 * language without an entry answers every request with `INVALID_ARGUMENT`.
 */
import { JAVA_SUPPORT } from "./java/outline.js";
import { kotlinSupport } from "./kotlin/outline.js";
import { PHP_SUPPORT } from "./php/outline.js";
import type { LanguageSupport, TreeSitterLanguage } from "./types.js";

/** Language supports by language id. */
export const LANGUAGES: Readonly<Partial<Record<TreeSitterLanguage, LanguageSupport>>> = {
  java: JAVA_SUPPORT,
  kotlin: kotlinSupport,
  php: PHP_SUPPORT,
};
