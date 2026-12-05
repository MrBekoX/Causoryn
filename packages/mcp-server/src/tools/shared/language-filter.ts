import { DEFAULT_INDEXED_ADAPTERS } from "../../composition/index.js";
import { CausorynToolError } from "../../errors.js";

/**
 * Languages an adapter writes onto its nodes besides its own name: the
 * TypeScript adapter analyzes .js/.jsx/.mjs/.cjs files too and labels those
 * nodes `javascript` (adapters/typescript analyzer-primitives `languageForPath`),
 * so `javascript` is an analyzed language although no adapter is called that.
 */
const ADAPTER_NODE_LANGUAGES: Readonly<Record<string, readonly string[]>> = {
  typescript: ["javascript"],
};

/**
 * Languages the indexer analyzes (the registered adapters and the node
 * languages they produce), sorted for a deterministic message.
 */
export function supportedAnalyzerLanguages(): readonly string[] {
  const languages = new Set<string>();
  for (const adapter of DEFAULT_INDEXED_ADAPTERS) {
    languages.add(adapter.language);
    for (const nodeLanguage of ADAPTER_NODE_LANGUAGES[adapter.language] ?? []) languages.add(nodeLanguage);
  }
  return [...languages].sort();
}

/**
 * Explicit language filters must name a language the indexer analyzes. A filter
 * naming any other language fails with UNSUPPORTED_LANGUAGE (TŞ §10.1) instead
 * of returning an empty or misleading result. Matching is case-insensitive;
 * `undefined` (no filter) always passes.
 *
 * The message says what comes next for a language that IS analyzed: the tools
 * that take this filter (causoryn_wiki_search) do not apply it yet and answer
 * INVALID_ARGUMENT, so naming an analyzed language is not a way out of this error.
 */
export function assertSupportedLanguageFilter(language: string | undefined): void {
  if (language === undefined) return;
  const supported = supportedAnalyzerLanguages();
  if (supported.includes(language.trim().toLowerCase())) return;
  throw new CausorynToolError(
    "UNSUPPORTED_LANGUAGE",
    `no analyzer is registered for language "${language}"; analyzed languages: ${supported.join(", ")}. This tool also does not apply a language filter yet, so leave the filter out`,
  );
}
