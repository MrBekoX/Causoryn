/**
 * Virtual / dynamic dispatch detection for receiver calls on `this`, unqualified enclosing-type
 * calls (Java/Kotlin), `$this->` and late-static-bound `static::` calls (PHP).
 *
 * When a call resolves to an overridable method on `start` and at least one strict subtype of
 * `start` in the request declares an overriding method, the static call target cannot be proven
 * to be the runtime target: the call ladder downgrades the edge to `heuristic` and lists the
 * overriding candidates alongside the static target.
 */
import { MAX_AMBIGUITY_CANDIDATES } from "../limits.js";
import type { CallSite } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import { signatureRelation } from "./overloads.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Most strict subtypes scanned per virtual-dispatch query. */
const MAX_SUBTYPE_SCAN = 512;
/** Bound of the override memo; cleared when full. */
const MAX_OVERRIDE_MEMO = 100_000;

export class VirtualDispatch {
  private directSubtypes: Map<string, SymbolEntry[]> | undefined;
  private readonly memo = new Map<string, readonly SymbolEntry[]>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /** Strict-subtype overrides that dynamic dispatch on `start` may execute instead of `found`. */
  overridesOf(start: SymbolEntry, found: readonly SymbolEntry[], site: CallSite): readonly SymbolEntry[] {
    if (found.length === 0) return [];
    const language = this.index.settings.language;
    if (language !== "java" && language !== "kotlin" && language !== "php") return [];
    if (language === "php" && site.receiver.kind === "self" && site.receiver.earlyBound === true) return [];
    if (!this.typeCanBeSubtyped(language, start)) return [];
    const lsb = site.receiver.kind === "self" && site.receiver.lateBound === true;
    const cacheKey = `${entryKey(start)}\u0000${found.map(entryKey).join(",")}\u0000${String(site.arity)}\u0000${lsb ? "l" : "n"}`;
    const cached = this.memo.get(cacheKey);
    if (cached !== undefined) return cached;
    const overrides = this.computeOverrides(language, start, found, site);
    if (this.memo.size >= MAX_OVERRIDE_MEMO) this.memo.clear();
    this.memo.set(cacheKey, overrides);
    return overrides;
  }

  private computeOverrides(language: "java" | "kotlin" | "php", start: SymbolEntry, found: readonly SymbolEntry[], site: CallSite): readonly SymbolEntry[] {
    const overridable = found.filter((method) => this.methodOverridable(language, method, site));
    if (overridable.length === 0) return [];
    const subtypes = this.strictSubtypesOf(start);
    if (subtypes.length === 0) return [];
    const overrides: SymbolEntry[] = [];
    const seen = new Set<string>(found.map(entryKey));
    for (const method of overridable) {
      const owner = this.declaringType(method);
      for (const sub of subtypes) {
        if (overrides.length >= MAX_AMBIGUITY_CANDIDATES || !this.index.budget.charge()) return overrides;
        if (!this.canOverride(language, method, owner, sub)) continue;
        for (const candidate of this.candidatesOn(language, sub, method, site)) {
          const key = entryKey(candidate);
          if (seen.has(key)) continue;
          seen.add(key);
          overrides.push(candidate);
          if (overrides.length >= MAX_AMBIGUITY_CANDIDATES) return overrides;
        }
      }
    }
    return overrides;
  }

  private typeCanBeSubtyped(language: "java" | "kotlin" | "php", start: SymbolEntry): boolean {
    if (language === "java") return start.symbol.isFinal !== true;
    if (language === "kotlin") return start.symbol.kind === "Interface" || start.symbol.abstractType === true || start.symbol.isOpen === true;
    return start.symbol.isFinal !== true && start.symbol.isEnum !== true && start.symbol.trait !== true;
  }

  private methodOverridable(language: "java" | "kotlin" | "php", method: SymbolEntry, site: CallSite): boolean {
    const sym = method.symbol;
    if (sym.kind !== "Method" || sym.isConstructor === true || sym.isFinal === true) return false;
    if (language === "java") return sym.isStatic !== true && sym.access !== "private";
    if (language === "kotlin") {
      if (sym.access === "private") return false;
      const owner = this.declaringType(method);
      return owner?.symbol.kind === "Interface" || sym.isOpen === true;
    }
    const lsb = site.receiver.kind === "self" && site.receiver.lateBound === true;
    return lsb || sym.access !== "private";
  }

  private canOverride(language: "java" | "kotlin" | "php", method: SymbolEntry, owner: SymbolEntry | undefined, sub: SymbolEntry): boolean {
    if (language === "php") return sub.symbol.kind === "Class";
    if (owner === undefined) return true;
    if (language === "java" && method.symbol.access === "package") return this.hierarchy.access.reaches(method.symbol, owner, sub, undefined);
    if (language === "kotlin" && method.symbol.access === "internal") return this.hierarchy.access.reaches(method.symbol, owner, sub, sub);
    return true;
  }

  private candidatesOn(language: "java" | "kotlin" | "php", sub: SymbolEntry, method: SymbolEntry, site: CallSite): SymbolEntry[] {
    if (language === "php") {
      const lsb = site.receiver.kind === "self" && site.receiver.lateBound === true;
      const holders = [sub, ...this.hierarchy.access.usedTraits(sub)];
      const found: SymbolEntry[] = [];
      for (const holder of holders) {
        if (holder.symbol.qualifiedName === method.symbol.parent) continue;
        for (const candidate of this.index.membersOf(holder.symbol.qualifiedName, method.symbol.name)) {
          if (candidate.symbol.kind !== "Method" || candidate.symbol.isConstructor === true) continue;
          if (!lsb && candidate.symbol.access === "private") continue;
          if (lsb && method.symbol.isStatic === true && candidate.symbol.isStatic !== true) continue;
          found.push(candidate);
        }
      }
      return found;
    }
    return this.index.membersOf(sub.symbol.qualifiedName, method.symbol.name).filter(
      (candidate) =>
        candidate.symbol.kind === "Method" &&
        candidate.symbol.isConstructor !== true &&
        candidate.symbol.isStatic !== true &&
        candidate.symbol.access !== "private" &&
        candidate.symbol.receiver === undefined &&
        this.index.accepts(candidate.symbol, site.arity) &&
        signatureRelation(this.index, method, candidate) !== "different",
    );
  }

  private declaringType(method: SymbolEntry): SymbolEntry | undefined {
    return method.symbol.parent === undefined ? undefined : this.index.entryOf(method.file.path, method.symbol.parent);
  }

  private strictSubtypesOf(start: SymbolEntry): SymbolEntry[] {
    const map = this.subtypeMap();
    const startKey = entryKey(start);
    const direct = map.get(startKey);
    if (direct === undefined || direct.length === 0) return [];
    const seen = new Set<string>([startKey]);
    const result: SymbolEntry[] = [];
    for (const child of direct) {
      const key = entryKey(child);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(child);
    }
    for (let at = 0; at < result.length && result.length < MAX_SUBTYPE_SCAN; at += 1) {
      if (!this.index.budget.charge()) break;
      const next = map.get(entryKey(result[at] as SymbolEntry));
      if (next === undefined) continue;
      for (const child of next) {
        if (result.length >= MAX_SUBTYPE_SCAN) break;
        const key = entryKey(child);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(child);
      }
    }
    return result;
  }

  private subtypeMap(): Map<string, SymbolEntry[]> {
    if (this.directSubtypes !== undefined) return this.directSubtypes;
    const map = new Map<string, SymbolEntry[]>();
    for (const file of this.index.files) {
      if (file.heritage.length === 0) continue;
      const owners = new Set<string>();
      for (const decl of file.heritage) owners.add(decl.owner);
      for (const owner of owners) {
        if (!this.index.budget.charge()) {
          this.directSubtypes = map;
          return map;
        }
        const entry = this.index.entryOf(file.path, owner);
        if (entry === undefined || (entry.symbol.kind !== "Class" && entry.symbol.kind !== "Interface")) continue;
        for (const sup of this.hierarchy.supertypesOf(entry).inset) {
          const key = entryKey(sup);
          const list = map.get(key);
          if (list === undefined) map.set(key, [entry]);
          else list.push(entry);
        }
      }
    }
    this.directSubtypes = map;
    return map;
  }
}
