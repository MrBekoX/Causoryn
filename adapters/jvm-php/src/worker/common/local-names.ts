/**
 * The identity of a local type (Java and Kotlin). A local type is visible only in its own block, after its declaration
 * (JLS 6.3, 14.3; Kotlin specification, Scopes and identifiers), so no lookup by name may reach it from outside. Its
 * qualified name therefore comes from the body that declares it and from its place in the source, never from a
 * declaration that anyone else can write:
 * - the holder names the body and ends in `(...)`, a mark no identifier can contain, so the name differs from every
 *   nested or top-level type (a factory function and a class may share a name);
 * - the first local type of a name in a holder keeps `holder.Name`, the later ones in source order add `$2`, `$3`, so
 *   overloads, sibling blocks and several initializers of one holder never share a name.
 */

/** The qualified name of a local type called `name` declared in the body `holder`, written `name()` (see the file comment); `counts` is the per-file counter of the walk. */
export function localTypeName(counts: Map<string, number>, holder: string, name: string): string {
  const base = `${holder}.${name}`;
  const seen = (counts.get(base) ?? 0) + 1;
  counts.set(base, seen);
  return seen === 1 ? base : `${base}$${String(seen)}`;
}
