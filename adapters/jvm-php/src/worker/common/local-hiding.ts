/**
 * Whether a member type hides a local type where a name is read (Java and Kotlin). The scope of a local class includes the classes declared after it, so a member type of
 * the name that one of those classes declares or inherits hides the local class throughout its body (JLS 6.3, 6.4.1).
 */
import type { AnonymousScope } from "./anonymous-scope.js";
import type { InheritedTypes, SymbolEntry, TypeResolution } from "./entries.js";

/** What the question asks of the symbol index (`SymbolIndex` has all of it; the index calls this function, so it may not be imported here). */
export interface LocalHidingIndex {
  readonly settings: { readonly language?: string };
  readonly anonymous: AnonymousScope;
  enclosingTypes(entry: SymbolEntry): SymbolEntry[];
  memberTypeAt(owner: SymbolEntry, name: string, from?: SymbolEntry): TypeResolution | undefined;
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined;
}

/**
 * Whether a member type of the name hides the local type `local` where `from` reads it: "member" when one is declared or inherited by a class inside the scope of
 * `local`, "maybe" when a supertype outside the request, or an anonymous body that fails a check of `AnonymousScope`, may declare one.
 *
 * Java: the type that is read (`from`, when it is a type) counts too: a name read in its body meets its own member types first, and the anonymous bodies that enclose
 * it enclose its header as well. Only the bodies inside the scope of `local` count; the ones around the declaration of `local` lie farther than it.
 */
export function hiddenByMember(index: LocalHidingIndex, from: SymbolEntry, local: SymbolEntry, head: string, inside: boolean): "member" | "maybe" | undefined {
  const start = local.symbol.visible?.[0];
  if (start === undefined) return undefined;
  const chain = index.enclosingTypes(from);
  const inScope = (entry: SymbolEntry): boolean => (entry.symbol.visible?.[0] ?? -1) >= start;
  // The classes that lie inside the scope of `local`: from the innermost out to the outermost local class declared after it.
  const innermost = chain.map(inScope).lastIndexOf(true);
  const java = index.settings.language === "java";
  const self = java && (from.symbol.kind === "Class" || from.symbol.kind === "Interface") ? from : undefined;
  const reading = inside && self !== undefined && (inScope(self) || innermost >= 0) ? [self, ...chain.slice(0, innermost + 1)] : chain.slice(0, innermost + 1);
  let maybe = false;
  for (const outer of reading) {
    const inherited = outer === local ? undefined : index.inheritedMemberTypes(outer, head);
    if (outer !== local && (index.memberTypeAt(outer, head, from) !== undefined || (inherited?.found.length ?? 0) > 0)) return "member";
    maybe ||= inherited?.open === true;
  }
  const top = self ?? chain[0];
  if (java && top !== undefined && index.anonymous.opensType(top, head, index.anonymous.count(local))) maybe = true;
  return maybe ? "maybe" : undefined;
}
