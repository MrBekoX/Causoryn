/**
 * PHP: the magic method that receives a call that no accessible method of the type matches (PHP manual, Overloading, Method overloading),
 * by the rule of the engine (Zend `get_static_method_fallback`).
 */
import type { CallSite } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import { entryKey, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/**
 * An instance call written `->` goes to `__call` of the type. A call written `::` goes to `__call`, in the
 * class of the object, only when `$this` exists and is an instance of the named class (the caller is an
 * instance method of that class or of a subtype), and only when the named class has `__call`; otherwise it
 * goes to `__callStatic` of the named class. A caller that is not inside a class has no `$this`.
 */
export function magicMethod(index: SymbolIndex, hierarchy: Hierarchy, caller: SymbolEntry, site: CallSite, start: SymbolEntry, includeSelf: boolean): Selection | undefined {
  const find = (type: SymbolEntry, name: string, self: boolean): Selection | undefined => {
    const found = hierarchy.lookupMembers(type, name, site.arity, self, caller).found;
    return found.count > 0 ? found : undefined;
  };
  if (site.text.includes("->")) return find(start, "__call", includeSelf);
  // In an anonymous class or a closure `$this` and the class scope are not those of the declaration that holds the call: either method may receive it.
  if (site.memberScope === "anonymous" || site.memberScope === "closure") {
    const either = [find(start, "__call", includeSelf), find(start, "__callStatic", includeSelf)].flatMap((found) => found?.first ?? []);
    return either.length === 0 ? undefined : selectFirst(either);
  }
  const scope = index.enclosingTypes(caller)[0];
  const hasThis = scope !== undefined && caller.symbol.kind === "Method" && caller.symbol.isStatic !== true;
  const sameOrSubtype = (type: SymbolEntry, of: SymbolEntry): boolean => hierarchy.levels(type, true).some((level) => level.some((entry) => entryKey(entry) === entryKey(of)));
  const named = site.receiver.kind === "super" || (scope !== undefined && sameOrSubtype(scope, start));
  if (hasThis && named && find(start, "__call", includeSelf) !== undefined) {
    const viaObject = find(scope, "__call", true);
    if (viaObject !== undefined) return viaObject;
  }
  return find(start, "__callStatic", includeSelf);
}
