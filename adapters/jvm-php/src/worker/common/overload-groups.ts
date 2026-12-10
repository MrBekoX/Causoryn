/**
 * The declarations of one name and arity that a hierarchy search meets, told apart by their parameter types. A framework that reads the annotations of a method through the methods it
 * overrides matches them by the parameter types (Spring's `AnnotationsScanner.isOverride`, Jersey's `ReflectionHelper.findMethodOnClassPA`), so `find(String)` of a superclass and
 * `find(Long)` of its subclass are two methods, never one. Declarations whose parameter types cannot be compared (a type variable, a type the request does not declare) stay together and mark
 * the group `unsure`: what the framework matches may differ from what is assumed, so a fact that rests on it is capped.
 */
import type { SymbolDecl } from "../types.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";
import { signatureRelation } from "./overloads.js";

/** A declaration of a method with the type that declares it. */
export interface Declared {
  readonly entry: SymbolEntry;
  readonly symbol: SymbolDecl;
}

/** One method of a hierarchy: its declarations in search order, and whether two of them may or may not be one method. */
export interface MethodGroup {
  readonly items: readonly Declared[];
  readonly unsure: boolean;
}

/** Most declarations of one name that are told apart; past it all of them form one unsure group. */
const MAX_COMPARED = 64;

/** The entry that stands for the method `item` in a signature comparison. */
export function asEntry(item: Declared): SymbolEntry {
  return { symbol: item.symbol, file: item.entry.file };
}

/** How the declarations `left` and `right` relate (see `signatureRelation`). */
export function relationOf(index: SymbolIndex, left: Declared, right: Declared): "same" | "different" | "maybe" {
  return signatureRelation(index, asEntry(left), asEntry(right));
}

/** Splits `list` (declarations of one name and arity, in search order) into the methods they are. */
export function methodGroups(index: SymbolIndex, list: readonly Declared[]): MethodGroup[] {
  if (list.length > MAX_COMPARED) return [{ items: list, unsure: true }];
  const groups: { items: Declared[]; unsure: boolean }[] = [];
  for (const item of list) {
    let home: { items: Declared[]; unsure: boolean } | undefined;
    for (const group of [...groups]) {
      let joins = false;
      let doubtful = false;
      for (const other of group.items) {
        const relation = relationOf(index, item, other);
        if (relation === "same") joins = true;
        else if (relation === "maybe") {
          joins = true;
          doubtful = true;
        }
      }
      if (!joins) continue;
      if (home === undefined) {
        home = group;
        group.items.push(item);
      } else {
        // The declaration joins two groups: they are one method as far as it is concerned.
        home.items.push(...group.items);
        groups.splice(groups.indexOf(group), 1);
      }
      if (doubtful) home.unsure = true;
    }
    if (home === undefined) groups.push({ items: [item], unsure: false });
  }
  // A group keeps the search order of its declarations (a merge may have put a later one before an earlier one).
  const position = new Map(list.map((item, at) => [item, at] as const));
  return groups.map((group) => ({ items: [...group.items].sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0)), unsure: group.unsure }));
}
