/**
 * The call ladder, the same for every language: which declaration a call expression reaches. A
 * target is `verified` when the request proves it (a member of the enclosing type, an inherited
 * member, a statically named type, an import of a declared symbol), `heuristic` when it rests on a
 * declared type or an import of something outside the request, and `unresolved` (an
 * `UnknownExternal` node named by the callee text, never an invented symbol) otherwise. No type
 * inference and no overload resolution beyond argument count is claimed.
 */
import type { EdgeFact, Resolution } from "../facts.js";
import { boundedName } from "../names.js";
import type { CallSite, OutlineFile } from "../types.js";
import { edgeFact, externalRef } from "./edge-fact.js";
import { arityAccepts, type Hierarchy } from "./hierarchy.js";
import { selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** A CALLS edge together with its caller and, when the target is declared in the request, the target. */
export interface ResolvedCall {
  readonly fact: EdgeFact;
  readonly caller: SymbolEntry;
  readonly targets: readonly SymbolEntry[];
}

/** The outcome of resolving one call site. */
type Target =
  | {
      readonly kind: "inset";
      readonly found: Selection;
      readonly base: Resolution;
      readonly detail: string;
      readonly ambiguityReason?: string;
    }
  | { readonly kind: "external"; readonly name: string; readonly resolution: Resolution; readonly detail: string };

/** Bound of the memo of static member lookups; it is cleared when it is full. */
const MAX_STATIC_MEMBER_CACHE = 100_000;

const TYPED_REASON =
  "the receiver type comes from a declaration; the runtime type may differ and there is no type inference";
const NOT_FOUND = "no declaration with that name and argument count was found";

function unresolved(site: CallSite, detail: string): Target {
  return { kind: "external", name: site.text, resolution: "unresolved", detail };
}

function pickFunctions(entries: readonly SymbolEntry[], arity: number): Selection {
  return selectFirst(entries.filter((entry) => entry.symbol.kind === "Function" && arityAccepts(entry.symbol, arity)));
}

/** Resolves the call sites of every outline. */
export class CallResolver {
  private readonly staticMembers = new Map<string, Selection>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /**
   * Resolves the call sites of the request one by one (unknown callers are skipped) and hands each
   * result to `visit`; the walk ends when `visit` returns `false`, so nothing is held in memory.
   */
  resolveEach(visit: (call: ResolvedCall) => boolean): void {
    for (const file of this.index.files) {
      for (const site of file.callSites) {
        const caller = this.index.entryOf(file.path, site.caller);
        if (caller === undefined) continue;
        for (const call of this.emit(file, caller, site, this.resolve(caller, site))) {
          if (!visit(call)) return;
        }
      }
    }
  }

  private emit(file: OutlineFile, caller: SymbolEntry, site: CallSite, target: Target): ResolvedCall[] {
    const from = this.index.refOf(caller);
    const position = { file, startLine: site.line, endLine: site.endLine };
    if (target.kind === "external") {
      const fact = edgeFact("CALLS", from, externalRef(target.name), target.resolution, position, target.detail, {
        ...(target.resolution === "heuristic"
          ? { ambiguity: { candidates: [boundedName(target.name)], reason: "the target is named by an import or a declared type outside the request" } }
          : {}),
      });
      return [{ fact, caller, targets: [] }];
    }
    // `first` already holds the canonical first candidates, so one call costs the same however many
    // declarations share the name.
    const ordered = target.found.first;
    const distinct = target.found.count > 1;
    const candidates = ordered.map((entry) => entry.symbol.qualifiedName);
    const resolution: Resolution = distinct ? "heuristic" : target.base;
    const ambiguityReason = distinct
      ? "more than one declaration matches the name and argument count"
      : target.ambiguityReason;
    return ordered.map((entry) => ({
      caller,
      targets: [entry],
      fact: edgeFact("CALLS", from, this.index.refOf(entry), resolution, position, target.detail, {
        ...(ambiguityReason === undefined ? {} : { ambiguity: { candidates, reason: ambiguityReason } }),
      }),
    }));
  }

  /** Members of `owner` named `name` that a call with `arity` arguments can reach; asked once per distinct question. */
  private membersWithArity(owner: string, name: string, arity: number): Selection {
    const key = JSON.stringify([owner, name, arity]);
    const known = this.staticMembers.get(key);
    if (known !== undefined) return known;
    const found = selectFirst(this.index.membersOf(owner, name).filter((entry) => arityAccepts(entry.symbol, arity)));
    if (this.staticMembers.size >= MAX_STATIC_MEMBER_CACHE) this.staticMembers.clear();
    this.staticMembers.set(key, found);
    return found;
  }

  private resolve(caller: SymbolEntry, site: CallSite): Target {
    if (site.form === "construct") return this.resolveConstruct(caller, site);
    switch (site.receiver.kind) {
      case "none":
        return this.resolveUnqualified(caller, site);
      case "self":
      case "super":
        return this.resolveOwn(caller, site, site.receiver.kind === "self");
      case "type":
        return this.resolveOnType(caller, site, site.receiver.typeName, "verified", "static call on a named type");
      case "typed":
        return this.resolveOnType(caller, site, site.receiver.typeName, "heuristic", "call on a receiver with a declared type");
      case "unknown":
        return unresolved(site, "the receiver has no declared type");
    }
  }

  private resolveOwn(caller: SymbolEntry, site: CallSite, includeSelf: boolean): Target {
    const owner = this.index.enclosingTypes(caller)[0];
    if (owner === undefined) return unresolved(site, "the call is not inside a type");
    const found = this.hierarchy.findMembers(owner, site.name, site.arity, includeSelf);
    return found.count > 0
      ? { kind: "inset", found, base: "verified", detail: includeSelf ? "member of the enclosing type or of its supertypes" : "member of a supertype" }
      : unresolved(site, NOT_FOUND);
  }

  private resolveOnType(caller: SymbolEntry, site: CallSite, typeName: string, base: Resolution, detail: string): Target {
    const type = this.index.resolveTypeName(caller, typeName);
    if (type.kind === "external") {
      return type.established
        ? { kind: "external", name: `${type.name}.${site.name}`, resolution: "heuristic", detail: "the type is imported from outside the request" }
        : unresolved(site, "the type is neither declared in the request nor imported");
    }
    const found = this.hierarchy.findMembers(type.entry, site.name, site.arity, true);
    if (found.count === 0) {
      return unresolved(site, NOT_FOUND);
    }
    return {
      kind: "inset",
      found,
      base,
      detail,
      ...(base === "heuristic" ? { ambiguityReason: TYPED_REASON } : {}),
    };
  }

  private resolveConstruct(caller: SymbolEntry, site: CallSite): Target {
    let type: SymbolEntry | undefined;
    if (site.receiver.kind === "self" || site.receiver.kind === "super") {
      const owner = this.index.enclosingTypes(caller)[0];
      if (owner !== undefined) {
        type = site.receiver.kind === "self" ? owner : this.hierarchy.levels(owner, false)[0]?.find((entry) => entry.symbol.kind === "Class");
      }
      if (type === undefined) return unresolved(site, "the constructor owner is not declared in the request");
    } else {
      const resolved = this.index.resolveTypeName(caller, site.name);
      if (resolved.kind === "external") {
        return resolved.established
          ? { kind: "external", name: resolved.name, resolution: "heuristic", detail: "the type is imported from outside the request" }
          : unresolved(site, "the type is neither declared in the request nor imported");
      }
      type = resolved.entry;
    }
    const constructors = this.hierarchy.findConstructors(type, site.arity);
    if (constructors.count > 0) {
      return { kind: "inset", found: constructors, base: "verified", detail: "constructor of the named type" };
    }
    return { kind: "inset", found: selectFirst([type]), base: "verified", detail: "the named type has no declared constructor for this call" };
  }

  private resolveUnqualified(caller: SymbolEntry, site: CallSite): Target {
    for (const [position, owner] of this.index.enclosingTypes(caller).entries()) {
      const found = this.hierarchy.findMembers(owner, site.name, site.arity, true);
      if (found.count > 0) {
        return {
          kind: "inset",
          found,
          base: "verified",
          detail: position === 0 ? "member of the enclosing type or of its supertypes" : "member of an outer type",
        };
      }
    }
    const scope = this.index.scopeOf(caller.file.path);
    let externalImport: Target | undefined;
    for (const decl of scope.explicit.get(site.name) ?? []) {
      const found = pickFunctions(this.index.lookup(decl.target), site.arity);
      if (found.count > 0) return { kind: "inset", found, base: "verified", detail: "imported function" };
      externalImport ??= { kind: "external", name: decl.target, resolution: "heuristic", detail: "the function is imported from outside the request" };
    }
    for (const decl of scope.staticMembers.get(site.name) ?? []) {
      const found = this.membersWithArity(decl.target, decl.member ?? site.name, site.arity);
      if (found.count > 0) return { kind: "inset", found, base: "verified", detail: "statically imported member" };
      externalImport ??= { kind: "external", name: `${decl.target}.${decl.member ?? site.name}`, resolution: "heuristic", detail: "the member is statically imported from outside the request" };
    }
    if (externalImport !== undefined) return externalImport;
    const sameNamespace = pickFunctions(this.index.lookup(this.index.join(this.index.namespaceOf(caller), site.name)), site.arity);
    if (sameNamespace.count > 0) return { kind: "inset", found: sameNamespace, base: "verified", detail: "function of the same namespace" };
    for (const decl of scope.wildcards) {
      const found = pickFunctions(this.index.lookup(this.index.join(decl.target, site.name)), site.arity);
      if (found.count > 0) return { kind: "inset", found, base: "verified", detail: "function of a wildcard import" };
    }
    for (const decl of scope.staticWildcards) {
      const found = this.membersWithArity(decl.target, site.name, site.arity);
      if (found.count > 0) return { kind: "inset", found, base: "verified", detail: "member of a static wildcard import" };
    }
    if (this.index.settings.globalFunctionFallback) {
      const global = pickFunctions(this.index.lookup(site.name), site.arity);
      if (global.count > 0) return { kind: "inset", found: global, base: "verified", detail: "function of the global namespace" };
    }
    return unresolved(site, NOT_FOUND);
  }
}
