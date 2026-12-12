/**
 * What a Kotlin or PHP type name stands for where it is written (Java binds its names its own way, see `java-names.ts`). The HEAD of the name (its first segment) is bound by the
 * scopes in order, and the rest of the name is then read in what the head names; a head that is bound stays bound, and a rest that the bound head does not have is not tried
 * against a farther head (Kotlin specification, Scopes and identifiers: Linked scopes). The order, nearest scope first:
 * - the classifier scope of each enclosing class, innermost first: the nested classes and type aliases it declares, then the ones its companion object declares (Kotlin specification,
 *   Declarations: Classifier declaration scopes and Companion objects). PHP has none: a class is never declared inside another, so a class name written in a method is bound by the
 *   imports and the namespace only (PHP manual, Namespaces: name resolution rules);
 * - an explicit import, which binds whether or not the request declares its target and shadows the namespace and the imports on demand (JLS 6.4.1; PHP manual, Name resolution rules);
 * - the package or namespace of the declaration, its type aliases, then the imports on demand and the written name as a qualified name.
 */
import type { SymbolEntry, TypeResolution } from "./entries.js";
import type { FileScope } from "./import-tables.js";
import { nestedTypeOf, type NestedTypeIndex } from "./member-types.js";

/** What the binding asks of the symbol index (`SymbolIndex` has all of it; the interface keeps this file free of an import cycle with it). */
export interface TypeBindingIndex extends NestedTypeIndex {
  /** The work budget of the request: the scans over the imports of a file pay for their steps from it. */
  readonly budget: { charge(steps?: number): boolean; readonly spent: boolean };
  readonly settings: { readonly separator: string; readonly language?: string };
  /** The types that enclose a declaration, innermost first, and whether the walk was cut by the work budget. */
  enclosingChain(entry: SymbolEntry): { readonly types: SymbolEntry[]; readonly cut: boolean };
  companionOf(type: SymbolEntry): SymbolEntry | undefined;
  /** The qualified names of the types that declare a member type under the simple name (companion objects included as owners); `undefined` when the table cannot answer for the name. */
  memberTypeOwners(name: string): readonly string[] | undefined;
  /** True when a type alias, nested or not, is declared under the simple name somewhere in the request. */
  mayHaveTypeAlias(name: string): boolean;
  declaresNestedAlias(owner: string, name: string): boolean;
  declaresTypeAlias(namespace: string, name: string): boolean;
  namespaceOf(entry: SymbolEntry): string;
  scopeOf(path: string, block?: number, at?: number): FileScope;
  foldName(name: string): string;
  join(namespace: string, name: string): string;
}

/** A name that is not bound by any scope the worker reads: it stands for itself. */
const opaque = (name: string): TypeResolution => ({ kind: "external", name, established: false });

/** A name that is bound but not followed: the scope names it (a type alias, a classifier that has no nested classifier of the rest) and the worker does not read what it stands for. */
const unfollowed = (name: string, byWildcard?: true): TypeResolution =>
  byWildcard === true
    ? { kind: "external", name, established: false, unfollowed: true, byWildcard: true }
    : { kind: "external", name, established: false, unfollowed: true };

/** Binds the type name `written`, written inside the declaration `from` at the offset `at`. */
export function bindTypeName(index: TypeBindingIndex, from: SymbolEntry, written: string, at?: number): TypeResolution {
  const separator = index.settings.separator;
  const name = written.trim();
  if (name.startsWith(separator)) {
    const absolute = name.slice(1);
    return index.typeAt(absolute, from) ?? opaque(absolute);
  }
  const head = name.split(separator, 1)[0] ?? name;
  const tail = name.slice(head.length);
  // A class scope binds the head only through a nested classifier or a nested alias of that name: when no class of the request declares one, no enclosing class has to be asked.
  const nothingNested = index.memberTypeOwners(head)?.length === 0 && !index.mayHaveTypeAlias(head);
  let cut = false;
  if (index.settings.language !== "php" && !nothingNested) {
    const chain = index.enclosingChain(from);
    cut = chain.cut;
    for (const outer of chain.types) {
      const found = boundInScopeOf(index, outer, from, name, head, tail);
      if (found !== undefined) return found;
      // The nested classifiers of the companion object of a class come after its own and before the package.
      const companion = index.companionOf(outer);
      const inCompanion = companion === undefined ? undefined : boundInScopeOf(index, companion, from, name, head, tail);
      if (inCompanion !== undefined) return inCompanion;
    }
  }
  const outside = bindOutside(index, from, name, head, tail, at);
  // The classes the cut chain skipped may declare a classifier of the name that binds before everything outside: the binding is not proven.
  return cut ? { ...outside, open: true } : outside;
}

/**
 * What the classifier scope of the type `scope` makes of the written name: the nested type it declares, a nested type alias (it stands for a type that is not followed), or, when
 * the head of a qualified name is a classifier of this scope that has no nested classifier of the rest, a name that is not followed.
 */
function boundInScopeOf(index: TypeBindingIndex, scope: SymbolEntry, from: SymbolEntry, name: string, head: string, tail: string): TypeResolution | undefined {
  const nested = nestedTypeOf(index, scope, name, from);
  if (nested !== undefined) return nested;
  const owner = scope.symbol.qualifiedName;
  if (index.declaresNestedAlias(owner, head) || (tail !== "" && nestedTypeOf(index, scope, head, from) !== undefined)) return unfollowed(`${owner}.${name}`);
  return undefined;
}

/** What a name stands for when no enclosing class has a classifier of its head. */
function bindOutside(index: TypeBindingIndex, from: SymbolEntry, name: string, head: string, tail: string, at: number | undefined): TypeResolution {
  const separator = index.settings.separator;
  // A Kotlin qualified name binds its head once: a class that a package or an import on demand declares under the head is that head, whether or not it has the nested classifier the rest names.
  const qualifiedKotlin = tail !== "" && index.settings.language === "kotlin";
  const scope = index.scopeOf(from.file.path, from.symbol.block, at);
  let external: TypeResolution | undefined;
  for (const decl of scope.explicit.get(index.foldName(head)) ?? []) {
    const resolved = index.typeAt(`${decl.target}${tail}`, from);
    if (resolved !== undefined) return resolved;
    external ??= { kind: "external", name: `${decl.target}${tail}`, established: true };
  }
  if (external !== undefined) return external;
  const namespace = index.namespaceOf(from);
  const sameNamespace = index.typeAt(index.join(namespace, name), from);
  if (sameNamespace !== undefined) return sameNamespace;
  if (qualifiedKotlin && index.typeAt(index.join(namespace, head), from) !== undefined) return unfollowed(index.join(namespace, name));
  // A type alias is a classifier of its package: it comes before the star imports, and it stands for a type the worker does not follow (Kotlin specification, Packages and imports).
  if (index.declaresTypeAlias(namespace, head)) return unfollowed(index.join(namespace, name));
  // Every import on demand is asked twice (a type alias of the head, then the type): the scan pays two steps for each, and a spent budget leaves the name open.
  const wildcards = index.budget.charge(2 * scope.wildcards.length) ? scope.wildcards : [];
  const aliasImports = wildcards.filter((decl) => index.declaresTypeAlias(decl.target, head));
  if (aliasImports.length > 0) {
    const hit = unfollowed(index.join((aliasImports[0] as (typeof aliasImports)[number]).target, name), true);
    return aliasImports.length > 1 ? { ...hit, open: true } : hit;
  }
  for (const decl of wildcards) {
    const resolved = index.typeAt(`${decl.target}${separator}${name}`, from);
    if (resolved?.kind === "inset") return { ...resolved, byWildcard: true };
    if (qualifiedKotlin && index.typeAt(`${decl.target}${separator}${head}`, from) !== undefined) return unfollowed(`${decl.target}${separator}${name}`, true);
  }
  if (separator === ".") {
    const qualified = index.typeAt(name, from);
    if (qualified !== undefined) return qualified;
  }
  return external ?? opaque(name);
}
