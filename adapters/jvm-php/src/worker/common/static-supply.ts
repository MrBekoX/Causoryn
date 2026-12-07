/**
 * The members that static imports bring in (JLS 7.5.3, 7.5.4): the accessible static members of the imported
 * type, the ones it inherits included, that the caller may reach (JLS 6.6). `found` joins what every import
 * supplies, so two imports that both supply a member of the name and argument count leave several
 * declarations, which no import proves. `implicit` is true when an imported type has a member of the name
 * that it does not declare (an enum's `values`); `doubt` is the first reason a supplied member is not proven,
 * `doubts` every one, and `visible` the declarations of the name in the supertype graph of each imported type.
 */
import type { CallSite, ImportDecl } from "../types.js";
import { doubtOf, type Doubt, type Hierarchy } from "./hierarchy.js";
import { selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** What the static imports supply under one name. */
export interface StaticSupply {
  readonly found: Selection;
  readonly doubt: Doubt | "unseen" | undefined;
  readonly doubts: readonly (Doubt | "unseen")[];
  readonly visible: readonly SymbolEntry[];
  readonly implicit: boolean;
}

export function staticSupply(index: SymbolIndex, hierarchy: Hierarchy, caller: SymbolEntry, site: CallSite, decls: readonly ImportDecl[]): StaticSupply {
  const entries: SymbolEntry[] = [];
  const visible: SymbolEntry[] = [];
  const doubts: (Doubt | "unseen")[] = [];
  let doubt: Doubt | "unseen" | undefined;
  let unseen = false;
  let implicit = false;
  for (const decl of decls) {
    const type = index.lookupTypes(decl.target)[0];
    if (type === undefined) {
      unseen = true;
      continue;
    }
    const name = decl.member === undefined || decl.member === "*" ? site.name : decl.member;
    const lookup = hierarchy.lookupMembers(type, name, site.arity, true, caller, true);
    implicit ||= lookup.implicit === true && lookup.found.count === 0;
    // An imported type with a supertype outside the request that declares nothing of the name itself may still take it from that supertype.
    unseen ||= lookup.found.count === 0 && hierarchy.hasOpenChain(type);
    entries.push(...lookup.found.first);
    visible.push(...lookup.visible.first);
    const own = doubtOf(lookup);
    if (own !== undefined) doubts.push(own);
    doubt ??= own;
  }
  if (unseen) doubts.push("unseen");
  return { found: selectFirst(entries), doubt: unseen ? (doubt ?? "unseen") : doubt, doubts, visible, implicit };
}
