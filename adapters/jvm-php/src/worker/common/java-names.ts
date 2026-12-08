/**
 * What a Java type name stands for where it is written (JLS 6.4.1, 6.5.5.2, 7.5): the HEAD of the name (its first identifier) is bound by
 * the scopes in order, and the rest of the name is then looked up as member types of the type the head is bound to. A head that is bound
 * stays bound: a tail that is not a member type of it is not tried against another binding of the head (JLS 6.5.5.2).
 *
 * The order for a head, nearest scope first (javac `Resolve.findType`, JLS 6.4.1): a local class (the caller's job, `SymbolIndex.localHeadAt`);
 * for each enclosing class, innermost first, a member type it declares, then its type variables, then the member types it inherits (JLS 8.5);
 * a single-type import and a single-static import of a member type; a type of the package declared in another compilation unit; the types that
 * an import on demand and a static import on demand bring in. A scope that may hide the name and that the worker cannot see (a supertype outside
 * the request) makes the binding `open`: it is maybe another type.
 */
import { MAX_QUALIFIED_NAME_CHARS } from "../limits.js";
import type { InheritedTypes, SymbolEntry, TypeResolution } from "./entries.js";
import type { FileScope } from "./import-tables.js";

/** What the binding of a Java type name asks of the symbol index (`SymbolIndex` has all of it; the interface keeps this file free of an import cycle with it). */
export interface JavaNameIndex {
  /** The work budget of the request: the scans over the imports of a file pay for their steps from it. */
  readonly budget: { charge(steps?: number): boolean; readonly spent: boolean };
  enclosingTypes(entry: SymbolEntry): SymbolEntry[];
  enclosingChain(entry: SymbolEntry): { readonly types: SymbolEntry[]; readonly cut: boolean };
  /** The classes around a read of `head` in `from` that can change what it is bound to, innermost first; `undefined` when the work budget could not pay for the walk. */
  enclosingScopes(from: SymbolEntry, head: string, inside: boolean): SymbolEntry[] | undefined;
  namespaceOf(entry: SymbolEntry): string;
  lookupTypes(qualifiedName: string): SymbolEntry[];
  typeAt(qualifiedName: string, from?: SymbolEntry): TypeResolution | undefined;
  memberTypeAt(owner: SymbolEntry, name: string, from?: SymbolEntry): TypeResolution | undefined;
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined;
  scopeOf(path: string, block?: number, at?: number): FileScope;
  foldName(name: string): string;
  join(namespace: string, name: string): string;
}

/** Most segments of a written type name that are followed; a longer name is unknown. */
const MAX_NAME_SEGMENTS = 32;

/** True when the declaration `entry` has a type variable of the name. */
function hasTypeVariable(entry: SymbolEntry, name: string): boolean {
  return entry.symbol.typeVariables?.some((variable) => variable.name === name) === true;
}

/** True when the declaration `entry` is a local type inside a generic method or constructor that declares a type variable of the name (JLS 6.3: its scope is the whole declaration). */
function hasEnclosingVariable(entry: SymbolEntry, name: string): boolean {
  return entry.symbol.enclosingVariables?.some((variable) => variable.name === name) === true;
}

/**
 * True when the member type `found` is brought in by a single static import: it is static (JLS 8.5.1, 8.9, 8.10, 9.5) and accessible from the importing
 * file (JLS 7.5.3, 6.6.1): the import is in no class body, so a private member type is never imported and a package or protected one only from its own package.
 */
function importable(index: JavaNameIndex, from: SymbolEntry, found: SymbolEntry): boolean {
  if (found.symbol.staticMember !== true) return false;
  const access = found.symbol.access;
  return access === undefined || ((access === "package" || access === "protected") && index.namespaceOf(found) === index.namespaceOf(from));
}

/**
 * True when the type `found`, which an import on demand of `owner` (a type; `undefined` for a package) brings in, may be imported by the file of `from`:
 * the import brings in the accessible types only (JLS 7.5.2), and a static import on demand only the static ones (JLS 7.5.4). A private type is never
 * accessible there, a package or protected one only from its own package (the import is no class body), and the type is accessible only when every type that
 * encloses it, and the type `owner` named, are (JLS 6.6.1).
 */
function accessibleOnDemand(index: JavaNameIndex, from: SymbolEntry, found: SymbolEntry, owner: SymbolEntry | undefined, staticImport: boolean): boolean {
  if (staticImport && found.symbol.staticMember !== true) return false;
  const here = index.namespaceOf(from);
  const reaches = (entry: SymbolEntry): boolean => entry.symbol.access === undefined || (entry.symbol.access !== "private" && index.namespaceOf(entry) === here);
  if (owner === undefined) return reaches(found);
  // A chain that the work budget cut has types that were not looked at: the access is not proven, so the type is not taken as imported.
  const chain = index.enclosingChain(owner);
  return reaches(found) && !chain.cut && [owner, ...chain.types].every(reaches);
}

/** An unknown binding: the name is a type variable, or a member type that the worker cannot find; it stands for no type of the request. */
function unknown(name: string): TypeResolution {
  return { kind: "external", name, established: false, open: true };
}

/** What a member type `name` of `owner` stands for: the one it declares, or the one it inherits (`undefined` when it has none). */
function memberTypeOf(index: JavaNameIndex, from: SymbolEntry, owner: SymbolEntry, name: string): TypeResolution | undefined {
  const declared = index.memberTypeAt(owner, name, from);
  if (declared !== undefined) return declared;
  const inherited = index.inheritedMemberTypes(owner, name);
  const first = inherited?.found[0];
  if (first === undefined || inherited === undefined) return inherited?.open === true ? unknown(`${owner.symbol.qualifiedName}.${name}`) : undefined;
  const others = inherited.found.slice(1).filter((entry) => entry !== first);
  return { kind: "inset", entry: first, others: [], ...(inherited.open || others.length > 0 ? { open: true as const } : {}) };
}

/** The type that an import on demand or a static import on demand of `target` brings in under `name`: a member of the package or the type. */
function importedOnDemand(index: JavaNameIndex, from: SymbolEntry, target: string, name: string, staticImport: boolean): TypeResolution | undefined {
  const owner = index.lookupTypes(target)[0];
  const found = index.typeAt(`${target}.${name}`, from) ?? (owner === undefined ? undefined : memberTypeOf(index, from, owner, name));
  return found?.kind === "inset" && !accessibleOnDemand(index, from, found.entry, owner, staticImport) ? undefined : found;
}

/** The binding of the head of a name, or `undefined` when no scope binds it as a type (it may then be the first segment of a package). */
function bindHead(index: JavaNameIndex, from: SymbolEntry, head: string, at: number | undefined, inside: boolean): TypeResolution | undefined {
  let open = false;
  const marked = (resolved: TypeResolution): TypeResolution => (open ? { ...resolved, open: true } : resolved);
  if (hasTypeVariable(from, head) || hasEnclosingVariable(from, head)) return unknown(head);
  // A type declared in the body of an anonymous class is read past the anonymous class, whose supertypes may declare a member type of the name (JLS 15.9.5, 8.5). A name read
  // inside the body of `from` meets the members of `from` first; the anonymous class that holds `from` lies beyond them (the loop below marks it).
  if (from.symbol.outerScope === "anonymous" && !inside) open = true;
  // Only the classes that can change the binding are visited (see `LocalHiding.enclosingScopes`): a plain class that declares no member type of the name binds nothing and hides nothing.
  const scopes = index.enclosingScopes(from, head, inside);
  if (scopes === undefined) return unknown(head);
  for (const outer of scopes) {
    const declared = index.memberTypeAt(outer, head, from);
    if (declared !== undefined) return marked(declared);
    if (hasTypeVariable(outer, head)) return unknown(head);
    const inherited = index.inheritedMemberTypes(outer, head);
    if (inherited !== undefined) {
      const found = memberTypeOf(index, from, outer, head);
      if (found !== undefined && inherited.found.length > 0) return marked(found);
      if (inherited.open) open = true;
    }
    // The type variables of the generic method or constructor around a local class lie between the class and the type that holds the method.
    if (hasEnclosingVariable(outer, head)) return unknown(head);
    if (outer.symbol.outerScope === "anonymous") open = true;
  }
  const scope = index.scopeOf(from.file.path, from.symbol.block, at);
  let imported: TypeResolution | undefined;
  for (const decl of scope.explicit.get(index.foldName(head)) ?? []) {
    const resolved = index.typeAt(decl.target, from);
    if (resolved !== undefined) return marked(resolved);
    imported ??= { kind: "external", name: decl.target, established: true };
  }
  // A single-static-import of a member type shadows the types of the package and of the imports on demand (JLS 7.5.3, 6.4.1).
  for (const decl of scope.staticMembers.get(head) ?? []) {
    const owner = index.lookupTypes(decl.target)[0];
    const member = decl.member ?? head;
    if (owner === undefined) return marked(unknown(`${decl.target}.${member}`));
    const found = memberTypeOf(index, from, owner, member);
    if (found === undefined) continue;
    if (found.kind === "inset" && !importable(index, from, found.entry)) continue;
    return marked(found);
  }
  if (imported !== undefined) return marked(imported);
  const packaged = index.typeAt(index.join(index.namespaceOf(from), head), from);
  if (packaged !== undefined) return marked(packaged);
  // Every import on demand is asked for the name: the scan pays one step for each. A scan that the budget cannot pay is cut, so what an import on demand would bind is not
  // known: the name is open (it is not read as the type of the package or of another package that shares the simple name).
  if (!index.budget.charge(scope.wildcards.length + scope.staticWildcards.length)) return unknown(head);
  for (const [decls, staticImport] of [[scope.wildcards, false], [scope.staticWildcards, true]] as const) {
    for (const decl of decls) {
      const resolved = importedOnDemand(index, from, decl.target, head, staticImport);
      if (resolved?.kind === "inset") return marked({ ...resolved, byWildcard: true });
    }
  }
  return open ? unknown(head) : undefined;
}

/** The rest of a name: each segment is a member type of the type bound so far, the ones it declares and then the ones it inherits (JLS 6.5.5.2, 8.5). */
export function walkMemberTypes(index: JavaNameIndex, from: SymbolEntry, head: TypeResolution, tail: readonly string[]): TypeResolution {
  let current = head;
  for (const segment of tail) {
    if (current.kind === "external") {
      current = { ...current, name: `${current.name}.${segment}` };
      continue;
    }
    const next = memberTypeOf(index, from, current.entry, segment);
    if (next === undefined) return unknown(`${current.entry.symbol.qualifiedName}.${segment}`);
    current = { ...next, ...(current.byWildcard === true ? { byWildcard: true as const } : {}), ...(current.open === true && next.kind === "inset" ? { open: true as const } : {}) };
  }
  return current;
}

/**
 * What the Java type name `written` stands for where `from` reads it, except for a local class, which `SymbolIndex.resolveTypeName` has asked first. `inside` reads the name
 * in the body of `from` instead of in its header: the member types that `from` declares and inherits come first.
 */
export function bindJavaName(index: JavaNameIndex, from: SymbolEntry, written: string, at: number | undefined, inside = false): TypeResolution {
  const [head = "", ...tail] = written.trim().split(".");
  if (tail.length > MAX_NAME_SEGMENTS) return unknown(written.trim().slice(0, MAX_QUALIFIED_NAME_CHARS));
  const bound = bindHead(index, from, head, at, inside);
  if (bound === undefined) {
    const name = written.trim();
    return index.typeAt(name, from) ?? { kind: "external", name, established: false };
  }
  return walkMemberTypes(index, from, bound, tail);
}
