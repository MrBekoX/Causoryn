/**
 * Java: what the supertype of an anonymous class puts in scope for a class declared inside its body. The body of an anonymous class is in the scope of the member
 * types and fields that its supertype declares or inherits, and that scope is nearer than a local type of the enclosing method or a type of the package (JLS 6.3, 6.4.1,
 * 8.5, 15.9.5). A supertype that is not written, is outside the request, or cannot be followed may declare any, so the binding is then open.
 */
import { MAX_ANONYMOUS_SUPERS } from "../limits.js";
import { entryKey, type InheritedTypes, type SymbolEntry, type TypeResolution } from "./entries.js";

/** What the anonymous scope asks of the symbol index (`SymbolIndex` has all of it; the index owns this reader, so the reader may not import the index). */
export interface AnonymousScopeIndex {
  readonly settings: { readonly separator: string };
  enclosingTypes(entry: SymbolEntry): SymbolEntry[];
  declaresLocalType(from: SymbolEntry, name: string): boolean;
  typeAt(qualifiedName: string, from?: SymbolEntry): TypeResolution | undefined;
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined;
  resolveTypeName(from: SymbolEntry, written: string, at?: number): TypeResolution;
}

export class AnonymousScope {
  /** The anonymous classes whose supertypes are being asked for a member type: a name that a supertype is written with is read in the scope of the type that holds it, which asks the same question again. */
  private readonly asking = new Set<string>();

  constructor(private readonly index: AnonymousScopeIndex) {}

  /**
   * Whether a member type of the name `head` that a supertype of an anonymous class around `outer` declares or inherits hides the local type `local`: `member` when
   * one does, `maybe` when a supertype is not written, is outside the request, or cannot be followed (it may declare one). Only the anonymous classes inside the
   * scope of `local` count; the ones around it are farther than the local type.
   */
  hides(outer: SymbolEntry, local: SymbolEntry, head: string): "member" | "maybe" | undefined {
    const supers = outer.symbol.anonymousSupers;
    if (supers === undefined) return undefined;
    const around = local.symbol.anonymousSupers?.length ?? 0;
    const inside = supers.length >= MAX_ANONYMOUS_SUPERS || around >= MAX_ANONYMOUS_SUPERS ? supers : supers.slice(around);
    const key = `${entryKey(outer)} ${head}`;
    if (inside.length === 0) return undefined;
    if (this.asking.has(key)) return "maybe";
    this.asking.add(key);
    try {
      let maybe = false;
      // The supertype of an anonymous class is written where the creation stands, outside the body: it is read in the scope of the type that holds the creation.
      const base = [outer, ...this.index.enclosingTypes(outer)].find((entry, at) => at > 0 && entry.symbol.outerScope !== "anonymous") ?? outer;
      const earlier: SymbolEntry[] = [];
      for (const supertype of inside) {
        if (supertype === null) return "maybe";
        const written = supertype.split(this.index.settings.separator, 1)[0] ?? supertype;
        // A local type of that name that is not read by offset (the holder of the creation is not a local class) is not told from the package type.
        if (outer.symbol.visible === undefined && this.index.declaresLocalType(base, written)) return "maybe";
        const resolved = this.index.resolveTypeName(base, supertype, outer.symbol.visible?.[0]);
        if (resolved.kind !== "inset" || resolved.open === true) return "maybe";
        // A supertype written inside the body of an anonymous class is read where the member types of that class's supertype are in scope.
        if (earlier.some((entry) => this.declaresMemberType(entry, written, outer))) return "maybe";
        earlier.push(resolved.entry);
        if (this.declaresMemberType(resolved.entry, head, outer)) return "member";
        maybe ||= this.index.inheritedMemberTypes(resolved.entry, head)?.open === true;
      }
      return maybe ? "maybe" : undefined;
    } finally {
      this.asking.delete(key);
    }
  }

  /** True when `type` declares or inherits a member type of the name; a private one of another file is not inherited (JLS 8.5). */
  private declaresMemberType(type: SymbolEntry, name: string, from: SymbolEntry): boolean {
    const declared = this.index.typeAt(`${type.symbol.qualifiedName}.${name}`, from);
    const own = declared?.kind === "inset" && !(declared.entry.symbol.access === "private" && declared.entry.file.path !== from.file.path);
    return own || (this.index.inheritedMemberTypes(type, name)?.found.length ?? 0) > 0;
  }
}
