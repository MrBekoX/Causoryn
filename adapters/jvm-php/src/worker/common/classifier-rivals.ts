/**
 * Kotlin: the classifiers whose constructors are callables of the same name as a call that a search selected. A constructor or an `invoke` is a callable of the level that declares
 * the classifier (Kotlin specification, Overload resolution, Call without an explicit receiver), so a function a search found is not proven against it. The tests are the ones the
 * constructor path makes, never the spelling of the name.
 */
import { isCutName } from "../names.js";
import type { CallSite } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import type { Selection, SymbolEntry, SymbolIndex } from "./symbols.js";

/** The functions of a qualified name that a call with the arity can reach from a caller. */
type FunctionsNamed = (qualifiedName: string, arity: number, from: SymbolEntry) => Selection;

export class ClassifierRivals {
  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly functionsNamed: FunctionsNamed,
  ) {}

  /** True when a classifier is a callable of the called name next to the one a search selected: by its own name for a call without a receiver, nested under the type for `Type.name(args)`. */
  rival(caller: SymbolEntry, site: CallSite): boolean {
    if (site.form !== "call") return false;
    if (site.receiver.kind === "none") return this.named(caller, site);
    return site.receiver.kind === "type" && this.nested(caller, site, site.receiver.typeName, site.name);
  }

  /**
   * True when a classifier named like the call is in scope where it is written (a class, an interface or an object of the request that the name reaches, an imported or
   * default-imported one that is not in the request, or a type alias of that name).
   */
  private named(caller: SymbolEntry, site: CallSite): boolean {
    if (site.name.includes(".") || isCutName(site.name)) return false;
    if (this.index.aliases.anywhere(site.name)) return true;
    const resolved = this.index.resolveTypeName(caller, site.name, site.at);
    if (resolved.kind !== "external") return true;
    // A name brought in by an import that names a function of the request is that function, not a classifier; one that names nothing the request declares may be a class outside it.
    if (resolved.established === true) return this.functionsNamed(resolved.name, site.arity, caller).count === 0;
    return resolved.open === true;
  }

  /**
   * True when the type `typeName` (as written where the call is) has a nested classifier `name`: a class, interface or object that the request declares under it, or a nested type
   * alias. Its constructor is a callable of `Type.name(args)` at the level of the companion functions of `Type`, so neither is proven against the other.
   */
  private nested(caller: SymbolEntry, site: CallSite, typeName: string, name: string): boolean {
    const owner = this.index.resolveTypeName(caller, typeName, site.at);
    if (owner.kind === "external") return false;
    // `Type.name` is written on the type; the receiver the reader settles may be its companion object, whose classifiers are those of the type around it.
    const owners = [owner.entry.symbol.qualifiedName, ...(owner.entry.symbol.companion === true && owner.entry.symbol.parent !== undefined ? [owner.entry.symbol.parent] : [])];
    return owners.some((qualified) => this.index.lookupTypes(`${qualified}${this.index.settings.separator}${name}`).length > 0 || this.index.declaresNestedAlias(qualified, name));
  }

  /**
   * True for a construction written through a qualified name `Outer.Name(args)` whose `Outer` has a function `Name` in its companion object or, for an object, itself. That function is
   * a callable of the same name at the level of the constructor of the nested class.
   */
  staticFunction(caller: SymbolEntry, site: CallSite): boolean {
    const cut = site.name.lastIndexOf(".");
    if (cut < 0) return false;
    const owner = this.index.resolveTypeName(caller, site.name.slice(0, cut), site.at);
    if (owner.kind === "external") return false;
    const holder = owner.entry.symbol.singleton === true ? owner.entry : this.index.companionOf(owner.entry);
    return holder !== undefined && this.hierarchy.lookupMembers(holder, site.name.slice(cut + 1), site.arity, true, caller).found.count > 0;
  }
}
