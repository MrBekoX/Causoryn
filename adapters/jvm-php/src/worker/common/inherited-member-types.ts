/**
 * Java inherited member-type lookup (JLS 8.5): walks supertypes of `outer` to collect member types
 * named `name`, stopping each path at the first supertype declaring `name` (hiding).
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import type { Supertypes } from "./supertypes.js";
import { JAVA_LANG_ENUM_MEMBER_TYPES } from "./platform-types.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** What `collectMemberTypes` answers. */
export interface MemberTypes {
  readonly found: readonly SymbolEntry[];
  readonly open: boolean;
}

/** Walks supertypes of `outer` to find inherited member types named `name`. */
export function collectMemberTypes(
  index: SymbolIndex,
  supertypesOf: (entry: SymbolEntry) => Supertypes,
  outer: SymbolEntry,
  name: string,
): MemberTypes {
  const found = new Map<string, SymbolEntry>();
  const namespace = index.namespaceOf(outer);
  let open = false;
  const seen = new Set<string>([entryKey(outer)]);
  const visit = (type: SymbolEntry, depth: number): void => {
    if (depth >= MAX_HERITAGE_HOPS || !index.budget.charge()) {
      open = true;
      return;
    }
    const supertypes = supertypesOf(type);
    if (supertypes.unknownParent || supertypes.unknownInterface) open = true;
    // Every enum has `java.lang.Enum` as its superclass (JLS 8.9), which declares `EnumDesc` (Java 12+).
    if (type.symbol.isEnum === true && index.settings.language === "java" && JAVA_LANG_ENUM_MEMBER_TYPES.has(name)) open = true;
    const direct = supertypes.parent === undefined ? supertypes.interfaces : [supertypes.parent, ...supertypes.interfaces];
    for (const supertype of direct) {
      if (seen.has(entryKey(supertype))) continue;
      seen.add(entryKey(supertype));
      const declared = index.memberTypesNamed(supertype, name);
      if (declared.length === 0) {
        visit(supertype, depth + 1);
        continue;
      }
      for (const member of declared) {
        const access = member.symbol.access;
        if (access === "private" || (access === "package" && index.namespaceOf(member) !== namespace)) continue;
        found.set(entryKey(member), member);
      }
    }
  };
  visit(outer, 0);
  return { found: [...found.values()], open };
}
