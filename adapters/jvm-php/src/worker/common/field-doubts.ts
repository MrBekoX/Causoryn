/**
 * Java: when the first name of a receiver written like a type (`K.f()`, `K.Inner.f()`) may be a variable instead. A simple name that could be an expression
 * name or a type name is an expression name (JLS 6.4.2, 6.5.2), so a field that is in scope at the call hides a type of the same name, wherever the field is
 * declared: in the class, in a class or interface it inherits (JLS 8.3, 9.3), in an enclosing class, in the superclass of an anonymous class, as an enum
 * constant, or brought in by a static import (JLS 7.5.3, 7.5.4). The fields of the class itself and of its enclosing classes are read where the call is
 * written (the receiver is then typed); this asks about the others.
 *
 * The same rule holds for every later segment of a qualified name (JLS 6.5.2): in `T.f.m()` the name `T.f` is an expression name when the type `T` has a field `f`, declared or
 * inherited, and a member type `f` of `T` is then never looked at (JLS 6.4.2). Each segment after the head asks the type bound so far.
 *
 * Every answer is kept per question and paid for once from the work budget (see `WorkBudget`): the answer of a question does not depend on the call that asks it, so thousands of
 * calls on one name, and thousands of static imports on demand, cost one walk between them. A walk that the budget cannot pay is answered "maybe".
 */
import type { CallSite, FieldDecl } from "../types.js";
import type { FileScope } from "./import-tables.js";
import type { Hierarchy } from "./hierarchy.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

const NUL = "\u0000";

/** Most answers one memo of this reader holds; a memo is dropped when it is full, which costs the walks again and never changes an answer. */
const MAX_ANSWERS = 100_000;

/** Most segments of a qualified receiver that are asked about the field they name; a longer name is open. */
const MAX_SEGMENTS = 32;

export class FieldDoubts {
  /** Name and owner key -> the fields of that name the owner declares; built on the first question. */
  private table: Map<string, FieldDecl[]> | undefined;
  /** The names of the fields of the request; built with the table. */
  private readonly names = new Set<string>();
  /** The answers of `reaches` by type, name, package of the reader and kind of access. */
  private readonly reached = new Map<string, boolean>();
  /** The answers of the static imports of a file for a head (see `staticMayBeField`), by path and head. */
  private readonly staticAnswers = new Map<string, boolean>();
  /** The outermost class of each type, for the private fields of a class that only the code of its outermost class reaches. */
  private readonly tops = new Map<SymbolEntry, SymbolEntry>();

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
    const [head = typeName, ...tail] = typeName.split(".");
    return this.headMayBeField(caller, site, head) || (tail.length > 0 && this.segmentsMayBeField(caller, site, head, tail));
  }

  /** The first segment: a variable named like it, in scope at the call, obscures the type (JLS 6.4.2, 6.5.2). */
  private headMayBeField(caller: SymbolEntry, site: CallSite, head: string): boolean {
    const around = this.index.enclosingTypes(caller);
    // A class around the call that has a supertype outside the request may inherit a field of the name, which obscures a type of the name wherever that type comes from (JLS 6.4.2, 6.5.2).
    if (around.some((start) => this.hierarchy.hasOpenChain(start))) return true;
    if (this.staticMayBeField(caller, head)) return true;
    // The supertype of an anonymous class around the call, or one that fails a check, may declare a field of the name whatever the request declares.
    if (this.anonymousMayDeclare(caller, site, around[0], head)) return true;
    if (!this.declared(head)) return false;
    return around.some((start) => this.reaches(start, head, caller, false));
  }

  /**
   * True when a static import of the file may bring in a variable of the name: a single static import of the name, or an import on demand, of a class outside the request
   * (which may declare any field) or of one the request declares and that has a static field of the name. The imports of a Java file do not depend on the offset of the call, so
   * the answer is the one of the file and the name: the imports are read once for a name (a miss), never for each call that writes it. Memory: at most `MAX_ANSWERS` answers.
   */
  private staticMayBeField(caller: SymbolEntry, head: string): boolean {
    const key = `${caller.file.path}${NUL}${head}`;
    const known = this.staticAnswers.get(key);
    if (known !== undefined) return known;
    const answer = this.staticImportsMayBeField(caller, this.index.scopeOf(caller.file.path), head);
    if (this.staticAnswers.size >= MAX_ANSWERS) this.staticAnswers.clear();
    this.staticAnswers.set(key, answer);
    return answer;
  }

  private staticImportsMayBeField(caller: SymbolEntry, scope: FileScope, head: string): boolean {
    const imports = [...(scope.staticMembers.get(head) ?? []), ...scope.staticWildcards];
    // One step for each import, whether the first question of the file pays it or a later name does: the list is the size of the file's imports.
    if (!this.index.budget.charge(imports.length + 1)) return true;
    const owners = imports.map((decl) => ({ decl, owner: this.index.lookupTypes(decl.target)[0] }));
    // A static import of a class outside the request may bring a field of the name in; nothing of the request shows it.
    if (owners.some(({ decl, owner }) => owner === undefined && (decl.member === "*" || decl.member === head))) return true;
    if (!this.declared(head)) return false;
    return owners.some(({ decl, owner }) => owner !== undefined && (decl.member === "*" || decl.member === head) && this.reaches(owner, head, caller, true));
  }

  /**
   * The segments after the head (JLS 6.5.2): each is asked of the type that the names before it are bound to. A segment that names a field of that type makes `T.f` an expression
   * name, whatever member type of the same name the type has. A name before the last that is no type of the request (a package, a type outside it) asks nothing: the call is then
   * not proven by the request anyway.
   */
  private segmentsMayBeField(caller: SymbolEntry, site: CallSite, head: string, tail: readonly string[]): boolean {
    if (tail.length > MAX_SEGMENTS) return true;
    let prefix = head;
    for (const segment of tail) {
      const bound = this.index.resolveTypeName(caller, prefix, site.at);
      if (bound.kind === "inset" && [bound.entry, ...bound.others].some((type) => this.typeMayHaveField(type, segment, caller))) return true;
      prefix = `${prefix}.${segment}`;
    }
    return false;
  }

  /** True when the type has a field of the name that the code of `caller` can reach as `Type.name`: one it declares or inherits, or one that a supertype outside the request or a member that was not read may declare. */
  private typeMayHaveField(type: SymbolEntry, name: string, caller: SymbolEntry): boolean {
    return this.hierarchy.hasOpenChain(type) || this.reaches(type, name, caller, false, true);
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
   * asked before (see `mayBeField`); one of a class that a static import names is asked here. `qualified` reads the type as the qualifier of a name (`start.name`): its own
   * private field is then seen only by the code of its outermost class, as the field of another class that javac does not reach is skipped for the member type (JLS 6.6.1).
   * The answer is kept for the question, and the first walk pays for the types it looks at; a walk that the budget cannot pay answers yes.
   */
  private reaches(start: SymbolEntry, name: string, from: SymbolEntry, staticOnly: boolean, qualified = false): boolean {
    const here = this.index.namespaceOf(from);
    const key = `${entryKey(start)}${NUL}${name}${NUL}${here}${NUL}${staticOnly ? "s" : "i"}${NUL}${qualified ? entryKey(this.topOf(from)) : ""}`;
    const known = this.reached.get(key);
    if (known !== undefined) return known;
    const answer = this.walkFields(start, name, from, here, staticOnly, qualified);
    if (this.reached.size >= MAX_ANSWERS) this.reached.clear();
    this.reached.set(key, answer);
    return answer;
  }

  private walkFields(start: SymbolEntry, name: string, from: SymbolEntry, here: string, staticOnly: boolean, qualified: boolean): boolean {
    // A class that a static import names has no lookup of its own to hold this doubt.
    if (staticOnly && this.hierarchy.hasOpenChain(start)) return true;
    const table = this.fields();
    const top = qualified ? this.topOf(from) : undefined;
    for (const level of this.hierarchy.levels(start, true)) {
      if (!this.index.budget.charge(level.length + 1)) return true;
      for (const type of level) {
        // A type with members that were not read (a name the reader could not read, overloads past the cap) may declare the field.
        if (type.symbol.membersCut === true) return true;
        for (const field of table.get(`${name}${NUL}${entryKey(type)}`) ?? []) {
          if (staticOnly && field.isStatic !== true) continue;
          const own = entryKey(type) === entryKey(start) && !staticOnly && (!qualified || field.access !== "private" || this.topOf(type) === top);
          if (own || (field.access !== "private" && (field.access !== "package" || this.index.namespaceOf(type) === here))) return true;
        }
      }
    }
    return false;
  }

  /**
   * The outermost class that holds `entry` (the entry itself when it is not nested); the code of one outermost class sees the private members of all of it (JLS 6.6.1). The walk
   * up is iterative, whatever the nesting, and each type on the way keeps its answer; each hop is paid from the work budget, and a spent budget answers with the type reached so far,
   * which only makes a private field of a deeper class count as reachable.
   */
  private topOf(entry: SymbolEntry): SymbolEntry {
    const path: SymbolEntry[] = [];
    let top: SymbolEntry | undefined;
    for (let current: SymbolEntry | undefined = entry; current !== undefined; current = this.index.holderOf(current)) {
      const known = this.tops.get(current);
      if (known !== undefined) {
        top = known;
        break;
      }
      path.push(current);
      if (!this.index.budget.charge()) break;
    }
    const outermost = top ?? (path[path.length - 1] as SymbolEntry);
    if (this.tops.size + path.length >= MAX_ANSWERS) this.tops.clear();
    for (const frame of path) this.tops.set(frame, outermost);
    return this.tops.get(entry) ?? outermost;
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
