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
  /** The names of the fields of the request; built with the table. */
  private readonly names = new Set<string>();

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
    const around = this.index.enclosingTypes(caller);
    // A class around the call that has a supertype outside the request may inherit a field of the name, which obscures a type of the name wherever that type comes from (JLS 6.4.2, 6.5.2).
    if (around.some((start) => this.hierarchy.hasOpenChain(start))) return true;
    // The supertype of an anonymous class around the call, or one that fails a check, may declare a field of the name whatever the request declares.
    if (this.anonymousMayDeclare(caller, site, around[0], head)) return true;
    if (!anywhere) return false;
    for (const start of around) if (this.reaches(start, head, caller, false)) return true;
    return staticOwners.some(({ decl, owner }) => owner !== undefined && (decl.member === "*" || decl.member === head) && this.reaches(owner, head, caller, true));
  }

  /**
   * True when the supertype of an anonymous class around the call may have a field of the name, or fails a check of `AnonymousScope`: the anonymous classes that hold the
   * call itself, and the ones that hold any class around it (a class declared inside an anonymous class body is in the scope of the fields that class inherits, JLS 6.3, 8.3).
   */
  private anonymousMayDeclare(caller: SymbolEntry, site: CallSite, holder: SymbolEntry | undefined, head: string): boolean {
    const bodies = this.index.anonymous;
    if (site.anonymousSupers !== undefined && site.anonymousSupers.length > 0) {
      const types = holder === undefined ? [undefined] : bodies.bodyTypes(holder, site.anonymousSupers);
      if (types.some((type) => type === undefined || this.reaches(type, head, caller, false))) return true;
    }
    return holder !== undefined && bodies.opens(holder, `field${NUL}${head}${NUL}${this.index.namespaceOf(caller)}`, 0, (type) => this.reaches(type, head, caller, false));
  }

  /** True when some type of the request declares a field of the name. */
  private declared(name: string): boolean {
    this.fields();
    return this.names.has(name);
  }

  /**
   * True when the type `start` has, itself or through a supertype, a field named `name` that the code of `from` may see: the type's own, any other that is not
   * private (and, with package access, in the package of `from`); for a static import only a static one. A supertype outside the request of a class around the call is
   * asked before (see `mayBeField`); one of a class that a static import names is asked here.
   */
  private reaches(start: SymbolEntry, name: string, from: SymbolEntry, staticOnly: boolean): boolean {
    // A class that a static import names has no lookup of its own to hold this doubt.
    if (staticOnly && this.hierarchy.hasOpenChain(start)) return true;
    const here = this.index.namespaceOf(from);
    for (const level of this.hierarchy.levels(start, true)) {
      for (const type of level) {
        // A type with members that were not read (a name the reader could not read, overloads past the cap) may declare the field.
        if (type.symbol.membersCut === true) return true;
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
        this.names.add(field.name);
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
