import type { InsightConfidence } from "./insights-graph-shared.js";

/**
 * Per-language knowledge shared by the WP9b insights: how much a missing edge proves
 * (`languageProfile`, used by dead code AND safe-delete so the two cannot drift) and which
 * identifiers a rename may produce (`isValidIdentifier`). Pure tables; no I/O.
 */

export interface LanguageProfile {
  /** Highest confidence the language's analysis depth justifies for "no incoming edge". */
  readonly cap: InsightConfidence;
  readonly reason?: string;
  /**
   * True when a missing edge is weak evidence (lexical or symbol-only analysis, unknown
   * language): safe-delete answers `unsure` instead of `safe`.
   */
  readonly semanticWeak: boolean;
}

export function languageProfile(language: string | undefined): LanguageProfile {
  switch (language) {
    case "typescript":
    case "javascript":
    case "csharp":
      return { cap: "high", semanticWeak: false };
    case "python":
      return {
        cap: "medium",
        semanticWeak: true,
        reason: "Python analysis is lexical (no type inference): a missing edge does not prove the name is unused",
      };
    case "go":
      return {
        cap: "low",
        semanticWeak: true,
        reason: "Go analysis has no semantic resolution (CALLS are name heuristics): a missing edge is weak evidence",
      };
    case "rust":
      return {
        cap: "low",
        semanticWeak: true,
        reason: "Rust analysis is symbol-level only (no semantic call resolution): a missing edge is weak evidence",
      };
    default:
      return {
        cap: "low",
        semanticWeak: true,
        reason: "the language has no known analysis depth, so absence of edges is weak evidence",
      };
  }
}

function words(text: string): ReadonlySet<string> {
  return new Set(text.split(" "));
}

const ECMASCRIPT_RESERVED = words(
  "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await",
);
const PYTHON_RESERVED = words(
  "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield",
);
const GO_RESERVED = words(
  "break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var",
);
const RUST_RESERVED = words(
  "as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async await dyn abstract become box do final macro override priv typeof unsized virtual yield try",
);
const CSHARP_RESERVED = words(
  "abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while",
);

const WITH_DOLLAR = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const WITHOUT_DOLLAR = /^[\p{L}_][\p{L}\p{N}_]*$/u;

/**
 * Whether `name` can be a declaration name in `language`: letters/digits/`_` (and `$` only in
 * TypeScript/JavaScript), not a reserved word. An unknown language gets the strict (no `$`)
 * character set but no keyword list, so a rename is never accepted more loosely than a known one.
 */
export function isValidIdentifier(language: string | undefined, name: string): boolean {
  const pattern = language === "typescript" || language === "javascript" ? WITH_DOLLAR : WITHOUT_DOLLAR;
  if (!pattern.test(name)) return false;
  switch (language) {
    case "typescript":
    case "javascript":
      return !ECMASCRIPT_RESERVED.has(name);
    case "python":
      return !PYTHON_RESERVED.has(name);
    case "go":
      return !GO_RESERVED.has(name);
    case "rust":
      // `_` is the wildcard pattern in Rust, not a name a symbol can be renamed to.
      return name !== "_" && !RUST_RESERVED.has(name);
    case "csharp":
      return !CSHARP_RESERVED.has(name);
    default:
      return true;
  }
}
