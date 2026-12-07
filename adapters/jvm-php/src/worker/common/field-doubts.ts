/**
 * Java: when the first name of a receiver written like a type (`K.f()`, `K.Inner.f()`) may be a variable instead. A simple name that could be an expression
 * name or a type name is an expression name (JLS 6.4.2, 6.5.2), so a field that is in scope at the call hides a type of the same name, wherever the field is
 * declared: in the class, in a class or interface it inherits (JLS 8.3, 9.3), in an enclosing class, in the superclass of an anonymous class, as an enum
 * constant, or brought in by a static import (JLS 7.5.3, 7.5.4). The fields of the class itself and of its enclosing classes are read where the call is
 * written (the receiver is then typed); this asks about the others.
 */
import type { CallSite, FieldDecl } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

const NUL = "\u0000";

export class FieldDoubts {
  /** Name and owner key -> the fields of that name the owner declares; built on the first question. */
  private table: Map<string, FieldDecl[]> | undefined;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /**
   * True when a variable named like the head of `typeName` may be in scope for the call `site` written in `caller`: a field of a class around the call or of a
   * supertype of one, a field of a supertype of an anonymous class around it, a field a single static import names, or one that a static import on demand
   * may bring in (a class outside the request may declare any).
   */
  mayBeField(caller: SymbolEntry, site: CallSite, typeName: string): boolean {
    if (this.index.settings.language !== "java") return false;
    const head = typeName.split(".", 1)[0] ?? typeName;
    const anywhere = this.declared(head);
    const scope = this.index.scopeOf(caller.file.path, caller.symbol.block, site.at);
    const staticOwners = [...(scope.staticMembers.get(head) ?? []), ...scope.staticWildcards].map((decl) => ({ decl, owner: this.index.lookupTypes(decl.target)[0] }));
    // A static import of a class outside the request may bring a field of the name in; nothing of the request shows it.
    if (staticOwners.some(({ decl, owner }) => owner === undefined && (decl.member === "*" || decl.member === head))) return true;
    if (!anywhere) return false;
    const around = this.index.enclosingTypes(caller);
    for (const start of around) if (this.reaches(start, head, caller, false)) return true;
    for (const supertype of site.anonymousSupers ?? []) {
      const resolved = supertype === null ? undefined : this.index.resolveTypeName(caller, supertype, site.at);
      if (resolved?.kind === "inset" && this.reaches(resolved.entry, head, caller, false)) return true;
    }
    return staticOwners.some(({ decl, owner }) => owner !== undefined && (decl.member === "*" || decl.member === head) && this.reaches(owner, head, caller, true));
  }

  /** True when some type of the request declares a field of the name. */
  private declared(name: string): boolean {
    for (const key of this.fields().keys()) if (key.startsWith(`${name}${NUL}`)) return true;
    return false;
  }

  /**
   * True when the type `start` has, itself or through a supertype, a field named `name` that the code of `from` may see: the type's own, any other that is not
   * private (and, with package access, in the package of `from`); for a static import only a static one. A supertype outside the request may declare one too.
   */
  private reaches(start: SymbolEntry, name: string, from: SymbolEntry, staticOnly: boolean): boolean {
    // A supertype outside the request of a class around the call is the doubt of the name's own lookup; a class a static import names has no such lookup.
    if (staticOnly && this.hierarchy.hasOpenChain(start)) return true;
    const here = this.index.namespaceOf(from);
    for (const level of this.hierarchy.levels(start, true)) {
      for (const type of level) {
        for (const field of this.fields().get(`${name}${NUL}${entryKey(type)}`) ?? []) {
          if (staticOnly && field.isStatic !== true) continue;
          const own = entryKey(type) === entryKey(start) && !staticOnly;
          if (own || (field.access !== "private" && (field.access !== "package" || this.index.namespaceOf(type) === here))) return true;
        }
      }
    }
    return false;
  }

  private fields(): Map<string, FieldDecl[]> {
    if (this.table !== undefined) return this.table;
    const table = new Map<string, FieldDecl[]>();
    for (const file of this.index.files) {
      for (const field of file.fields ?? []) {
        const owner = this.index.entryOf(file.path, field.owner);
        if (owner === undefined) continue;
        const key = `${field.name}${NUL}${entryKey(owner)}`;
        const list = table.get(key);
        if (list === undefined) table.set(key, [field]);
        else list.push(field);
      }
    }
    this.table = table;
    return table;
  }
}
