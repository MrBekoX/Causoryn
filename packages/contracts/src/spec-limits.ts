/**
 * Parser limits for one contract spec document (leaf module, no imports).
 *
 * `parse-safety.ts` enforces them and re-exports them; `projection-budget.ts` derives its default
 * work budget from MAX_SPEC_NODES. Keeping the constants here means neither of those two modules
 * imports the other at runtime (no module cycle: tests/repo-architecture-policy.test.ts).
 */

/** Tek spec dosyası için UTF-8 bayt üst sınırı (TŞ §20 maxFileBytes ile aynı kibarlıkta). */
export const MAX_SPEC_BYTES = 1_048_576; // 1 MiB

/** Çözümlenmiş JS yapısının izin verilen en fazla iç içe derinliği. */
export const MAX_SPEC_DEPTH = 64;

/** Çözümlenmiş yapıdaki toplam node kotası (alias bombası savunma derinliği). */
export const MAX_SPEC_NODES = 250_000;

/** Ham metin taramasında izin verilen en fazla parantez derinliği (parser önü). */
export const MAX_TEXT_NESTING = 100;

/** Max nested object depth expanded below a schema root (root properties are depth 0). */
export const MAX_NESTED_SCHEMA_DEPTH = 8;

/** Max total nested properties expanded under one root schema (prevents wide/alias blowup). */
export const MAX_NESTED_SCHEMA_NODES = 1_000;
