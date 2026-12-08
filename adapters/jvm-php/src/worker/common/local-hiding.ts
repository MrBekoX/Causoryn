/**
 * Whether a member type hides a local type where a name is read (Java and Kotlin). The scope of a local class includes the classes declared after it, so a member type of
 * the name that one of those classes declares or inherits hides the local class throughout its body (JLS 6.3, 6.4.1).
 *
 * The classes around a read form a chain (innermost first). A read asks about the part of it that lies inside the scope of the local class, and a file may nest thousands of
 * local classes, so the chain is never walked class by class for each read: every class keeps its depth and jump pointers (powers of two outward, over all classes and over
 * the local classes), the end of the part that lies in the scope is found by those pointers, the classes that declare a member type of the name are asked from an index
 * of the declarations (a class of the chain is an ancestor by its depth), and the classes that may inherit one are reached by a pointer that skips the ones that have no
 * supertype. A read costs a logarithm of the depth plus the number of classes that declare or may inherit a member type of the name. The classes that declare a member type
 * are found among the classes that have a frame (only a class that has one can enclose a read), not among every class of the request that declares one. Every walk pays its
 * steps from the work budget of the request; a walk that cannot pay answers "maybe" (the name may be hidden), never "not hidden".
 */
import type { AnonymousScope } from "./anonymous-scope.js";
import type { InheritedTypes, SymbolEntry, TypeResolution } from "./entries.js";
import type { WorkBudget } from "./work-budget.js";

/** What the question asks of the symbol index (`SymbolIndex` has all of it; the index calls this module, so it may not be imported here). */
export interface LocalHidingIndex {
  readonly settings: { readonly language?: string };
  readonly anonymous: AnonymousScope;
  holderOf(entry: SymbolEntry): SymbolEntry | undefined;
  lookupTypes(qualifiedName: string): SymbolEntry[];
  memberTypeAt(owner: SymbolEntry, name: string, from?: SymbolEntry): TypeResolution | undefined;
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined;
  /** True when the class may inherit member types: it names a supertype, or is an enum (Java). */
  mayInheritMemberTypes(outer: SymbolEntry): boolean;
  /** The qualified names of the types that declare a member type under the simple name, or undefined when the table cannot answer for that name. */
  memberTypeOwners(name: string): readonly string[] | undefined;
  /** The key under which the table of member type owners holds the name (`undefined`: the table cannot answer for it), and the keys of the member types a type declares. */
  memberTypeKey(name: string): string | undefined;
  declaredMemberTypeKeys(owner: SymbolEntry): readonly string[];
  /** The work budget of the request. */
  readonly budget: WorkBudget;
}

/** One class or interface of the request in the chain of the classes that enclose a read, with the pointers that let a read skip the classes between. */
class Frame {
  /** The number of classes outside this one. */
  readonly depth: number;
  /** `up[k]` is the class `2^k` places outward. */
  readonly up: Frame[] = [];
  /** This class when it is local, else the nearest local class outward. */
  readonly local: Frame | undefined;
  /** For a local class, `localUp[k]` is the local class `2^k` local classes outward. */
  readonly localUp: Frame[] = [];
  /** This class when it may inherit member types, else the nearest class outward that may. */
  readonly heritage: Frame | undefined;
  /** This class when anything about it can change how a name is bound (it may inherit member types, has type variables, or is anonymous or inside a generic method), else the nearest class outward that does. */
  readonly special: Frame | undefined;

  constructor(
    readonly entry: SymbolEntry,
    readonly outer: Frame | undefined,
    mayInherit: boolean,
  ) {
    this.depth = outer === undefined ? 0 : outer.depth + 1;
    for (let jump = outer; jump !== undefined; jump = jump.up[this.up.length - 1]) this.up.push(jump);
    const isLocal = entry.symbol.visible !== undefined;
    this.local = isLocal ? this : outer?.local;
    if (isLocal) for (let jump = outer?.local; jump !== undefined; jump = jump.localUp[this.localUp.length - 1]) this.localUp.push(jump);
    this.heritage = mayInherit ? this : outer?.heritage;
    const symbol = entry.symbol;
    const binds = mayInherit || (symbol.typeVariables?.length ?? 0) > 0 || (symbol.enclosingVariables?.length ?? 0) > 0 || symbol.outerScope === "anonymous";
    this.special = binds ? this : outer?.special;
  }
}

/** Steps that asking one class costs (what it declares, what it inherits, its type variables): each is a handful of lookups. */
const CLASS_STEPS = 4;

/** Most answers of `nearestOwner` that are kept. */
const MAX_OWNED_ANSWERS = 200_000;

/** The result of the question: "member" when a member type hides the local class, "maybe" when one may. */
type Hiding = "member" | "maybe" | undefined;

function visibleFrom(entry: SymbolEntry): number {
  return entry.symbol.visible?.[0] ?? -1;
}

export class LocalHiding {
  private readonly frames = new WeakMap<SymbolEntry, Frame>();
  /** The answers of `nearestOwner` by class and name (`null`: no class declares one), dropped when `MAX_OWNED_ANSWERS` are held. */
  private owned = new WeakMap<Frame, Map<string, Frame | null>>();
  private ownedCount = 0;
  /** The classes that have a frame and declare a member type, by the key of the member type (see `MemberTypeOwners`); a class is added when its frame is built. */
  private readonly declarers = new Map<string, Frame[]>();

  constructor(private readonly index: LocalHidingIndex) {}

  /**
   * Whether a member type of the name hides the local type `local` where `from` reads it: "member" when one is declared or inherited by a class inside the scope of
   * `local`, "maybe" when a supertype outside the request, or an anonymous body that fails a check of `AnonymousScope`, may declare one.
   *
   * Java: the type that is read (`from`, when it is a type) counts too: a name read in its body meets its own member types first, and the anonymous bodies that enclose
   * it enclose its header as well. Only the bodies inside the scope of `local` count; the ones around the declaration of `local` lie farther than it.
   */
  hiddenBy(from: SymbolEntry, local: SymbolEntry, head: string, inside: boolean): Hiding {
    const start = local.symbol.visible?.[0];
    if (start === undefined) return undefined;
    const holder = this.index.holderOf(from);
    const first = holder === undefined ? undefined : this.frameOf(holder);
    // The classes that lie inside the scope of `local`: from the innermost out to the outermost local class declared after it.
    const last = first === undefined ? undefined : this.outermostInScope(first, start);
    const java = this.index.settings.language === "java";
    const self = java && (from.symbol.kind === "Class" || from.symbol.kind === "Interface") ? from : undefined;
    let maybe = false;
    if (inside && self !== undefined && (visibleFrom(self) >= start || last !== undefined)) {
      const own = this.asked(self, local, head, from);
      if (own === "member") return "member";
      maybe ||= own === "maybe";
    }
    if (first !== undefined && last !== undefined) {
      const found = this.inChain(first, last, local, head, from);
      if (found === "member") return "member";
      maybe ||= found === "maybe";
    }
    const top = self ?? holder;
    if (java && top !== undefined && this.index.anonymous.opensType(top, head, this.index.anonymous.count(local))) maybe = true;
    return maybe ? "maybe" : undefined;
  }

  /**
   * The classes that enclose a read of `head` in `from` (innermost first) that can change what the head is bound to: the nearest class that declares a member type of the name, and
   * every class on the way that may inherit one, has type variables, or is anonymous or inside a generic method. Any other class of the chain cannot bind the name, make it unknown
   * or open, so the caller does not visit it: the part of the chain that matters costs its length, and a plain chain of local classes costs nothing. `inside` starts at `from`
   * itself. `undefined` is the answer of a walk that the work budget could not pay for.
   */
  enclosingScopes(from: SymbolEntry, head: string, inside: boolean): SymbolEntry[] | undefined {
    const start = inside ? from : this.index.holderOf(from);
    if (start === undefined) return [];
    const first = this.frameOf(start);
    const key = this.index.memberTypeKey(head);
    let declarer: Frame | undefined;
    if (key === undefined) return this.wholeChain(first);
    for (const frame of this.declarers.get(key) ?? []) {
      if (!this.index.budget.charge(2)) return undefined;
      if (frame.depth > first.depth || this.ancestorAt(first, frame.depth) !== frame) continue;
      if ((declarer === undefined || frame.depth > declarer.depth) && this.index.memberTypeAt(frame.entry, head, from) !== undefined) declarer = frame;
    }
    const out: Frame[] = [];
    for (let frame = first.special; frame !== undefined && (declarer === undefined || frame.depth > declarer.depth); frame = frame.outer?.special) {
      // The caller asks what the class declares, inherits and binds: a handful of lookups for each class returned.
      if (!this.index.budget.charge(CLASS_STEPS)) return undefined;
      out.push(frame);
    }
    if (declarer !== undefined) out.push(declarer);
    return out.map((frame) => frame.entry);
  }

  private wholeChain(first: Frame): SymbolEntry[] | undefined {
    const out: SymbolEntry[] = [];
    for (let frame: Frame | undefined = first; frame !== undefined; frame = frame.outer) {
      if (!this.index.budget.charge()) return undefined;
      out.push(frame.entry);
    }
    return out;
  }

  /** The start of the visible range of the local class that is `from` itself or the nearest one around it, or `undefined` when there is none (a member type of a local class sees what the local class sees). */
  nearestLocalStart(from: SymbolEntry): number | undefined {
    if (from.symbol.visible !== undefined) return from.symbol.visible[0];
    const holder = this.index.holderOf(from);
    const local = holder === undefined ? undefined : this.frameOf(holder).local;
    return local?.entry.symbol.visible?.[0];
  }

  /** What one class makes of the name: a member type it declares or inherits ("member"), or a supertype outside the request that may declare one ("maybe"). The local class itself is not asked. */
  private asked(outer: SymbolEntry, local: SymbolEntry, head: string, from: SymbolEntry): Hiding {
    if (outer === local) return undefined;
    const inherited = this.index.inheritedMemberTypes(outer, head);
    if (this.index.memberTypeAt(outer, head, from) !== undefined || (inherited?.found.length ?? 0) > 0) return "member";
    return inherited?.open === true ? "maybe" : undefined;
  }

  /** The classes from `first` out to `last`: the ones that declare a member type of the name, and the ones that may inherit one. */
  private inChain(first: Frame, last: Frame, local: SymbolEntry, head: string, from: SymbolEntry): Hiding {
    let maybe = false;
    const key = this.index.memberTypeKey(head);
    if (key === undefined) {
      // The table cannot answer for this name (a cut or rewritten one): every class of the part is asked.
      for (let frame: Frame | undefined = first; frame !== undefined && frame.depth >= last.depth; frame = frame.outer) {
        if (!this.index.budget.charge(CLASS_STEPS)) return "maybe";
        const found = this.asked(frame.entry, local, head, from);
        if (found === "member") return "member";
        maybe ||= found === "maybe";
      }
      return maybe ? "maybe" : undefined;
    }
    const declaring = this.nearestOwner(first, key, local, head, from);
    if (declaring === "spent") return "maybe";
    if (declaring !== undefined && declaring.depth >= last.depth) return "member";
    for (let frame = first.heritage; frame !== undefined && frame.depth >= last.depth; frame = frame.outer?.heritage) {
      if (!this.index.budget.charge(CLASS_STEPS)) return "maybe";
      if (frame.entry === local) continue;
      const inherited = this.index.inheritedMemberTypes(frame.entry, head);
      if ((inherited?.found.length ?? 0) > 0) return "member";
      maybe ||= inherited?.open === true;
    }
    return maybe ? "maybe" : undefined;
  }

  /**
   * The nearest class of the chain from `first` (itself included) that declares a member type of the name: the classes that declare one and have a frame come from the index of
   * declarations (`declarers`), and the ones that enclose `first` are told by their depth. The answer is kept for the pair (class, name) unless the local class itself is one of
   * the classes that declare one (it is not asked, so the answer would depend on it). `"spent"` is the answer of a walk that the work budget could not pay for.
   */
  private nearestOwner(first: Frame, key: string, local: SymbolEntry, head: string, from: SymbolEntry): Frame | undefined | "spent" {
    const known = this.owned.get(first)?.get(head);
    // A kept answer that is the local class itself was found without leaving the local class out: it is worked out again.
    if (known === null) return undefined;
    if (known !== undefined && known.entry !== local) return known;
    const enclosing: Frame[] = [];
    let involvesLocal = known !== undefined;
    for (const frame of this.declarers.get(key) ?? []) {
      if (!this.index.budget.charge(2)) return "spent";
      if (frame.depth > first.depth || this.ancestorAt(first, frame.depth) !== frame) continue;
      if (frame.entry === local) involvesLocal = true;
      else enclosing.push(frame);
    }
    enclosing.sort((left, right) => right.depth - left.depth);
    const found = enclosing.find((frame) => this.index.memberTypeAt(frame.entry, head, from) !== undefined);
    if (!involvesLocal) {
      if (this.ownedCount >= MAX_OWNED_ANSWERS) {
        this.owned = new WeakMap();
        this.ownedCount = 0;
      }
      const byName = this.owned.get(first) ?? new Map<string, Frame | null>();
      byName.set(head, found ?? null);
      this.owned.set(first, byName);
      this.ownedCount += 1;
    }
    return found;
  }

  /** The outermost class of the chain from `first` that lies inside the scope of a local class that starts at `start`; the local classes of a chain start earlier the farther out they are. */
  private outermostInScope(first: Frame, start: number): Frame | undefined {
    let found = first.local;
    if (found === undefined || visibleFrom(found.entry) < start) return undefined;
    for (let step = found.localUp.length - 1; step >= 0; step -= 1) {
      const next: Frame | undefined = found.localUp[step];
      if (next !== undefined && visibleFrom(next.entry) >= start) found = next;
    }
    return found;
  }

  private ancestorAt(frame: Frame, depth: number): Frame | undefined {
    let current: Frame = frame;
    for (let step = current.up.length - 1; step >= 0; step -= 1) {
      const next: Frame | undefined = current.up[step];
      if (next !== undefined && next.depth >= depth) current = next;
    }
    return current.depth === depth ? current : undefined;
  }

  /** The frame of a class, built from the frame of the class that holds it (the chain above is built once, however many reads ask). */
  private frameOf(entry: SymbolEntry): Frame {
    const known = this.frames.get(entry);
    if (known !== undefined) return known;
    const pending: SymbolEntry[] = [];
    const seen = new Set<SymbolEntry>();
    let outer: Frame | undefined;
    for (let current: SymbolEntry | undefined = entry; current !== undefined && !seen.has(current); current = this.index.holderOf(current)) {
      outer = this.frames.get(current);
      if (outer !== undefined) break;
      seen.add(current);
      pending.push(current);
    }
    let frame = outer;
    for (let at = pending.length - 1; at >= 0; at -= 1) {
      const type = pending[at] as SymbolEntry;
      frame = new Frame(type, frame, this.index.mayInheritMemberTypes(type));
      this.frames.set(type, frame);
      for (const key of this.index.declaredMemberTypeKeys(type)) {
        const list = this.declarers.get(key);
        if (list === undefined) this.declarers.set(key, [frame]);
        else list.push(frame);
      }
    }
    return frame as Frame;
  }
}
