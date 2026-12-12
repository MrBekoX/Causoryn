/**
 * What the symbol index hands out: a declaration with its file, what a type name stands for, and the selection of the declarations a
 * call can reach. These are plain values; the index that builds them is `SymbolIndex` (`symbols.ts`).
 */
import { MAX_AMBIGUITY_CANDIDATES } from "../limits.js";
import type { OutlineFile, SymbolDecl } from "../types.js";

/** A declaration together with the file it is in. */
export interface SymbolEntry {
  readonly symbol: SymbolDecl;
  readonly file: OutlineFile;
}

/** What a type name written in a file stands for. */
export type TypeResolution =
  /** A type declared in the request; `others` lists more declarations with the same qualified name. */
  | {
      readonly kind: "inset";
      readonly entry: SymbolEntry;
      readonly others: readonly SymbolEntry[];
      /** True when the name was bound through a wildcard import: a declaration of the same name in a file that was not analyzed would win. */
      readonly byWildcard?: true;
      /** True when a supertype of an enclosing class lies outside the request: it may declare a member type of the name, which would hide this one (JLS 8.5, 6.4.1). */
      readonly open?: true;
    }
  /**
   * A type outside the request. `established` is true when an import names it. `unfollowed` is true (Kotlin) when a scope binds the name to a type alias or to a classifier the worker
   * does not follow: the `name` is then the place of the declaration, not the type the name stands for.
   */
  | { readonly kind: "external"; readonly name: string; readonly established: boolean; readonly byWildcard?: true; readonly open?: true; readonly unfollowed?: true };

/** The classes and interfaces of the request that declare a member of one name: the types, and their keys (`entryKey`) in the same order and as a set. */
export interface DeclaringTypes {
  readonly list: readonly SymbolEntry[];
  readonly ids: readonly string[];
  readonly keys: ReadonlySet<string>;
}

/** The member types that a class inherits under a name, and whether a supertype outside the request may declare one too (see `Hierarchy.memberTypes`). */
export interface InheritedTypes {
  readonly found: readonly SymbolEntry[];
  readonly open: boolean;
}

/**
 * The separator between the receiver of a Kotlin extension and its name in the qualified name of the extension (`p.K.A;foo`). An extension
 * is a symbol of its own: if it were written `p.K.A.foo` it would be the same name as the member `foo` of a class `A` nested in `K`, and
 * the two declarations would merge. `;` is one of the characters that a name cannot contain on the JVM (JVMS 4.2.2: an unqualified name
 * must not contain `.`, `;`, `[` or `/`; the Kotlin compiler rejects them in a name written between backticks), so no member, class or
 * package name can spell it. The simple name of the symbol (`SymbolDecl.name`) stays `foo`, so lookups by name do not change.
 */
export const EXTENSION_SEPARATOR = ";";

/** The qualified-name segment of an extension: the receiver as written, the separator, and the name. */
export function extensionSegment(receiver: string, name: string): string {
  return `${receiver}${EXTENSION_SEPARATOR}${name}`;
}

/** True when a call with `callArity` arguments (`-1`: not countable) fits the parameters of `symbol`. */
export function arityAccepts(symbol: SymbolDecl, callArity: number): boolean {
  if (callArity < 0 || symbol.arity === undefined) return true;
  const minimum = symbol.minArity ?? (symbol.variadic === true ? Math.max(0, symbol.arity - 1) : symbol.arity);
  return callArity >= minimum && (symbol.variadic === true || callArity <= symbol.arity);
}

/** Key of a declaration: its file and qualified name. */
export function entryKey(entry: SymbolEntry): string {
  return `${entry.file.path}\u0000${entry.symbol.qualifiedName}`;
}

/**
 * What a call needs to know about the declarations it can reach: how many distinct nodes there are,
 * and the first `MAX_AMBIGUITY_CANDIDATES` of them in canonical (`entryKey`) order. Overloads share
 * one node, so they count once. Holding only these keeps the result of one call site small however
 * many overloads a name has.
 */
export interface Selection {
  readonly count: number;
  readonly first: readonly SymbolEntry[];
}

/** The selection of no declaration. */
export const NO_SELECTION: Selection = { count: 0, first: [] };

/**
 * Selects the canonical first declarations of `entries` in one pass: the result is the same as
 * sorting the distinct nodes by `entryKey` and slicing, without sorting them. A node that appears
 * more than once (overloads share one) is counted once and keeps its first entry.
 */
export function selectFirst(entries: Iterable<SymbolEntry>, limit: number = MAX_AMBIGUITY_CANDIDATES): Selection {
  const keys: string[] = [];
  const first: SymbolEntry[] = [];
  const seen = new Set<string>();
  let count = 0;
  for (const entry of entries) {
    const key = entryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    count += 1;
    if (limit <= 0) continue;
    if (first.length === limit && key >= (keys[limit - 1] ?? "")) continue;
    let at = first.length;
    while (at > 0 && key < (keys[at - 1] ?? "")) at -= 1;
    first.splice(at, 0, entry);
    keys.splice(at, 0, key);
    if (first.length > limit) {
      first.pop();
      keys.pop();
    }
  }
  return count === 0 ? NO_SELECTION : { count, first };
}

